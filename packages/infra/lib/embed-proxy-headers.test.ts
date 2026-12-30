// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Frame-ancestors allowlist and path tokens only for iframe
 * navigations in the Lambda@Edge embed proxy.
 */
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { edgeFunctionSource, frameAncestorsDirective } from "./embed-proxy-construct.js";
import { plausibleEmbedToken, synthStackTemplate } from "./test-support.js";

const require = createRequire(import.meta.url);

type Headers = Record<string, { key: string; value: string }[]>;
interface EdgeModule {
  handleViewerResponse: (req: { uri: string; headers: Headers }, res: { status: string; headers: Headers }) => {
    headers: Headers;
  };
  handleOriginRequest: (req: { uri: string; headers: Headers }) => Promise<{ status?: string }>;
}

function load(origins: string[]): EdgeModule {
  const module = { exports: {} as Record<string, unknown> };
  runInNewContext(edgeFunctionSource("https://api.example.com", "us-east-1", origins), {
    require,
    module,
    exports: module.exports,
    process: { env: {} },
    Buffer,
    URL,
  });
  return module.exports as unknown as EdgeModule;
}

describe("frame-ancestors", () => {
  it("renders an allowlist and a secure 'none' default", () => {
    expect(frameAncestorsDirective([])).toBe("frame-ancestors 'none'");
    expect(frameAncestorsDirective(["https://app.example.com", "http://localhost:5173"])).toBe(
      "frame-ancestors https://app.example.com http://localhost:5173",
    );
  });

  it("rejects malformed origins (no header injection)", () => {
    expect(() => frameAncestorsDirective(["https://a.example.com; script-src *"])).toThrow();
    expect(() => frameAncestorsDirective(["*"])).toThrow();
  });

  const csp = (value?: string): Headers => ({
    "x-frame-options": [{ key: "X-Frame-Options", value: "DENY" }],
    ...(value === undefined ? {} : { "content-security-policy": [{ key: "Content-Security-Policy", value }] }),
  });
  const view = (headers: Headers): Headers =>
    load(["https://app.example.com"]).handleViewerResponse({ uri: "/index.html", headers: {} }, { status: "200", headers })
      .headers;

  it("sets a frame-ancestors-only CSP when upstream sends none", () => {
    const headers = view(csp());
    expect(headers["x-frame-options"]).toBeUndefined();
    expect(headers["content-security-policy"]).toEqual([
      { key: "Content-Security-Policy", value: "frame-ancestors https://app.example.com" },
    ]);
  });

  it("keeps an upstream CSP and appends frame-ancestors", () => {
    const headers = view(csp("default-src 'self'; script-src 'self' 'sha256-abc'; object-src 'none';"));
    expect(headers["x-frame-options"]).toBeUndefined();
    expect(headers["content-security-policy"]).toEqual([
      {
        key: "Content-Security-Policy",
        value: "default-src 'self'; script-src 'self' 'sha256-abc'; object-src 'none'; frame-ancestors https://app.example.com",
      },
    ]);
  });

  it("replaces an upstream frame-ancestors directive with the allowlist", () => {
    const headers = view(csp("default-src 'self'; Frame-Ancestors 'none'; img-src data:"));
    expect(headers["content-security-policy"]).toEqual([
      {
        key: "Content-Security-Policy",
        value: "default-src 'self'; img-src data:; frame-ancestors https://app.example.com",
      },
    ]);
  });

  it("applies the allowlist to every upstream CSP header", () => {
    const headers = view({
      "content-security-policy": [
        { key: "Content-Security-Policy", value: "default-src 'self'" },
        { key: "Content-Security-Policy", value: "frame-ancestors 'self'" },
      ],
    });
    expect(headers["content-security-policy"]).toEqual([
      { key: "Content-Security-Policy", value: "default-src 'self'; frame-ancestors https://app.example.com" },
      { key: "Content-Security-Policy", value: "frame-ancestors https://app.example.com" },
    ]);
  });

  it("the deployed edge source carries the SPA origin allowlist", () => {
    const template = synthStackTemplate("prod");
    const source = JSON.stringify(template.findResources("AWS::Lambda::Function"));
    expect(source).toContain("frame-ancestors https://main.d111111111111.amplifyapp.com");
    expect(source).not.toContain('delete response.headers[\\\\"content-security-policy\\\\"]');
  });
});

describe("path-token destination guard", () => {
  const edge = load(["https://app.example.com"]);
  const dest = (value: string): Headers => ({ "sec-fetch-dest": [{ key: "Sec-Fetch-Dest", value }] });

  it("rejects a top-level navigation to /embed/<token>/ with 403", async () => {
    const res = await edge.handleOriginRequest({ uri: "/embed/attacker-token/", headers: dest("document") });
    expect(res.status).toBe("403");
  });

  it("does not set the embed cookie on a rejected response", () => {
    const res = edge.handleViewerResponse(
      { uri: "/embed/attacker-token/", headers: dest("document") },
      { status: "403", headers: {} },
    );
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("lets iframe navigations proceed to token resolution", async () => {
    // No credentials in this sandbox, so resolution fails closed (throws)
    // after the destination guard has passed.
    await expect(
      edge.handleOriginRequest({ uri: `/embed/${plausibleEmbedToken()}/`, headers: dest("iframe") }),
    ).rejects.toThrow(/credentials/);
  });
});
