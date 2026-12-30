// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * CloudFront + Lambda@Edge proxy for embedded MicroVM browser sessions.
 *
 * The browser loads only a SafeBrowse-owned `/embed/<token>/` URL. Lambda@Edge
 * resolves that token server-side, rewrites the origin to the session MicroVM,
 * and injects the required Lambda MicroVM proxy headers.
 */
import { CfnOutput, Duration, Stack, Token } from "aws-cdk-lib";
import { CfnDelivery, CfnDeliveryDestination, CfnDeliverySource, type ILogGroup } from "aws-cdk-lib/aws-logs";
import {
  AllowedMethods,
  CachePolicy,
  Distribution,
  HeadersReferrerPolicy,
  LambdaEdgeEventType,
  OriginRequestPolicy,
  ResponseHeadersPolicy,
  ViewerProtocolPolicy,
} from "aws-cdk-lib/aws-cloudfront";
import { HttpOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import { Code, Runtime } from "aws-cdk-lib/aws-lambda";
import { experimental as cloudfrontExperimental } from "aws-cdk-lib/aws-cloudfront";
import { Construct } from "constructs";

import type { HttpRoute } from "aws-cdk-lib/aws-apigatewayv2";

import type { EnvConfig } from "../config/env.js";
import { createHash } from "node:crypto";

import { EMBED_TOKEN_TTL_SEC } from "@safebrowse/control-plane";

import { INTERNAL_EMBED_RESOLVE_PATH } from "./api-construct.js";

export interface EmbedProxyConstructProps {
  readonly config: EnvConfig;
  /** HTTP API base URL, used by Lambda@Edge to resolve embed tokens. */
  readonly resolverApiUrl: string;
  /**
   * The IAM-authorized resolver route. When supplied, the edge
   * function's execution role is granted `execute-api:Invoke` on exactly this
   * route ARN — nothing else.
   */
  readonly resolverRoute?: HttpRoute;
  /**
   * SigV4 signing region of the HTTP API. Defaults to this stack's
   * region. Lambda@Edge runs in many regions, but the signature must use the
   * API's home region.
   */
  readonly resolverRegion?: string;
  /**
   * Origins allowed to frame the embedded session. Emitted as
   * `Content-Security-Policy: frame-ancestors ...`. Empty / omitted means
   * `frame-ancestors 'none'` (secure default).
   */
  readonly frameAncestors?: readonly string[];
  /** WAFv2 web ACL ARN (scope CLOUDFRONT, us-east-1) for the distribution. */
  readonly webAclArn?: string;
  /**
   * CloudWatch Logs group for CloudFront standard (v2) access logs. Must be in
   * us-east-1, where CloudFront log delivery sources are created.
   */
  readonly accessLogGroup?: ILogGroup;
}

/**
 * Permissions-Policy sent with every embed proxy response. Denies powerful
 * features the remote browser stream does not need (clipboard included).
 */
export const EMBED_PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), payment=(), usb=(), clipboard-read=(), clipboard-write=()";

export class EmbedProxyConstruct extends Construct {
  readonly distribution: Distribution;
  readonly embedEndpoint: string;

  constructor(scope: Construct, id: string, props: EmbedProxyConstructProps) {
    super(scope, id);

    const edgeFunction = new cloudfrontExperimental.EdgeFunction(this, "EmbedOriginRequest", {
      runtime: Runtime.NODEJS_24_X,
      handler: "index.handler",
      // Must exceed EDGE_RESOLVER_TIMEOUT_MS; Lambda@Edge allows up to 30 s.
      timeout: Duration.seconds(EDGE_FUNCTION_TIMEOUT_SEC),
      code: Code.fromInline(
        edgeFunctionSource(
          props.resolverApiUrl,
          props.resolverRegion ?? Stack.of(this).region,
          props.frameAncestors ?? [],
        ),
      ),
    });

    // Least privilege — the edge role may invoke only the resolver route.
    props.resolverRoute?.grantInvoke(edgeFunction);

    // Security headers for every viewer response. contentSecurityPolicy and
    // frameOptions are deliberately NOT set: CloudFront inserts policy headers
    // before the viewer-response trigger, so a policy CSP (with override)
    // would replace the upstream CSP that handleViewerResponse merges
    // frame-ancestors into, and X-Frame-Options cannot express the
    // frame-ancestors allowlist. Referrer-Policy is no-referrer because embed
    // URLs carry the one-time token in the path.
    const responseHeadersPolicy = new ResponseHeadersPolicy(this, "SecurityHeaders", {
      comment: `SafeBrowse ${props.config.env} embed proxy security headers`,
      securityHeadersBehavior: {
        strictTransportSecurity: {
          accessControlMaxAge: Duration.seconds(31_536_000),
          includeSubdomains: true,
          override: true,
        },
        contentTypeOptions: { override: true },
        referrerPolicy: { referrerPolicy: HeadersReferrerPolicy.NO_REFERRER, override: true },
      },
      // Permissions-Policy is a custom header, never part of a policy CSP, so
      // the frame-ancestors merge in handleViewerResponse is not overridden.
      customHeadersBehavior: {
        customHeaders: [
          { header: "Permissions-Policy", value: EMBED_PERMISSIONS_POLICY, override: true },
        ],
      },
    });

    this.distribution = new Distribution(this, "Distribution", {
      comment: `SafeBrowse ${props.config.env} embedded MicroVM proxy`,
      ...(props.webAclArn !== undefined ? { webAclId: props.webAclArn } : {}),
      defaultBehavior: {
        origin: new HttpOrigin("example.com"),
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: AllowedMethods.ALLOW_ALL,
        cachePolicy: CachePolicy.CACHING_DISABLED,
        originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        responseHeadersPolicy,
        edgeLambdas: [
          {
            functionVersion: edgeFunction.currentVersion,
            eventType: LambdaEdgeEventType.ORIGIN_REQUEST,
          },
          {
            functionVersion: edgeFunction.currentVersion,
            eventType: LambdaEdgeEventType.VIEWER_RESPONSE,
          },
        ],
      },
    });

    this.embedEndpoint = `https://${this.distribution.distributionDomainName}`;

    if (props.accessLogGroup !== undefined) {
      this.enableAccessLogs(props.accessLogGroup, props.config.env);
    }

    new CfnOutput(this, "EmbedProxyUrl", { value: this.embedEndpoint });
  }

  /** CloudFront standard logging (v2) to CloudWatch Logs. */
  private enableAccessLogs(logGroup: ILogGroup, env: string): void {
    const region = Stack.of(this).region;
    if (!Token.isUnresolved(region) && region !== "us-east-1") {
      throw new Error("CloudFront access log delivery must be configured in us-east-1");
    }
    const source = new CfnDeliverySource(this, "AccessLogSource", {
      name: `safebrowse-${env}-embed-proxy`,
      logType: "ACCESS_LOGS",
      resourceArn: Stack.of(this).formatArn({
        service: "cloudfront",
        region: "",
        resource: "distribution",
        resourceName: this.distribution.distributionId,
      }),
    });
    const destination = new CfnDeliveryDestination(this, "AccessLogDestination", {
      name: `safebrowse-${env}-embed-proxy-cwl`,
      destinationResourceArn: logGroup.logGroupArn,
    });
    // `source.ref` and `destination.attrArn` order the delivery after both.
    new CfnDelivery(this, "AccessLogDelivery", {
      deliverySourceName: source.ref,
      deliveryDestinationArn: destination.attrArn,
      recordFields: [...EDGE_ACCESS_LOG_FIELDS],
    });
  }
}

/**
 * Logged CloudFront fields. `cs-uri-stem`, `cs-uri-query`, `cs(Referer)` and
 * `cs(Cookie)` are left out on purpose: the path and Referer can carry a
 * still-unused embed token (`/embed/<token>/`) and the Cookie header carries
 * the viewer secret.
 */
export const EDGE_ACCESS_LOG_FIELDS = [
  "date",
  "time",
  "x-edge-location",
  "sc-bytes",
  "c-ip",
  "cs-method",
  "cs(Host)",
  "sc-status",
  "cs(User-Agent)",
  "x-edge-result-type",
  "x-edge-request-id",
  "x-host-header",
  "cs-protocol",
  "cs-bytes",
  "time-taken",
  "ssl-protocol",
  "ssl-cipher",
  "x-edge-response-result-type",
  "cs-protocol-version",
  "time-to-first-byte",
  "x-edge-detailed-result-type",
  "sc-content-type",
] as const;

/**
 * Timeout chain (all limits from the AWS quotas pages):
 *   resolver Lambda (RESOLVER_FUNCTION_TIMEOUT_SEC, control-plane-construct)
 *   < Edge -> resolver HTTPS call (EDGE_RESOLVER_TIMEOUT_MS)
 *   < Edge function timeout (EDGE_FUNCTION_TIMEOUT_SEC, Lambda@Edge max 30 s).
 * HTTP API caps the integration at 30 s, above the resolver's own timeout.
 */
export const EDGE_RESOLVER_TIMEOUT_MS = 12_000;
export const EDGE_FUNCTION_TIMEOUT_SEC = 15;

/** Validate and render the `frame-ancestors` source list. */
export function frameAncestorsDirective(origins: readonly string[]): string {
  for (const origin of origins) {
    if (!/^https?:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(origin)) {
      throw new Error(`Invalid frame-ancestors origin: "${origin}"`);
    }
  }
  return origins.length === 0 ? "frame-ancestors 'none'" : `frame-ancestors ${origins.join(" ")}`;
}

/** Viewer cookie name; shared with the WAF scope-down. */
export const VIEWER_COOKIE_NAME = "__Host-safebrowse_embed";
/** Viewer secret format (randomBytes(32).toString("base64url")). */
export const VIEWER_SECRET_PATTERN = "^[A-Za-z0-9_-]{43}$";

/** Reasons the Edge reports to the SPA via postMessage. */
export const EMBED_ERROR_REASONS = ["expired", "unavailable", "unsupported"] as const;
export type EmbedErrorReason = (typeof EMBED_ERROR_REASONS)[number];
export const EMBED_ERROR_MESSAGE_TYPE = "safebrowse-embed-error";

/**
 * Inline script for an Edge error page shown inside the SPA iframe. It
 * posts a fixed message to each allowed SPA origin (postMessage drops it for
 * any other parent origin). The script text is fixed at synth time, so the
 * page's CSP can allow it by hash instead of 'unsafe-inline'.
 */
export function embedErrorScript(reason: EmbedErrorReason, origins: readonly string[]): string {
  const message = JSON.stringify({ type: EMBED_ERROR_MESSAGE_TYPE, reason });
  return `(function(){var o=${JSON.stringify(origins)};for(var i=0;i<o.length;i++){try{parent.postMessage(${message},o[i]);}catch(e){}}})();`;
}

export function embedErrorPages(origins: readonly string[]): Record<EmbedErrorReason, { script: string; hash: string }> {
  const out = {} as Record<EmbedErrorReason, { script: string; hash: string }>;
  for (const reason of EMBED_ERROR_REASONS) {
    const script = embedErrorScript(reason, origins);
    out[reason] = { script, hash: "sha256-" + createHash("sha256").update(script, "utf8").digest("base64") };
  }
  return out;
}

export function edgeFunctionSource(
  resolverApiUrl: string,
  signingRegion: string,
  frameAncestors: readonly string[] = [],
): string {
  const resolverUrl = `${resolverApiUrl.replace(/\/$/, "")}${INTERNAL_EMBED_RESOLVE_PATH}`;
  return `
const https = require("https");
const crypto = require("crypto");

const RESOLVER_URL = ${JSON.stringify(resolverUrl)};
const SIGNING_REGION = ${JSON.stringify(signingRegion)};
const SIGNING_SERVICE = "execute-api";
const FRAME_ANCESTORS_CSP = ${JSON.stringify(frameAncestorsDirective(frameAncestors))};
// __Host- prefix — browsers only accept it with Secure, Path=/ and no
// Domain, so a sibling subdomain or an insecure origin cannot overwrite it.
const EMBED_COOKIE = ${JSON.stringify(VIEWER_COOKIE_NAME)};
// Format rules mirrored from the generators (EmbedTokenService.issue and
// EmbedViewerStore.createViewerGrant) so obviously invalid values never reach
// the resolver. These checks are not authentication: the resolver still
// verifies the HMAC and looks the value up.
const EMBED_TOKEN_TTL_MS = ${EMBED_TOKEN_TTL_SEC * 1000};
const EMBED_TOKEN_MAX_LENGTH = 2048;
const CLOCK_SKEW_MS = 60000;
const ERROR_PAGES = ${JSON.stringify(embedErrorPages(frameAncestors))};

// Node.js 24 drops callback-style handlers; return the result instead.
exports.handler = async (event) => {
  const record = event.Records[0].cf;
  const eventType = record.config.eventType;
  if (eventType === "viewer-response") {
    return handleViewerResponse(record.request, record.response);
  }
  try {
    const request = await handleOriginRequest(record.request);
    return request;
  } catch (error) {
    // Resolver errors/timeouts; the SPA retries with a fresh token.
    return embedErrorResponse("502", "Bad Gateway", "unavailable",
      "SafeBrowse could not connect to this session. Retrying...");
  }
};

// An error page for the SPA iframe that tells the parent what went
// wrong (fixed message, hash-allowed script) so it can retry or explain.
function embedErrorResponse(status, statusDescription, reason, text) {
  const page = ERROR_PAGES[reason];
  const csp = FRAME_ANCESTORS_CSP + "; default-src 'none'; script-src '" + page.hash + "'";
  return {
    status: status,
    statusDescription: statusDescription,
    headers: {
      "content-type": [{ key: "Content-Type", value: "text/html; charset=utf-8" }],
      "cache-control": [{ key: "Cache-Control", value: "no-store" }],
      "content-security-policy": [{ key: "Content-Security-Policy", value: csp }]
    },
    body: "<!doctype html><meta charset=utf-8><title>SafeBrowse</title><p>" + text + "</p><script>" + page.script + "</script>"
  };
}

async function handleOriginRequest(request) {
  const parsed = parseEmbedToken(request);
  if (!parsed.token) {
    // plainResponse carries frame-ancestors like every other Edge response.
    return plainResponse("404", "Not Found", "Missing SafeBrowse embed token.");
  }

  // A token in the /embed/<token>/ path is accepted only for
  // an iframe navigation (the SPA viewer). Sec-Fetch-Dest is a browser-set
  // forbidden header; requests without it (curl, scripts, old browsers) are
  // rejected instead of trusted.
  if (parsed.fromPath && !isAllowedPathTokenDestination(request)) {
    return embedErrorResponse("403", "Forbidden", "unsupported",
      "SafeBrowse sessions can only be opened from the SafeBrowse app in a supported browser.");
  }

  // Reject malformed credentials at the edge, before any resolver call.
  if (parsed.fromPath ? !isPlausibleEmbedToken(parsed.token, Date.now()) : !isWellFormedViewerSecret(parsed.token)) {
    return embedErrorResponse("401", "Unauthorized", "expired",
      "This SafeBrowse session link has expired or was already used. Reconnecting...");
  }

  // Decide the post-exchange Location *before* the token is consumed, so
  // a malformed path is rejected without burning the token.
  let redirectLocation = null;
  if (parsed.fromPath) {
    redirectLocation = safeRedirectLocation(parsed.upstreamPath, request.querystring);
    if (redirectLocation === null) {
      return plainResponse("400", "Bad Request", "Invalid SafeBrowse session path.");
    }
  }

  // A value the resolver recently rejected (401/404) is answered at the
  // edge without another resolver call.
  const negativeKey = (parsed.fromPath ? "t:" : "v:") + sha256Hex(parsed.token);
  if (negativeCacheHas(negativeKey, Date.now())) {
    return embedErrorResponse("403", "Forbidden", "expired",
      "This SafeBrowse session link has expired or was already used. Reconnecting...");
  }

  let resolution;
  try {
    // One-time exchanges are never cached; viewer-cookie resolutions are
    // cached briefly (see viewerCacheGet) to keep proxied subresource bursts
    // off the resolver route.
    resolution = parsed.fromPath
      ? await resolveEmbed({ token: parsed.token })
      : await resolveViewerCached(parsed.token, Date.now());
  } catch (error) {
    if (error && (error.statusCode === 401 || error.statusCode === 404)) {
      negativeCachePut(negativeKey, Date.now());
      return embedErrorResponse("403", "Forbidden", "expired",
        "This SafeBrowse session link has expired or was already used. Reconnecting...");
    }
    throw error;
  }

  if (parsed.fromPath) {
    // The embed token was consumed by the resolver. Hand the
    // browser a viewer cookie and redirect to the same path without the token,
    // so the token never appears in later requests, history or Referer, and
    // relative subresources resolve under "/".
    return exchangeRedirect(redirectLocation, resolution);
  }

  const host = resolution.microVmHost;
  request.uri = parsed.upstreamPath;
  stripEmbedCookie(request);
  request.origin = {
    custom: {
      domainName: host,
      port: 443,
      protocol: "https",
      path: "",
      sslProtocols: ["TLSv1.2"],
      readTimeout: 30,
      keepaliveTimeout: 5,
      customHeaders: {}
    }
  };
  request.headers.host = [{ key: "Host", value: host }];
  request.headers["x-aws-proxy-auth"] = [
    { key: "X-aws-proxy-auth", value: String(resolution.authToken) }
  ];
  request.headers["x-aws-proxy-port"] = [
    { key: "X-aws-proxy-port", value: String(resolution.authPort) }
  ];
  return request;
}

// Per-instance cache of successful viewer resolutions.
// - key: sha256(viewer secret), never the raw secret
// - lifetime: min(resolver-provided cacheTtlSec, VIEWER_CACHE_MAX_TTL_MS, time
//   left until the session's expiresAt); failures are never cached
// - the resolver only returns a JWE with at least 3 minutes of validity left,
//   which is longer than the cache lifetime
const VIEWER_CACHE_MAX_TTL_MS = 30000;
const VIEWER_CACHE_MAX_ENTRIES = 1000;
const viewerCache = new Map();

function viewerCacheGet(key, now) {
  const hit = viewerCache.get(key);
  if (!hit) return undefined;
  if (hit.expiresAtMs <= now) {
    viewerCache.delete(key);
    return undefined;
  }
  return hit.resolution;
}

function viewerCachePut(key, resolution, now) {
  const ttlMs = Math.min(
    VIEWER_CACHE_MAX_TTL_MS,
    Math.max(0, Math.floor(Number(resolution.cacheTtlSec) || 0)) * 1000,
    Math.max(0, Number(resolution.sessionExpiresAt) * 1000 - now) || 0
  );
  if (!(ttlMs > 0)) return;
  if (viewerCache.size >= VIEWER_CACHE_MAX_ENTRIES) {
    viewerCache.delete(viewerCache.keys().next().value);
  }
  viewerCache.set(key, { resolution: resolution, expiresAtMs: now + ttlMs });
}

async function resolveViewerCached(secret, now) {
  const key = sha256Hex(secret);
  const cached = viewerCacheGet(key, now);
  if (cached) return cached;
  const resolution = await resolveEmbed({ viewer: secret });
  viewerCachePut(key, resolution, now);
  return resolution;
}

// Per-instance negative cache of resolver 401/404 answers.
// - key: "t:" + sha256(embed token) or "v:" + sha256(viewer secret)
// - lifetime: NEGATIVE_CACHE_TTL_MS; only 401/404 are cached (never 5xx,
//   timeouts or throttling, so retries are unaffected)
// - those answers are final for that exact value: bad signature, expired,
//   already used, unknown/expired viewer grant, or ended session
const NEGATIVE_CACHE_TTL_MS = 10000;
const NEGATIVE_CACHE_MAX_ENTRIES = 5000;
const negativeCache = new Map();

function negativeCacheHas(key, now) {
  const expiresAtMs = negativeCache.get(key);
  if (expiresAtMs === undefined) return false;
  if (expiresAtMs <= now) {
    negativeCache.delete(key);
    return false;
  }
  return true;
}

function negativeCachePut(key, now) {
  if (negativeCache.size >= NEGATIVE_CACHE_MAX_ENTRIES) {
    negativeCache.delete(negativeCache.keys().next().value);
  }
  negativeCache.set(key, now + NEGATIVE_CACHE_TTL_MS);
}

// Viewer secret = randomBytes(32).toString("base64url") -> 43 chars.
function isWellFormedViewerSecret(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

// Embed token = base64url(JSON claims) + "." + base64url(HMAC-SHA256).
// Structure, field types, tokenId (randomUUID) and the validity window are
// checked; the signature itself can only be verified by the resolver.
function isPlausibleEmbedToken(token, now) {
  if (typeof token !== "string" || token.length === 0 || token.length > EMBED_TOKEN_MAX_LENGTH) return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const payload = parts[0];
  const signature = parts[1];
  if (!/^[A-Za-z0-9_-]+$/.test(payload) || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return false;
  let claims;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch (_error) {
    return false;
  }
  if (typeof claims !== "object" || claims === null) return false;
  const { sessionId, userId, tokenId, issuedAt, expiresAt } = claims;
  if (typeof sessionId !== "string" || sessionId.length === 0 || sessionId.length > 256) return false;
  if (typeof userId !== "string" || userId.length === 0 || userId.length > 256) return false;
  if (typeof tokenId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tokenId)) return false;
  if (typeof issuedAt !== "number" || !Number.isFinite(issuedAt)) return false;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return false;
  if (expiresAt <= now) return false;
  if (expiresAt - issuedAt > EMBED_TOKEN_TTL_MS || expiresAt <= issuedAt) return false;
  if (issuedAt > now + CLOCK_SKEW_MS) return false;
  return true;
}

function isAllowedPathTokenDestination(request) {
  const header = (request.headers["sec-fetch-dest"] || [])[0];
  return Boolean(header) && String(header.value).toLowerCase() === "iframe";
}

function plainResponse(status, statusDescription, body) {
  return {
    status: status,
    statusDescription: statusDescription,
    headers: {
      "content-type": [{ key: "Content-Type", value: "text/plain; charset=utf-8" }],
      "cache-control": [{ key: "Cache-Control", value: "no-store" }],
      "content-security-policy": [{ key: "Content-Security-Policy", value: FRAME_ANCESTORS_CSP }]
    },
    body: body
  };
}

function viewerCookie(secret, maxAgeSec) {
  const maxAge = Math.max(0, Math.floor(Number(maxAgeSec) || 0));
  // Partitioned (CHIPS): the cookie is keyed to the top-level site (the SPA),
  // so a third-party page framing /embed/<token>/ cannot plant it for the
  // SafeBrowse app's partition.
  return EMBED_COOKIE + "=" + secret + "; Path=/; Max-Age=" + maxAge +
    "; Secure; HttpOnly; SameSite=None; Partitioned";
}

// Build a same-origin, path-only Location or return null.
// Browsers treat "\\" like "/" in special URLs and strip tab/newline, so
// "/\\evil", "//evil", "/%5Cevil", "/%2F/evil" or "/<TAB>/evil" could turn a
// path into a scheme-relative URL. Any backslash, control/space/non-ASCII
// byte, or encoded "\\", "/" or control character is rejected outright;
// leading slashes are collapsed and the result must start with exactly one "/".
function hasUnsafeUrlChars(value) {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c <= 0x20 || c >= 0x7f || c === 0x5c) return true;
  }
  return false;
}

function safeRedirectLocation(upstreamPath, querystring) {
  const raw = String(upstreamPath || "/");
  const qs = querystring ? String(querystring) : "";
  if (hasUnsafeUrlChars(raw) || hasUnsafeUrlChars(qs)) return null;
  const lower = raw.toLowerCase();
  if (lower.indexOf("%5c") !== -1 || lower.indexOf("%2f") !== -1 || /%[01][0-9a-f]|%7f/.test(lower)) {
    return null;
  }
  let i = 0;
  while (i < raw.length && raw.charAt(i) === "/") i++;
  const path = "/" + raw.slice(i);
  if (path.charAt(1) === "/" || path.charCodeAt(1) === 0x5c) return null;
  return qs ? path + "?" + qs : path;
}

function exchangeRedirect(location, resolution) {
  if (typeof resolution.viewerSecret !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(resolution.viewerSecret)) {
    throw new Error("resolver returned no viewer secret");
  }
  if (typeof location !== "string" || location.charAt(0) !== "/" || location.charAt(1) === "/") {
    throw new Error("unsafe redirect location");
  }
  // CloudFront does not run viewer-response for non-200 responses, so this
  // generated response carries its own cookie and framing policy.
  return {
    status: "302",
    statusDescription: "Found",
    headers: {
      "location": [{ key: "Location", value: location }],
      "set-cookie": [{ key: "Set-Cookie", value: viewerCookie(resolution.viewerSecret, resolution.viewerMaxAgeSec) }],
      "cache-control": [{ key: "Cache-Control", value: "no-store" }],
      "referrer-policy": [{ key: "Referrer-Policy", value: "no-referrer" }],
      "content-security-policy": [{ key: "Content-Security-Policy", value: FRAME_ANCESTORS_CSP }]
    }
  };
}

// Keep the upstream policy and set only its frame-ancestors directive:
// any existing frame-ancestors (directive names are case-insensitive) is
// dropped and the allowlist is appended.
function mergeFrameAncestors(policy) {
  const kept = String(policy || "")
    .split(";")
    .map((d) => d.trim())
    .filter((d) => d !== "" && d.split(/\\s+/)[0].toLowerCase() !== "frame-ancestors");
  kept.push(FRAME_ANCESTORS_CSP);
  return kept.join("; ");
}

function handleViewerResponse(request, response) {
  // Replace upstream framing headers with an explicit allowlist instead
  // of removing all protection. X-Frame-Options cannot express an allowlist,
  // so it is dropped in favour of CSP frame-ancestors. The rest of any
  // upstream Content-Security-Policy is preserved; every enforced CSP
  // header gets the same frame-ancestors, so the allowlist is effective.
  delete response.headers["x-frame-options"];
  const upstream = response.headers["content-security-policy"] || [];
  response.headers["content-security-policy"] = upstream.length === 0
    ? [{ key: "Content-Security-Policy", value: FRAME_ANCESTORS_CSP }]
    : upstream.map((h) => ({ key: "Content-Security-Policy", value: mergeFrameAncestors(h.value) }));
  // The viewer cookie is issued only by the one-time exchange
  // redirect (exchangeRedirect); responses never echo the embed token.
  return response;
}

function parseEmbedToken(request) {
  const pathToken = tokenFromEmbedPath(request.uri);
  if (pathToken) {
    const upstreamPath = request.uri.replace(/^\\/embed\\/[^/]+/, "") || "/";
    return { token: pathToken, upstreamPath, fromPath: true };
  }
  const cookieToken = tokenFromCookie(request);
  return { token: cookieToken, upstreamPath: request.uri || "/", fromPath: false };
}

function tokenFromEmbedPath(uri) {
  const match = /^\\/embed\\/([^/]+)(?:\\/.*)?$/.exec(uri || "");
  return match ? safeDecode(match[1]) : "";
}

function tokenFromCookie(request) {
  const cookies = request.headers.cookie || [];
  for (const header of cookies) {
    const parts = String(header.value || "").split(";");
    for (const part of parts) {
      const [name, ...valueParts] = part.trim().split("=");
      if (name === EMBED_COOKIE) {
        return safeDecode(valueParts.join("="));
      }
    }
  }
  return "";
}

function stripEmbedCookie(request) {
  const cookies = request.headers.cookie || [];
  const stripped = [];
  for (const header of cookies) {
    const value = String(header.value || "")
      .split(";")
      .map((part) => part.trim())
      .filter((part) => part.length > 0 && !part.startsWith(EMBED_COOKIE + "="))
      .join("; ");
    if (value.length > 0) {
      stripped.push({ key: header.key || "Cookie", value });
    }
  }
  if (stripped.length > 0) {
    request.headers.cookie = stripped;
  } else {
    delete request.headers.cookie;
  }
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch (_error) {
    return "";
  }
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function hmac(key, value) {
  return crypto.createHmac("sha256", key).update(value, "utf8").digest();
}

// SigV4-sign the resolver call with the Lambda@Edge execution role's
// temporary credentials. Lambda exposes them through the reserved
// AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_SESSION_TOKEN variables,
// which Lambda@Edge supports. Missing credentials fail closed.
//
// Why a hand-written signer instead of @smithy/signature-v4: this function is
// deployed as inline source (no bundling step, no node_modules), and the
// Lambda runtime does not guarantee that @smithy/* internals are importable
// as stable top-level modules. The signer covers exactly one request shape
// (POST with a JSON body to one fixed path, no query string), and
// embed-proxy-sigv4.test.ts asserts that its Authorization header is identical
// to the one @smithy/signature-v4 produces for the same request. If this
// function moves to a bundled build, use @smithy/signature-v4 directly.
function buildSignedResolveRequest(payload, env, now) {
  const accessKeyId = env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) {
    throw new Error("missing execution role credentials");
  }
  const url = new URL(RESOLVER_URL);
  const body = JSON.stringify(typeof payload === "string" ? { token: payload } : payload);
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\\.\\d{3}/, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(body);
  const headers = {
    "content-type": "application/json",
    "host": url.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate
  };
  if (env.AWS_SESSION_TOKEN) {
    headers["x-amz-security-token"] = env.AWS_SESSION_TOKEN;
  }
  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames
    .map((name) => name + ":" + String(headers[name]).trim() + "\\n")
    .join("");
  const signedHeaders = signedHeaderNames.join(";");
  const canonicalRequest = [
    "POST",
    url.pathname,
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join("\\n");
  const scope = dateStamp + "/" + SIGNING_REGION + "/" + SIGNING_SERVICE + "/aws4_request";
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    sha256Hex(canonicalRequest)
  ].join("\\n");
  const kDate = hmac("AWS4" + secretAccessKey, dateStamp);
  const kRegion = hmac(kDate, SIGNING_REGION);
  const kService = hmac(kRegion, SIGNING_SERVICE);
  const kSigning = hmac(kService, "aws4_request");
  const signature = crypto.createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
  headers["authorization"] =
    "AWS4-HMAC-SHA256 Credential=" + accessKeyId + "/" + scope +
    ", SignedHeaders=" + signedHeaders + ", Signature=" + signature;
  headers["content-length"] = String(Buffer.byteLength(body));
  return { url: url, method: "POST", headers: headers, body: body };
}

exports.buildSignedResolveRequest = buildSignedResolveRequest;
exports.handleViewerResponse = handleViewerResponse;
exports.handleOriginRequest = handleOriginRequest;
exports.exchangeRedirect = exchangeRedirect;
exports.safeRedirectLocation = safeRedirectLocation;
exports.isPlausibleEmbedToken = isPlausibleEmbedToken;
exports.isWellFormedViewerSecret = isWellFormedViewerSecret;
exports.negativeCacheSize = () => negativeCache.size;
exports.isAllowedPathTokenDestination = isAllowedPathTokenDestination;
exports.viewerCacheSize = () => viewerCache.size;
exports.embedErrorResponse = embedErrorResponse;

function resolveEmbed(payload) {
  return new Promise((resolve, reject) => {
    let signed;
    try {
      signed = buildSignedResolveRequest(payload, process.env, new Date());
    } catch (error) {
      reject(error);
      return;
    }
    const request = https.request(signed.url, {
      method: signed.method,
      headers: signed.headers,
      timeout: ${EDGE_RESOLVER_TIMEOUT_MS}
    }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body += chunk;
      });
      response.on("end", () => {
        if (response.statusCode !== 200) {
          const error = new Error("resolver returned " + response.statusCode);
          error.statusCode = response.statusCode;
          reject(error);
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on("timeout", () => request.destroy(new Error("resolver timeout")));
    request.on("error", reject);
    request.end(signed.body);
  });
}
`;
}
