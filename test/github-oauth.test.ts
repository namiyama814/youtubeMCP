import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") {
      return { url: "data:text/javascript,export class WorkerEntrypoint {}", shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { githubOAuth, youtubeOrigin } = await import("../src/github-oauth.ts");
hooks.deregister();

const env = { GITHUB_OAUTH_CLIENT_ID: "test-client", GITHUB_OAUTH_CLIENT_SECRET: "test-secret" };
const ctx = { waitUntil() {}, passThroughOnException() {} };

test("GitHub OAuth discovery uses only YouTube-specific URLs", async () => {
  const app = githubOAuth(() => new Response("protected"));
  const resource = await app.fetch(new Request(youtubeOrigin + "/.well-known/oauth-protected-resource/youtube"), env, ctx);
  assert.equal(resource.status, 200);
  const target = await resource.json() as { resource: string; authorization_servers: string[] };
  assert.equal(target.resource, youtubeOrigin + "/youtube");
  assert.deepEqual(target.authorization_servers, [target.resource]);

  const metadata = await app.fetch(new Request(youtubeOrigin + "/.well-known/oauth-authorization-server/youtube"), env, ctx);
  assert.equal(metadata.status, 200);
  const config = await metadata.json() as Record<string, string>;
  assert.equal(config.issuer, target.resource);
  assert.equal(config.authorization_endpoint, target.resource + "/oauth/authorize");
  assert.equal(config.token_endpoint, target.resource + "/oauth/token");
  assert.equal(config.registration_endpoint, target.resource + "/oauth/register");

  for (const path of ["/oauth/github/callback", "/oauth/token", "/.well-known/oauth-authorization-server"]) {
    const response = await app.fetch(new Request(youtubeOrigin + path), env, ctx);
    assert.equal(response.status, 404);
  }
});

test("the YouTube endpoint advertises OAuth and does not allow anonymous access", async () => {
  const app = githubOAuth(() => { throw new Error("An unauthenticated request reached MCP"); });
  const response = await app.fetch(new Request(youtubeOrigin + "/youtube"), env, ctx);
  assert.equal(response.status, 401);
  assert.match(response.headers.get("WWW-Authenticate") ?? "", /resource_metadata="https:\/\/mcp\.namiyama\.mobi\/\.well-known\/oauth-protected-resource\/youtube"/);
});
