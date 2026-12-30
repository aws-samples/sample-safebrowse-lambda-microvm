// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Embed resolver Lambda entrypoint (called by Lambda@Edge, never by the SPA).
 *
 * The primary route is `POST /internal/embed-resolve` behind API Gateway
 * IAM authorization (SigV4, Lambda@Edge execution role only). The JSON body is
 * one of:
 *
 * - `{ "token": "<embed token>" }` — one-time exchange. The
 *   token's `tokenId` is consumed with a DynamoDB conditional write, so a
 *   replay returns 401. On success a fresh viewer secret is returned for the
 *   Edge to set as an HttpOnly cookie; only its SHA-256 is stored.
 * - `{ "viewer": "<viewer secret>" }` — subsequent requests carrying the
 *   viewer cookie.
 *
 * Both return the MicroVM host and a JWE minted on demand.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import type { SessionRecord } from "@safebrowse/control-plane";

import { jsonResult } from "./http.js";
import { getEmbedTokenService, getEmbedViewerStore, getSessionRepository } from "./runtime.js";
import { optionalIntEnv } from "./env.js";
import { isSessionExpired } from "./session-expiry.js";
import { createAuthTokenMinter, type MintAuthToken } from "./microvm-operations.js";
import { flushAudit, getAuditEmitter } from "./audit-log.js";

const microVmProxyPort = optionalIntEnv("EMBED_PROXY_PORT", 3000);

/**
 * How long Lambda@Edge may reuse a successful viewer-cookie resolution.
 * The Edge also caps it at 30 s and at the session's expiresAt.
 */
export const EDGE_VIEWER_CACHE_TTL_SEC = 30;

// The JWE is minted on demand and cached in memory only.
let mintAuthToken: MintAuthToken = createAuthTokenMinter();

/** Test seam. */
export function setAuthTokenMinterForTest(minter: MintAuthToken): void {
  mintAuthToken = minter;
}

export type ResolveRequest =
  | { readonly kind: "exchange"; readonly token: string }
  | { readonly kind: "viewer"; readonly viewer: string }
  | { readonly kind: "invalid" };

export async function handler(
  event: APIGatewayProxyEvent,
): Promise<APIGatewayProxyResult> {
  try {
    return await resolve(event);
  } finally {
    await flushAudit();
  }
}

async function resolve(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const request = parseResolveRequest(event);
  const now = Date.now();

  if (request.kind === "invalid") {
    return jsonResult(400, { errorCode: "INVALID_REQUEST", message: "Missing embed token" });
  }

  if (request.kind === "viewer") {
    const grant = await getEmbedViewerStore().getViewerGrant(request.viewer, now);
    if (grant === undefined) {
      return jsonResult(401, { errorCode: "VIEWER_NOT_AUTHORIZED", message: "Unknown or expired viewer" });
    }
    const session = await loadActiveSession(grant.sessionId, grant.userId, now);
    if (session === undefined) return sessionNotFound();
    return connect(session, {
      cacheTtlSec: EDGE_VIEWER_CACHE_TTL_SEC,
      sessionExpiresAt: Math.floor(Math.min(session.expiresAt, grant.expiresAt)),
    });
  }

  const tokenService = await getEmbedTokenService();
  const validation = tokenService.validate(request.token, { now: () => now });
  if (!validation.ok) {
    return jsonResult(401, validation.error);
  }
  const { claims } = validation;
  const session = await loadActiveSession(claims.sessionId, claims.userId, now);
  if (session === undefined) return sessionNotFound();

  // Mint the MicroVM JWE *before* consuming the token. If minting fails
  // or is slow (cold start), the caller gets an error and the token is still
  // unused, so a retry with the same token can succeed. Consumption below is
  // still a single conditional write, so one-time semantics are unchanged.
  const minted = await mintFor(session);
  if (!minted.ok) return minted.result;

  // Each embed token may be exchanged once.
  const store = getEmbedViewerStore();
  const fresh = await store.consumeEmbedToken(claims.tokenId, claims.expiresAt);
  if (!fresh) {
    return jsonResult(401, {
      errorCode: "EMBED_TOKEN_ALREADY_USED",
      message: "Embed token has already been used",
    });
  }
  const viewerExpiresAt = Math.floor(session.expiresAt);
  const viewerSecret = await store.createViewerGrant({
    sessionId: session.sessionId,
    userId: session.userId,
    expiresAt: viewerExpiresAt,
  });
  const viewerMaxAgeSec = Math.max(0, viewerExpiresAt - Math.floor(now / 1000));
  // One `session-connected` entry per successful embed-token exchange (a new
  // viewer). Later viewer-cookie requests are per-HTTP-request and not audited.
  getAuditEmitter().emitSessionConnected({ sessionId: session.sessionId, userId: session.userId });
  return connectedResult(session, minted.authToken, { viewerSecret, viewerMaxAgeSec });
}

async function loadActiveSession(
  sessionId: string,
  userId: string,
  now: number,
): Promise<(SessionRecord & { microVmEndpoint: string; microVmId: string }) | undefined> {
  const session = await getSessionRepository().getSession(sessionId);
  if (
    session === undefined ||
    session.status !== "ACTIVE" ||
    isSessionExpired(session, now) ||
    session.userId !== userId ||
    session.microVmEndpoint === null ||
    session.microVmId === null
  ) {
    return undefined;
  }
  return session as SessionRecord & { microVmEndpoint: string; microVmId: string };
}

function sessionNotFound(): APIGatewayProxyResult {
  return jsonResult(404, {
    errorCode: "SESSION_NOT_FOUND",
    message: "No active session for embed token",
  });
}

type ActiveSession = SessionRecord & { microVmEndpoint: string; microVmId: string };
type ConnectExtra =
  | { viewerSecret: string; viewerMaxAgeSec: number }
  | { cacheTtlSec: number; sessionExpiresAt: number };

async function mintFor(
  session: ActiveSession,
): Promise<{ ok: true; authToken: string } | { ok: false; result: APIGatewayProxyResult }> {
  try {
    return { ok: true, authToken: await mintAuthToken(session.launchRegion, session.microVmId) };
  } catch (error) {
    console.error("[resolve-embed] auth token mint failed:", (error as Error)?.name);
    return {
      ok: false,
      result: jsonResult(502, {
        errorCode: "MICROVM_AUTH_UNAVAILABLE",
        message: "Could not authorize the MicroVM connection",
      }),
    };
  }
}

async function connect(session: ActiveSession, extra?: ConnectExtra): Promise<APIGatewayProxyResult> {
  const minted = await mintFor(session);
  if (!minted.ok) return minted.result;
  return connectedResult(session, minted.authToken, extra);
}

function connectedResult(
  session: ActiveSession,
  authToken: string,
  extra?: ConnectExtra,
): APIGatewayProxyResult {
  return jsonResult(200, {
    microVmHost: toHost(session.microVmEndpoint),
    authToken,
    authPort: String(microVmProxyPort),
    ...(extra !== undefined ? extra : {}),
  });
}

function toHost(endpoint: string): string {
  const normalized = endpoint.includes("://") ? endpoint : `https://${endpoint}`;
  return new URL(normalized).host;
}

/** Classify the JSON request body sent by Lambda@Edge. */
export function parseResolveRequest(
  event: Pick<APIGatewayProxyEvent, "body" | "isBase64Encoded">,
): ResolveRequest {
  const raw = event.body;
  if (typeof raw !== "string" || raw.length === 0) return { kind: "invalid" };
  const decoded = event.isBase64Encoded ? Buffer.from(raw, "base64").toString("utf8") : raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return { kind: "invalid" };
  }
  if (typeof parsed !== "object" || parsed === null) return { kind: "invalid" };
  const { token, viewer } = parsed as { token?: unknown; viewer?: unknown };
  if (typeof token === "string" && token.length > 0 && viewer === undefined) {
    return { kind: "exchange", token };
  }
  if (typeof viewer === "string" && viewer.length > 0 && token === undefined) {
    return { kind: "viewer", viewer };
  }
  return { kind: "invalid" };
}
