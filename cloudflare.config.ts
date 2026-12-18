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
    compatibilityFlags: ["nodejs_compat"],
    entrypoint,
    env: {
      MCP_BEARER_TOKEN: bindings.secret(),
      YOUTUBE_DATA_API_KEY: mode === "charts" ? bindings.secret() : undefined,
    },
  },
}));
