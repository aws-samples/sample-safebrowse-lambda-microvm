// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { buildMetaCsp } from "./src/security/csp";

/**
 * Inject an exact-origin CSP `<meta>` into the production index.html.
 * The static header CSP from `customHttp.yml` is enforced alongside it.
 *
 * - All three endpoints set (Amplify build): inject the meta tag.
 * - None set (local `npm run build`): skip with a warning; the header CSP
 *   still applies when served by Amplify. With `SAFEBROWSE_REQUIRE_CSP_META=1`
 *   (set by amplify.yml) a missing endpoint fails the build instead.
 * - Partially set or malformed: fail the build rather than ship a weaker
 *   or broken policy.
 * Dev server is untouched (Vite HMR needs inline scripts / ws).
 */
function cspMetaPlugin(env: Record<string, string>): Plugin {
  return {
    name: "safebrowse-csp-meta",
    apply: "build",
    transformIndexHtml(html) {
      const values = {
        apiEndpoint: env.VITE_API_ENDPOINT ?? "",
        cognitoDomain: env.VITE_COGNITO_DOMAIN ?? "",
        embedEndpoint: env.VITE_EMBED_ENDPOINT ?? "",
      };
      const present = Object.values(values).filter((v) => v.trim() !== "").length;
      if (present === 0 && process.env["SAFEBROWSE_REQUIRE_CSP_META"] === "1") {
        throw new Error(
          "[safebrowse-csp-meta] SAFEBROWSE_REQUIRE_CSP_META=1 but VITE_API_ENDPOINT, VITE_COGNITO_DOMAIN and VITE_EMBED_ENDPOINT are not set",
        );
      }
      if (present === 0) {
        console.warn(
          "[safebrowse-csp-meta] VITE_* endpoints not set; skipping CSP <meta> (header CSP from customHttp.yml still applies)",
        );
        return html;
      }
      const policy = buildMetaCsp(values);
      return {
        html,
        tags: [
          {
            tag: "meta",
            attrs: { "http-equiv": "Content-Security-Policy", content: policy },
            injectTo: "head-prepend",
          },
        ],
      };
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "VITE_");
  return {
    plugins: [react(), cspMetaPlugin(env)],
    envPrefix: "VITE_",
    server: {
      port: 5173,
    },
    build: {
      outDir: "dist",
      // Do not publish source maps with the production bundle. For debugging,
      // build locally with `--sourcemap hidden` and keep the .map files private.
      sourcemap: false,
    },
    test: {
      environment: "jsdom",
      globals: false,
      include: ["src/**/*.{test,spec}.{ts,tsx}"],
      setupFiles: ["./tests/setup.ts"],
    },
  };
});
