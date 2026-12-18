import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => ({
  accountId: "2a1ab8b6a9b36f7f0c4292dce044e0c4",
  worker: {
    name: "youtube-mcp",
    domains: ["mcp.namiyama.mobi"],
    workersDev: false,
    previewUrls: false,
    compatibilityDate: "2026-12-16",
    compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
    entrypoint,
    env: {
      MCP_BEARER_TOKEN: bindings.secret(),
      YOUTUBE_DATA_API_KEY: mode === "charts" || mode === "charts-github" ? bindings.secret() : undefined,
      GITHUB_OAUTH_CLIENT_ID: mode === "github" || mode === "charts-github" ? bindings.secret() : undefined,
      GITHUB_OAUTH_CLIENT_SECRET: mode === "github" || mode === "charts-github" ? bindings.secret() : undefined,
      OAUTH_KV: mode === "github" || mode === "charts-github" ? bindings.kv() : undefined,
    },
  },
}));
