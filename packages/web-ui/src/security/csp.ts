// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Content-Security-Policy for the SafeBrowse SPA.
 *
 * Two layers are enforced together (a browser applies every policy it
 * receives, so the effective policy is their intersection):
 *
 *  1. `customHttp.yml` (repo root) — a static response-header CSP served by
 *     Amplify Hosting. It cannot see deploy-time values, so its
 *     `connect-src` / `frame-src` use AWS-domain wildcards. It also carries
 *     `frame-ancestors 'none'`, which a `<meta>` CSP cannot express.
 *  2. A `<meta http-equiv="Content-Security-Policy">` injected at build time
 *     by `vite.config.ts` from the `VITE_*` endpoints, narrowing
 *     `connect-src` / `frame-src` to the exact API, Cognito and embed-proxy
 *     origins of this deployment.
 */

export interface CspEndpoints {
  /** HTTP API base URL, e.g. `https://abc123.execute-api.us-east-1.amazonaws.com`. */
  readonly apiEndpoint: string;
  /** Cognito hosted-UI domain (host only, no scheme), as in `VITE_COGNITO_DOMAIN`. */
  readonly cognitoDomain: string;
  /** Embed proxy base URL, e.g. `https://d111.cloudfront.net`. */
  readonly embedEndpoint: string;
}

/**
 * Region the stack is pinned to (`packages/infra/bin/safebrowse-infra.ts`,
 * required for Lambda@Edge). The header CSP wildcards are limited to it.
 */
export const STACK_REGION = "us-east-1";

/**
 * Normalise a URL or bare host to an `https://` origin. Throws on anything
 * that is not a plain https origin so a malformed env var fails the build
 * (fail closed) instead of silently widening the policy.
 */
export function toHttpsOrigin(value: string, name: string): string {
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new Error(`CSP: ${name} is empty`);
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error(`CSP: ${name} is not a valid URL: "${value}"`);
  }
  if (url.protocol !== "https:") {
    throw new Error(`CSP: ${name} must use https: "${value}"`);
  }
  if (url.username !== "" || url.password !== "" || url.hostname.includes("*")) {
    throw new Error(`CSP: ${name} must be a plain origin: "${value}"`);
  }
  return url.origin;
}

/**
 * Directives shared by both layers. `connect-src` / `frame-src` are passed
 * in so the header layer can use wildcards and the meta layer exact origins.
 */
function render(connectSrc: readonly string[], frameSrc: readonly string[]): string[] {
  return [
    "default-src 'self'",
    "script-src 'self'",
    // Fonts are self-hosted (bundled by Vite), so no third-party origins.
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self' data:",
    `connect-src 'self' ${connectSrc.join(" ")}`,
    `frame-src ${frameSrc.join(" ")}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ];
}

/**
 * Exact-origin policy for the build-time `<meta>` tag. `frame-ancestors`,
 * `report-uri` and `sandbox` are ignored in `<meta>` per the CSP spec, so
 * they are deliberately not emitted here.
 */
export function buildMetaCsp(endpoints: CspEndpoints): string {
  const api = toHttpsOrigin(endpoints.apiEndpoint, "VITE_API_ENDPOINT");
  const cognito = toHttpsOrigin(endpoints.cognitoDomain, "VITE_COGNITO_DOMAIN");
  const embed = toHttpsOrigin(endpoints.embedEndpoint, "VITE_EMBED_ENDPOINT");
  return render([api, cognito], [embed]).join("; ");
}

/**
 * Static header policy (must match `customHttp.yml`; enforced by
 * `csp.test.ts`). Wildcards are limited to the host patterns the stack
 * actually emits in {@link STACK_REGION}: HTTP API
 * (`<id>.execute-api.<region>.amazonaws.com`), the Cognito hosted UI
 * (`<prefix>.auth.<region>.amazoncognito.com`) and the CloudFront embed proxy
 * (`*.cloudfront.net`, no regional form exists).
 */
export const HEADER_CSP = [
  ...render(
    [`https://*.execute-api.${STACK_REGION}.amazonaws.com`, `https://*.auth.${STACK_REGION}.amazoncognito.com`],
    ["https://*.cloudfront.net"],
  ),
  "frame-ancestors 'none'",
  "upgrade-insecure-requests",
].join("; ");
