import {
  AuthorizationError,
  authorizationErrorRedirect,
  insufficientScope,
  OAuthAuthorizationServer,
  OAuthResourceServer,
} from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";

export const youtubeOrigin = "https://mcp.namiyama.mobi";
const resource = `${youtubeOrigin}/youtube`;
const authorizePath = "/youtube/oauth/authorize";
const callbackPath = "/youtube/oauth/github/callback";
const tokenPath = "/youtube/oauth/token";
const registrationPath = "/youtube/oauth/register";
const resourceMetadataPath = "/.well-known/oauth-protected-resource/youtube";
const authorizationMetadataPath = "/.well-known/oauth-authorization-server/youtube";
const readScope = "mcp:read";
const ownerId = 253646578;
const chatgptCallback = "https://chatgpt.com/connector_platform_oauth_redirect";

export interface GitHubOAuthBindings {
  OAUTH_KV?: KVNamespace;
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
}

function isChatGPTCallback(uri: unknown) {
  return uri === chatgptCallback;
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export function githubOAuth<Env extends GitHubOAuthBindings>(
  handleMcp: (request: Request, env: Env, ctx: ExecutionContext) => Response | Promise<Response>,
) {
  const authorization = new OAuthAuthorizationServer<Env>({
    issuer: resource,
    resources: [resource],
    defaultResource: resource,
    authorizeEndpoint: authorizePath,
    tokenEndpoint: tokenPath,
    clientRegistrationEndpoint: registrationPath,
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: [readScope],
    refreshTokenTTL: 30 * 24 * 60 * 60,
    clientRegistrationCallback: ({ clientMetadata }) => {
      const uris = clientMetadata.redirect_uris;
      if (!Array.isArray(uris) || !uris.length || !uris.every(isChatGPTCallback)) {
        return { description: "This server only accepts the ChatGPT OAuth callback." };
      }
    },
  });

  const protectedResource = new OAuthResourceServer<Env>({
    resourceMetadata: { resource, authorization_servers: [resource], resource_name: "YouTube MCP" },
    requiredScopes: [readScope],
    validateToken: (env) => (audience, token) => authorization.validateToken(audience, token, env),
    handler: {
      fetch(request, env, ctx) {
        if (!ctx.auth.scope.includes(readScope)) return insufficientScope(ctx.auth, [readScope]);
        return handleMcp(request, env, ctx);
      },
    },
  });

  const app = new Hono<{ Bindings: Env }>();
  app.onError((error, c) => {
    c.header("Cache-Control", "no-store");
    if (error instanceof AuthorizationError) {
      return c.text("The OAuth request is invalid or expired. Restart the connection from ChatGPT.", 400);
    }
    return c.text("OAuth is temporarily unavailable.", 503);
  });

  app.get(authorizePath, async (c) => {
    const oauth = authorization.getOAuthApi(c.env);
    const request = await oauth.parseAuthRequest(c.req.raw);
    if (!isChatGPTCallback(request.redirectUri) || request.codeChallengeMethod !== "S256" || !request.state) {
      return c.text("Use the ChatGPT callback and PKCE S256 to connect.", 400);
    }
    const details = await oauth.describeConsent(request);
    const consent = await oauth.beginConsent(request);
    consent.headers.set("Content-Type", "text/html; charset=utf-8");
    return new Response(`<!doctype html><html lang="ja"><meta charset="utf-8"><title>YouTube MCP</title>
<h1>YouTube MCP への接続</h1>
<p>${escapeHtml(details.clientName)} に公開 YouTube データの読み取りを許可します。</p>
<p>接続先: ${escapeHtml(details.redirectHost)}。権限: ${readScope}。</p>
<form method="post" action="${authorizePath}">
<input type="hidden" name="handle" value="${escapeHtml(consent.handle)}">
<button name="decision" value="allow">GitHub で続ける</button>
<button name="decision" value="deny">拒否する</button>
</form></html>`, { headers: consent.headers });
  });

  app.post(authorizePath, async (c) => {
    const oauth = authorization.getOAuthApi(c.env);
    const form = await c.req.raw.formData();
    const handle = form.get("handle");
    if (typeof handle !== "string") return c.text("Invalid consent form.", 400);
    if (form.get("decision") === "deny") {
      const denied = await oauth.denyConsent(c.req.raw, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    if (form.get("decision") !== "allow") return c.text("Invalid consent decision.", 400);
    const approved = await oauth.approveConsent(c.req.raw, handle, { scope: [readScope] });
    const verifier = crypto.randomUUID() + crypto.randomUUID();
    const { state, headers } = await oauth.beginUpstream(approved.request, {
      data: { verifier }, headers: approved.headers,
    });
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const challenge = btoa(String.fromCharCode(...hash)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const url = new URL("https://github.com/login/oauth/authorize");
    url.search = new URLSearchParams({
      client_id: c.env.GITHUB_OAUTH_CLIENT_ID!,
      redirect_uri: youtubeOrigin + callbackPath,
      state, code_challenge: challenge, code_challenge_method: "S256",
    }).toString();
    headers.set("Location", url.href);
    return new Response(null, { status: 302, headers });
  });

  app.get(callbackPath, async (c) => {
    const oauth = authorization.getOAuthApi(c.env);
    const { request, data, headers } = await oauth.finishUpstream<{ verifier: string }>(c.req.raw);
    const code = c.req.query("code");
    const githubId = code && !c.req.query("error") ? await verifyGitHubUser(code, data.verifier, c.env) : undefined;
    let location = authorizationErrorRedirect(request, "access_denied");
    if (githubId === ownerId) {
      const grant = await oauth.completeAuthorization({
        request, userId: String(githubId), metadata: {}, scope: [readScope], props: {},
      });
      location = grant.redirectTo;
    }
    headers.set("Location", location);
    return new Response(null, { status: 302, headers });
  });

  for (const path of [authorizationMetadataPath, tokenPath, registrationPath]) {
    app.all(path, (c) => authorization.fetch(c.req.raw, c.env, c.executionCtx as ExecutionContext));
  }

  for (const path of [resourceMetadataPath, "/youtube"]) {
    app.all(path, (c) => protectedResource.fetch(c.req.raw, c.env, c.executionCtx as ExecutionContext));
  }

  return app;
}

async function verifyGitHubUser(code: string, verifier: string, env: GitHubOAuthBindings) {
  const response = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json" },
    body: new URLSearchParams({
      client_id: env.GITHUB_OAUTH_CLIENT_ID!,
      client_secret: env.GITHUB_OAUTH_CLIENT_SECRET!,
      redirect_uri: youtubeOrigin + callbackPath,
      code, code_verifier: verifier,
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return;
  const { access_token } = await response.json<{ access_token?: string }>();
  if (!access_token) return;

  const profile = await fetch("https://api.github.com/user", {
    headers: { Authorization: `Bearer ${access_token}`, Accept: "application/vnd.github+json", "User-Agent": "youtube-mcp" },
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (!profile.ok) return;
  return (await profile.json<{ id?: number }>()).id;
}
