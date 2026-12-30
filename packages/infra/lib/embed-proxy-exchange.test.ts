// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * One-time embed-token exchange in the Lambda@Edge proxy.
 * The resolver HTTPS call is replaced by a fake `https` module so the edge
 * source runs unmodified inside node:vm.
 */
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { createHash, randomUUID } from "node:crypto";

import { Template } from "aws-cdk-lib/assertions";

import { RESOLVER_FUNCTION_TIMEOUT_SEC } from "./control-plane-construct.js";
import {
  EDGE_FUNCTION_TIMEOUT_SEC,
  EDGE_RESOLVER_TIMEOUT_MS,
  edgeFunctionSource,
  embedErrorPages,
} from "./embed-proxy-construct.js";
import { plausibleEmbedToken, synthStackTemplate } from "./test-support.js";

const nodeRequire = createRequire(import.meta.url);
const SECRET = "A".repeat(43);

type Headers = Record<string, { key?: string; value: string }[]>;
interface Req {
  uri: string;
  querystring?: string;
  headers: Headers;
  origin?: unknown;
}
interface Res {
  status?: string;
  headers: Headers;
  body?: string;
}

const clock = { now: 1_800_000_000_000 };
class FakeDate extends Date {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(clock.now);
    else super(...(args as [number]));
  }
  static override now(): number {
    return clock.now;
  }
}

function load(reply: (body: Record<string, unknown>) => { status: number; body: unknown }) {
  const sent: Record<string, unknown>[] = [];
  const fakeHttps = {
    request(_url: unknown, _opts: unknown, onResponse: (res: EventEmitter & { statusCode: number; setEncoding: () => void }) => void) {
      const req = new EventEmitter() as EventEmitter & { end: (b: string) => void; destroy: () => void };
      req.destroy = () => undefined;
      req.end = (raw: string) => {
        const body = JSON.parse(raw) as Record<string, unknown>;
        sent.push(body);
        const out = reply(body);
        const res = Object.assign(new EventEmitter(), {
          statusCode: out.status,
          setEncoding: () => undefined,
        });
        onResponse(res);
        res.emit("data", JSON.stringify(out.body));
        res.emit("end");
      };
      return req;
    },
  };
  const module = { exports: {} as Record<string, unknown> };
  runInNewContext(edgeFunctionSource("https://api.example.com", "us-east-1", ["https://app.example.com"]), {
    require: (id: string) => (id === "https" ? fakeHttps : nodeRequire(id)),
    module,
    exports: module.exports,
    process: { env: { AWS_ACCESS_KEY_ID: "AKID", AWS_SECRET_ACCESS_KEY: "secret", AWS_SESSION_TOKEN: "tok" } },
    Buffer,
    URL,
    Date: FakeDate,
  });
  const edge = module.exports as unknown as {
    viewerCacheSize: () => number;
    negativeCacheSize: () => number;
    handler: (event: unknown) => Promise<Res>;
    handleOriginRequest: (r: Req) => Promise<Req & Res>;
    handleViewerResponse: (r: Req, res: Res) => Res;
  };
  // Placeholder tokens ("/embed/tok", "/embed/t") become a real, valid
  // token at the current fake time, so the edge format pre-check passes.
  const realize = (r: Req) => {
    if (typeof r.uri === "string") {
      r.uri = r.uri.replace(/^\/embed\/(tok|t)(?=\/|$)/, `/embed/${plausibleEmbedToken(clock.now)}`);
    }
    return r;
  };
  const rawOrigin = edge.handleOriginRequest;
  const rawHandler = edge.handler;
  edge.handleOriginRequest = (r: Req) => rawOrigin(realize(r));
  edge.handler = (event: unknown) => {
    const rec = (event as { Records?: { cf?: { request?: Req } }[] }).Records?.[0]?.cf?.request;
    if (rec) realize(rec);
    return rawHandler(event);
  };
  return { edge, sent };
}

const iframe = { "sec-fetch-dest": [{ key: "Sec-Fetch-Dest", value: "iframe" }] };
const connect = { microVmHost: "mvm.lambda-microvm.us-east-1.on.aws", authToken: "jwe", authPort: "3000" };

describe("One-time embed token exchange at the edge", () => {
  it("rejects a path token without Sec-Fetch-Dest (curl) before calling the resolver", async () => {
    const { edge, sent } = load(() => ({ status: 200, body: connect }));
    const out = await edge.handleOriginRequest({ uri: "/embed/tok/", headers: {} });
    expect(out.status).toBe("403");
    expect(sent).toEqual([]);
  });

  it("exchanges the token once and redirects to the token-free path with a Partitioned viewer cookie", async () => {
    const { edge, sent } = load(() => ({
      status: 200,
      body: { ...connect, viewerSecret: SECRET, viewerMaxAgeSec: 1800 },
    }));
    const real = plausibleEmbedToken(clock.now);
    const out = await edge.handleOriginRequest({
      uri: `/embed/${encodeURIComponent(real).replace(".", "%2E")}/app/index.html`,
      querystring: "a=1",
      headers: { ...iframe },
    });
    expect(sent).toEqual([{ token: real }]);
    expect(out.status).toBe("302");
    expect(out.headers["location"]![0]!.value).toBe("/app/index.html?a=1");
    const cookie = out.headers["set-cookie"]![0]!.value;
    expect(cookie).toBe(
      `__Host-safebrowse_embed=${SECRET}; Path=/; Max-Age=1800; Secure; HttpOnly; SameSite=None; Partitioned`,
    );
    expect(out.headers["content-security-policy"]![0]!.value).toBe(
      "frame-ancestors https://app.example.com",
    );
    expect(out.headers["cache-control"]![0]!.value).toBe("no-store");
    expect(JSON.stringify(out)).not.toContain("jwe");
    expect(JSON.stringify(out)).not.toContain(real);
  });

  it("never redirects off-site even for a //host upstream path", async () => {
    const { edge } = load(() => ({ status: 200, body: { ...connect, viewerSecret: SECRET, viewerMaxAgeSec: 60 } }));
    const out = await edge.handleOriginRequest({ uri: "/embed/tok//evil.example/x", headers: { ...iframe } });
    expect(out.headers["location"]![0]!.value).toBe("/evil.example/x");
  });

  // Every variant that a browser could turn into a scheme-relative or
  // off-site URL is rejected with 400 before the resolver (token not consumed).
  it.each([
    ["backslash", "/embed/tok/\\evil.example/"],
    ["slash-backslash", "/embed/tok//\\evil.example"],
    ["encoded backslash", "/embed/tok/%5Cevil.example/"],
    ["encoded backslash (lower)", "/embed/tok/%5cevil.example/"],
    ["encoded slash", "/embed/tok/%2F%2Fevil.example/"],
    ["encoded slash mixed", "/embed/tok//%2fevil.example/"],
    ["tab", "/embed/tok/\t/evil.example/"],
    ["newline", "/embed/tok/\n/evil.example/"],
    ["encoded tab", "/embed/tok/%09/evil.example/"],
    ["encoded NUL", "/embed/tok/%00/x"],
    ["space", "/embed/tok/ /evil.example/"],
    ["non-ASCII", "/embed/tok/\u3002evil.example/"],
  ])("rejects %s in the exchange path", async (_name, uri) => {
    const { edge, sent } = load(() => ({ status: 200, body: { ...connect, viewerSecret: SECRET, viewerMaxAgeSec: 60 } }));
    const out = await edge.handleOriginRequest({ uri, headers: { ...iframe } });
    // 400 from the Location check; a raw newline never even matches the
    // /embed/<token>/ pattern, so it is a token-less 404.
    expect(["400", "404"]).toContain(out.status);
    expect(out.headers["location"]).toBeUndefined();
    expect(out.headers["set-cookie"]).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it("rejects a backslash or control character in the query string", async () => {
    const { edge, sent } = load(() => ({ status: 200, body: { ...connect, viewerSecret: SECRET, viewerMaxAgeSec: 60 } }));
    for (const querystring of ["a=\\x", "a=\r\nSet-Cookie:x=1"]) {
      const out = await edge.handleOriginRequest({ uri: "/embed/tok/", querystring, headers: { ...iframe } });
      expect(out.status).toBe("400");
    }
    expect(sent).toEqual([]);
  });

  it("keeps ordinary paths and query strings, always as a single-slash relative path", async () => {
    const { edge } = load(() => ({ status: 200, body: { ...connect, viewerSecret: SECRET, viewerMaxAgeSec: 60 } }));
    const cases: [string, string | undefined, string][] = [
      ["/embed/tok", undefined, "/"],
      ["/embed/tok/", undefined, "/"],
      ["/embed/tok///a/b%20c.html", "x=%2F&y=1", "/a/b%20c.html?x=%2F&y=1"],
    ];
    for (const [uri, querystring, expected] of cases) {
      const out = await edge.handleOriginRequest({ uri, ...(querystring ? { querystring } : {}), headers: { ...iframe } });
      expect(out.status).toBe("302");
      const location = out.headers["location"]![0]!.value;
      expect(location).toBe(expected);
      expect(new URL(location, "https://d111.cloudfront.net").origin).toBe("https://d111.cloudfront.net");
    }
  });

  it("uses a __Host- cookie compatible with Partitioned: Secure, Path=/, no Domain", async () => {
    const { edge } = load(() => ({ status: 200, body: { ...connect, viewerSecret: SECRET, viewerMaxAgeSec: 60 } }));
    const out = await edge.handleOriginRequest({ uri: "/embed/tok/", headers: { ...iframe } });
    const cookie = out.headers["set-cookie"]![0]!.value;
    const [nameValue, ...attrs] = cookie.split("; ");
    expect(nameValue!.startsWith("__Host-safebrowse_embed=")).toBe(true);
    expect(attrs).toContain("Secure");
    expect(attrs).toContain("Path=/");
    expect(attrs).toContain("Partitioned");
    expect(attrs.some((a) => /^domain=/i.test(a))).toBe(false);
  });

  it("ignores the older cookie name", async () => {
    const { edge, sent } = load(() => ({ status: 200, body: connect }));
    const out = await edge.handleOriginRequest({
      uri: "/",
      headers: { cookie: [{ key: "Cookie", value: `safebrowse_embed=${SECRET}` }] },
    });
    expect(out.status).toBe("404");
    expect(sent).toEqual([]);
  });

  it("returns 403 (no cookie) when the resolver reports the token already used", async () => {
    const { edge } = load(() => ({ status: 401, body: { errorCode: "EMBED_TOKEN_ALREADY_USED" } }));
    const out = await edge.handleOriginRequest({ uri: "/embed/tok/", headers: { ...iframe } });
    expect(out.status).toBe("403");
    expect(out.headers["set-cookie"]).toBeUndefined();
  });

  it("fails closed if the resolver omits the viewer secret", async () => {
    const { edge } = load(() => ({ status: 200, body: connect }));
    await expect(edge.handleOriginRequest({ uri: "/embed/tok/", headers: { ...iframe } })).rejects.toThrow(
      /viewer secret/,
    );
  });

  it("resolves cookie requests with the viewer secret and strips the cookie before the origin", async () => {
    const { edge, sent } = load(() => ({ status: 200, body: connect }));
    const out = await edge.handleOriginRequest({
      uri: "/assets/app.js",
      headers: { cookie: [{ key: "Cookie", value: `other=1; __Host-safebrowse_embed=${SECRET}` }] },
    });
    expect(sent).toEqual([{ viewer: SECRET }]);
    expect(out.uri).toBe("/assets/app.js");
    expect(out.headers["x-aws-proxy-auth"]![0]!.value).toBe("jwe");
    expect(out.headers["cookie"]![0]!.value).toBe("other=1");
    expect(out.headers["host"]![0]!.value).toBe(connect.microVmHost);
  });

  it("returns 403 when the viewer cookie is unknown or expired", async () => {
    const { edge } = load(() => ({ status: 401, body: {} }));
    const out = await edge.handleOriginRequest({
      uri: "/",
      headers: { cookie: [{ key: "Cookie", value: `__Host-safebrowse_embed=${SECRET}` }] },
    });
    expect(out.status).toBe("403");
  });

  it("viewer-response never sets a cookie from the embed path", () => {
    const { edge } = load(() => ({ status: 200, body: connect }));
    const res = edge.handleViewerResponse({ uri: "/embed/tok/", headers: {} }, { status: "200", headers: {} });
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("handler returns its result (no callback), as Node.js 24 requires", async () => {
    const { edge } = load(() => ({ status: 200, body: connect }));
    const event = (eventType: string, extra: Record<string, unknown>) => ({
      Records: [{ cf: { config: { eventType }, ...extra } }],
    });
    const viewer = await edge.handler(
      event("viewer-response", { request: { uri: "/", headers: {} }, response: { status: "200", headers: {} } }),
    );
    expect(viewer.headers["content-security-policy"]![0]!.value).toBe("frame-ancestors https://app.example.com");
    const denied = await edge.handler(event("origin-request", { request: { uri: "/embed/t/", headers: {} } }));
    expect(denied.status).toBe("403");
  });
});

describe("Edge cache of viewer-cookie resolutions", () => {
  const cookieReq = () => ({
    uri: "/assets/app.js",
    headers: { cookie: [{ key: "Cookie", value: `__Host-safebrowse_embed=${SECRET}` }] },
  });
  const sessionExpiresAt = Math.floor(clock.now / 1000) + 3600;

  it("reuses a viewer resolution for at most 30 s, keyed by the secret hash", async () => {
    clock.now = 1_800_000_000_000;
    const { edge, sent } = load(() => ({
      status: 200,
      body: { ...connect, cacheTtlSec: 30, sessionExpiresAt },
    }));
    await edge.handleOriginRequest(cookieReq());
    await edge.handleOriginRequest(cookieReq());
    expect(sent).toHaveLength(1);
    clock.now += 29_999;
    await edge.handleOriginRequest(cookieReq());
    expect(sent).toHaveLength(1);
    clock.now += 2;
    await edge.handleOriginRequest(cookieReq());
    expect(sent).toHaveLength(2);
  });

  it("caps the cache at the session's expiresAt and at 30 s even if the resolver asks for more", async () => {
    clock.now = 1_800_000_000_000;
    const { edge, sent } = load(() => ({
      status: 200,
      body: { ...connect, cacheTtlSec: 3600, sessionExpiresAt: Math.floor(clock.now / 1000) + 5 },
    }));
    await edge.handleOriginRequest(cookieReq());
    clock.now += 5_001;
    await edge.handleOriginRequest(cookieReq());
    expect(sent).toHaveLength(2);
  });

  it("does not cache when the resolver gives no cache policy, nor failures, nor exchanges", async () => {
    clock.now = 1_800_000_000_000;
    let status = 401;
    const { edge, sent } = load(() => ({ status, body: { ...connect, viewerSecret: SECRET, viewerMaxAgeSec: 60 } }));
    expect((await edge.handleOriginRequest(cookieReq())).status).toBe("403");
    // The repeated 401 is now answered from the negative cache.
    expect((await edge.handleOriginRequest(cookieReq())).status).toBe("403");
    expect(sent).toHaveLength(1);
    clock.now += 10_001; // negative entry expired
    status = 200; // no cacheTtlSec in body -> no positive caching
    await edge.handleOriginRequest(cookieReq());
    await edge.handleOriginRequest(cookieReq());
    expect(sent).toHaveLength(3);
    await edge.handleOriginRequest({ uri: "/embed/tok/", headers: { ...iframe } });
    expect(edge.viewerCacheSize()).toBe(0);
  });
});

describe("Error pages and timeout chain", () => {
  it("error pages post a fixed message to the SPA origins, allowed by script hash only", async () => {
    clock.now = 1_800_000_000_000;
    const { edge } = load(() => ({ status: 500, body: {} }));
    const out = (await edge.handler({
      Records: [{ cf: { config: { eventType: "origin-request" }, request: { uri: "/embed/t/", headers: { ...iframe } } } }],
    })) as Res;
    expect(out.status).toBe("502");
    const csp = out.headers["content-security-policy"]![0]!.value;
    expect(csp).toContain("frame-ancestors https://app.example.com");
    expect(csp).not.toContain("unsafe-inline");
    const script = /<script>([\s\S]*)<\/script>/.exec(out.body ?? "")![1]!;
    const hash = "sha256-" + createHash("sha256").update(script, "utf8").digest("base64");
    expect(csp).toContain(`script-src '${hash}'`);
    expect(script).toContain('"type":"safebrowse-embed-error"');
    expect(script).toContain('"reason":"unavailable"');
    expect(script).toContain('["https://app.example.com"]');
  });

  it("maps failures to retryable / non-retryable reasons", async () => {
    const { edge } = load(() => ({ status: 401, body: {} }));
    const noFetchMeta = await edge.handleOriginRequest({ uri: "/embed/t/", headers: {} });
    expect(noFetchMeta.body).toContain('"reason":"unsupported"');
    const used = await edge.handleOriginRequest({ uri: "/embed/t/", headers: { ...iframe } });
    expect(used.body).toContain('"reason":"expired"');
  });

  it("emits no postMessage target when no SPA origin may frame the proxy", () => {
    const pages = embedErrorPages([]);
    expect(pages.expired.script).toContain("var o=[]");
  });

  it("resolver Lambda < Edge->resolver call < Edge function <= 30 s (Lambda@Edge quota)", () => {
    expect(RESOLVER_FUNCTION_TIMEOUT_SEC * 1000).toBeLessThan(EDGE_RESOLVER_TIMEOUT_MS);
    expect(EDGE_RESOLVER_TIMEOUT_MS).toBeLessThan(EDGE_FUNCTION_TIMEOUT_SEC * 1000);
    expect(EDGE_FUNCTION_TIMEOUT_SEC).toBeLessThanOrEqual(30);
    // HTTP API integration timeout is capped at 30 s.
    expect(RESOLVER_FUNCTION_TIMEOUT_SEC).toBeLessThan(30);
    expect(edgeFunctionSource("https://api.example.com", "us-east-1")).toContain(`timeout: ${EDGE_RESOLVER_TIMEOUT_MS}`);
  });

  it("the synthesized template carries those timeouts", () => {
    const template: Template = synthStackTemplate("dev");
    const fns = Object.values(template.findResources("AWS::Lambda::Function")) as {
      Properties: { FunctionName?: string; Timeout?: number; Code?: { ZipFile?: unknown } };
    }[];
    const resolver = fns.find((f) => f.Properties.FunctionName === "safebrowse-dev-resolve-embed-token");
    expect(resolver?.Properties.Timeout).toBe(RESOLVER_FUNCTION_TIMEOUT_SEC);
    const edgeFns = fns.filter((f) => JSON.stringify(f.Properties.Code ?? {}).includes("RESOLVER_URL"));
    expect(edgeFns.length).toBeGreaterThan(0);
    for (const f of edgeFns) expect(f.Properties.Timeout).toBe(EDGE_FUNCTION_TIMEOUT_SEC);
  });
});

describe("Edge format pre-check before any resolver call", () => {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o), "utf8").toString("base64url");
  const sig = "S".repeat(43);
  const claims = (over: Record<string, unknown> = {}) => ({
    sessionId: "sess-1",
    userId: "user-1",
    expiresAt: clock.now + 60_000,
    issuedAt: clock.now - 1_000,
    // Fixture value only (not a credential): any RFC 4122 UUID passes the format check.
    tokenId: randomUUID(),
    ...over,
  });

  it.each([
    ["random string", "abcdef"],
    ["three parts", `${b64(claims())}.${sig}.x`],
    ["short signature", `${b64(claims())}.${"S".repeat(42)}`],
    ["non-base64url payload", `not*b64.${sig}`],
    ["non-JSON payload", `${Buffer.from("hello").toString("base64url")}.${sig}`],
    ["expired", `${b64(claims({ expiresAt: clock.now - 1 }))}.${sig}`],
    ["TTL longer than issued tokens", `${b64(claims({ issuedAt: clock.now - 400_000, expiresAt: clock.now + 1_000 }))}.${sig}`],
    ["issued in the future", `${b64(claims({ issuedAt: clock.now + 120_000, expiresAt: clock.now + 150_000 }))}.${sig}`],
    ["tokenId not a UUID", `${b64(claims({ tokenId: "x" }))}.${sig}`],
    ["missing userId", `${b64(claims({ userId: "" }))}.${sig}`],
    ["oversized", `${"A".repeat(3000)}.${sig}`],
  ])("path token: %s -> 401 without calling the resolver", async (_name, token) => {
    clock.now = 1_800_000_000_000;
    const { edge, sent } = load(() => ({ status: 200, body: connect }));
    const out = await edge.handleOriginRequest({ uri: `/embed/${token}/`, headers: { ...iframe } });
    expect(out.status).toBe("401");
    expect(out.body).toContain('"reason":"expired"');
    expect(sent).toEqual([]);
  });

  it.each([
    ["random short", "abc"],
    ["44 chars", "A".repeat(44)],
    ["bad charset", "A".repeat(42) + "+"],
    ["embed token in cookie", "x.y"],
  ])("viewer cookie: %s -> 401 without calling the resolver", async (_name, value) => {
    const { edge, sent } = load(() => ({ status: 200, body: connect }));
    const out = await edge.handleOriginRequest({
      uri: "/",
      headers: { cookie: [{ key: "Cookie", value: `__Host-safebrowse_embed=${value}` }] },
    });
    expect(out.status).toBe("401");
    expect(sent).toEqual([]);
  });

  it("a real token generated by EmbedTokenService passes and reaches the resolver", async () => {
    clock.now = 1_800_000_000_000;
    const { edge, sent } = load(() => ({ status: 200, body: { ...connect, viewerSecret: SECRET, viewerMaxAgeSec: 60 } }));
    const token = plausibleEmbedToken(clock.now);
    const out = await edge.handleOriginRequest({ uri: `/embed/${token}/`, headers: { ...iframe } });
    expect(out.status).toBe("302");
    expect(sent).toEqual([{ token }]);
  });

  it("a well-formed but forged token still reaches the resolver (signature is only checked there)", async () => {
    clock.now = 1_800_000_000_000;
    const { edge, sent } = load(() => ({ status: 401, body: {} }));
    await edge.handleOriginRequest({ uri: `/embed/${b64(claims())}.${sig}/`, headers: { ...iframe } });
    expect(sent).toHaveLength(1);
  });
});

describe("Edge negative cache of resolver 401/404", () => {
  const cookieReq = () => ({
    uri: "/x",
    headers: { cookie: [{ key: "Cookie", value: `__Host-safebrowse_embed=${SECRET}` }] },
  });

  it.each([401, 404])("caches a %i for one value for 10 s, then asks again", async (status) => {
    clock.now = 1_800_000_000_000;
    const { edge, sent } = load(() => ({ status, body: {} }));
    expect((await edge.handleOriginRequest(cookieReq())).status).toBe("403");
    expect((await edge.handleOriginRequest(cookieReq())).status).toBe("403");
    expect(sent).toHaveLength(1);
    clock.now += 9_999;
    await edge.handleOriginRequest(cookieReq());
    expect(sent).toHaveLength(1);
    clock.now += 2;
    await edge.handleOriginRequest(cookieReq());
    expect(sent).toHaveLength(2);
  });

  it("is keyed by value: another cookie or a new token is still resolved", async () => {
    clock.now = 1_800_000_000_000;
    let status = 401;
    const { edge, sent } = load(() => ({
      status,
      body: status === 200 ? { ...connect, viewerSecret: SECRET, viewerMaxAgeSec: 60 } : {},
    }));
    await edge.handleOriginRequest(cookieReq());
    await edge.handleOriginRequest({
      uri: "/x",
      headers: { cookie: [{ key: "Cookie", value: `__Host-safebrowse_embed=${"B".repeat(43)}` }] },
    });
    expect(sent).toHaveLength(2);
    // A rejected token does not block the fresh token the SPA mints on retry.
    const first = plausibleEmbedToken(clock.now);
    await edge.handleOriginRequest({ uri: `/embed/${first}/`, headers: { ...iframe } });
    status = 200;
    clock.now += 1;
    const second = plausibleEmbedToken(clock.now);
    const out = await edge.handleOriginRequest({ uri: `/embed/${second}/`, headers: { ...iframe } });
    expect(out.status).toBe("302");
    expect(sent.map((b) => b["token"]).filter(Boolean)).toEqual([first, second]);
  });

  it("never caches 5xx/timeouts/429, so retries with the same token still reach the resolver", async () => {
    clock.now = 1_800_000_000_000;
    let status = 429;
    const { edge, sent } = load(() => ({
      status,
      body: status === 200 ? { ...connect, viewerSecret: SECRET, viewerMaxAgeSec: 60 } : {},
    }));
    const token = plausibleEmbedToken(clock.now);
    await expect(edge.handleOriginRequest({ uri: `/embed/${token}/`, headers: { ...iframe } })).rejects.toThrow();
    status = 502;
    await expect(edge.handleOriginRequest({ uri: `/embed/${token}/`, headers: { ...iframe } })).rejects.toThrow();
    status = 200;
    const out = await edge.handleOriginRequest({ uri: `/embed/${token}/`, headers: { ...iframe } });
    expect(out.status).toBe("302");
    expect(sent).toHaveLength(3);
    expect(edge.negativeCacheSize()).toBe(0);
  });
});

describe("Edge-generated responses cannot be framed by other sites", () => {
  it("the missing-token 404 carries frame-ancestors like every other Edge response", async () => {
    const { edge, sent } = load(() => ({ status: 200, body: connect }));
    const out = await edge.handleOriginRequest({ uri: "/", headers: {} });
    expect(out.status).toBe("404");
    expect(sent).toEqual([]);
    const csp = out.headers["content-security-policy"]?.[0]?.value ?? "";
    expect(csp).toContain("frame-ancestors https://app.example.com");
  });

  it("every origin-request outcome is a response or is routed to the MicroVM, never the placeholder origin", async () => {
    const cookie = { cookie: [{ key: "Cookie", value: `__Host-safebrowse_embed=${SECRET}` }] };
    const cases: { reply: { status: number; body: unknown }; req: Req }[] = [
      { reply: { status: 200, body: connect }, req: { uri: "/", headers: {} } },
      { reply: { status: 200, body: connect }, req: { uri: "/embed/tok/", headers: {} } },
      {
        reply: { status: 200, body: { ...connect, viewerSecret: SECRET, viewerMaxAgeSec: 1800 } },
        req: { uri: "/embed/tok/", headers: { ...iframe } },
      },
      { reply: { status: 200, body: connect }, req: { uri: "/assets/app.js", headers: { ...cookie } } },
      { reply: { status: 401, body: {} }, req: { uri: "/", headers: { ...cookie } } },
      { reply: { status: 500, body: {} }, req: { uri: "/", headers: { ...cookie } } },
    ];
    for (const { reply, req } of cases) {
      const { edge } = load(() => reply);
      const out = (await edge
        .handler({ Records: [{ cf: { config: { eventType: "origin-request" }, request: req } }] })
        .catch((e: unknown) => ({ thrown: e }))) as Req & Res & { thrown?: unknown };
      expect(out.thrown).toBeUndefined();
      const routed = (out.origin as { custom?: { domainName?: string } } | undefined)?.custom?.domainName;
      if (typeof out.status === "string") {
        expect(out.status).toMatch(/^[2-5]\d\d$/);
      } else {
        expect(routed).toBe(connect.microVmHost);
      }
    }
  });
});
