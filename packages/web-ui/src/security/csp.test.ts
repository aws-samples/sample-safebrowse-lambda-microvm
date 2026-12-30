// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HEADER_CSP, buildMetaCsp, toHttpsOrigin } from "./csp";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

const endpoints = {
  apiEndpoint: "https://abc123.execute-api.us-east-1.amazonaws.com/",
  cognitoDomain: "safebrowse-dev.auth.us-east-1.amazoncognito.com",
  embedEndpoint: "https://d111111abcdef8.cloudfront.net",
};

function directive(policy: string, name: string): string[] {
  const found = policy
    .split(";")
    .map((d) => d.trim().split(/\s+/))
    .find((parts) => parts[0] === name);
  return found === undefined ? [] : found.slice(1);
}

describe("SPA Content-Security-Policy", () => {
  it("meta CSP pins connect-src and frame-src to the exact deployment origins", () => {
    const policy = buildMetaCsp(endpoints);
    expect(directive(policy, "connect-src")).toEqual([
      "'self'",
      "https://abc123.execute-api.us-east-1.amazonaws.com",
      "https://safebrowse-dev.auth.us-east-1.amazoncognito.com",
    ]);
    expect(directive(policy, "frame-src")).toEqual(["https://d111111abcdef8.cloudfront.net"]);
    expect(directive(policy, "script-src")).toEqual(["'self'"]);
    expect(policy).not.toContain("unsafe-inline");
    expect(policy).not.toContain("unsafe-eval");
    // Ignored inside <meta>; must come from the response header instead.
    expect(policy).not.toContain("frame-ancestors");
  });

  it("rejects non-https, wildcard or malformed endpoints (fail closed)", () => {
    expect(() => toHttpsOrigin("http://api.example.com", "X")).toThrow(/https/);
    expect(() => toHttpsOrigin("https://*.example.com", "X")).toThrow();
    expect(() => toHttpsOrigin("", "X")).toThrow(/empty/);
    expect(() => buildMetaCsp({ ...endpoints, embedEndpoint: "javascript:alert(1)" })).toThrow();
  });

  it("header CSP wildcards are limited to regional execute-api / Cognito hosted UI", () => {
    expect(directive(HEADER_CSP, "connect-src")).toEqual([
      "'self'",
      "https://*.execute-api.us-east-1.amazonaws.com",
      "https://*.auth.us-east-1.amazoncognito.com",
    ]);
    expect(HEADER_CSP).not.toContain("https://*.amazonaws.com");
    expect(HEADER_CSP).not.toContain("https://*.amazoncognito.com");
  });

  it("the Amplify build requires the exact-origin CSP <meta>", () => {
    const amplify = readFileSync(resolve(repoRoot, "amplify.yml"), "utf8");
    expect(amplify).toContain("SAFEBROWSE_REQUIRE_CSP_META=1 npm run build --workspace=@safebrowse/web-ui");
  });

  it("header CSP forbids framing and inline/eval script", () => {
    expect(directive(HEADER_CSP, "frame-ancestors")).toEqual(["'none'"]);
    expect(directive(HEADER_CSP, "script-src")).toEqual(["'self'"]);
    expect(directive(HEADER_CSP, "object-src")).toEqual(["'none'"]);
  });

  it("customHttp.yml (monorepo format) serves HEADER_CSP and baseline headers for packages/web-ui", () => {
    const yml = readFileSync(resolve(repoRoot, "customHttp.yml"), "utf8");
    expect(yml).toMatch(/^applications:\s*$/m);
    expect(yml).toMatch(/- appRoot: packages\/web-ui\s*$/m);
    expect(yml).toContain(`value: "${HEADER_CSP}"`);
    for (const key of [
      "Strict-Transport-Security",
      "X-Content-Type-Options",
      "X-Frame-Options",
      "Referrer-Policy",
      "Content-Security-Policy",
    ]) {
      expect(yml).toContain(`key: '${key}'`);
    }
  });

  it("built index.html has no inline <script> that script-src 'self' would block", () => {
    const html = readFileSync(resolve(repoRoot, "packages/web-ui/index.html"), "utf8");
    const inline = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].filter(
      ([, attrs, body]) => !/\bsrc=/.test(attrs ?? "") && (body ?? "").trim() !== "",
    );
    expect(inline).toEqual([]);
  });
});
