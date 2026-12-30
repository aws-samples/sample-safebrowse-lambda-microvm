// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Unit tests for create-embed-token and resolve-embed-token Lambda handlers.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { APIGatewayProxyEvent } from "aws-lambda";
import type { SessionRecord } from "@safebrowse/control-plane";
import { EmbedTokenService } from "@safebrowse/control-plane";
import { hashViewerSecret } from "./embed-viewer-store.js";

const mocks = vi.hoisted(() => ({
  session: undefined as SessionRecord | undefined,
  items: new Map<string, Record<string, unknown>>(),
  audit: [] as unknown[],
}));

vi.mock("./runtime.js", async () => {
  const { EmbedViewerStore } = await import("./embed-viewer-store.js");
  // In-memory Session_Table honouring attribute_not_exists(pk).
  const fakeClient = {
    put: async (input: { Item: Record<string, unknown>; ConditionExpression?: string }) => {
      const pk = String(input.Item["pk"]);
      if (input.ConditionExpression === "attribute_not_exists(pk)" && mocks.items.has(pk)) {
        throw Object.assign(new Error("conditional"), { name: "ConditionalCheckFailedException" });
      }
      mocks.items.set(pk, { ...input.Item });
    },
    get: async (input: { Key: { pk: string } }) => mocks.items.get(input.Key.pk),
  };
  const store = new EmbedViewerStore(fakeClient as never, "table");
  return {
    getSessionRepository: () => ({
      getSession: async () => mocks.session,
    }),
    getEmbedViewerStore: () => store,
    getEmbedTokenService: async () =>
      new EmbedTokenService({ secret: "test-secret", ttlSec: 300 }),
  };
});

vi.mock("./audit-log.js", () => ({
  getAuditEmitter: () => ({
    emitSessionConnected: (entry: unknown) => mocks.audit.push(entry),
  }),
  flushAudit: async () => undefined,
}));

import { handler as createHandler } from "./create-embed-token.handler.js";
import {
  handler as resolveHandler,
  setAuthTokenMinterForTest,
} from "./resolve-embed-token.handler.js";

function activeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    sessionId: "sess-1",
    userId: "user-1",
    launchRegion: "us-east-1",
    status: "ACTIVE",
    microVmId: "mv-1",
    microVmEndpoint: "https://abc.lambda-microvm.us-east-1.on.aws",
    ephemeralStorageId: "es-1",
    authTokenRef: "on-demand:v1",
    sessionTokenHash: "hash",
    connectionLimit: 1,
    activeConnections: 0,
    terminationReason: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    lastInputAt: null,
    expiresAt: 9_999_999_999,
    terminatedAt: null,
    quarantined: false,
    kvsChannelArn: null,
    kvsChannelName: null,
    kvsRegion: null,
    ...overrides,
  };
}

function jwtEvent(
  overrides: Partial<APIGatewayProxyEvent> = {},
): APIGatewayProxyEvent {
  return {
    pathParameters: { id: "sess-1" },
    requestContext: {
      authorizer: {
        jwt: { claims: { sub: "user-1" } },
      },
    } as APIGatewayProxyEvent["requestContext"],
    headers: {},
    ...overrides,
  } as APIGatewayProxyEvent;
}

describe("create-embed-token handler", () => {
  beforeEach(() => {
    mocks.session = activeSession();
  });

  it("returns 401 when the caller is unauthenticated", async () => {
    const result = await createHandler(jwtEvent({ requestContext: {} as never }));

    expect(result.statusCode).toBe(401);
    expect(JSON.parse(result.body)).toMatchObject({ errorCode: "UNAUTHENTICATED" });
  });

  it("returns 403 when the caller does not own the session", async () => {
    mocks.session = activeSession({ userId: "other-user" });
    const result = await createHandler(jwtEvent());

    expect(result.statusCode).toBe(403);
    expect(JSON.parse(result.body)).toMatchObject({ errorCode: "UNAUTHORIZED" });
  });

  it("returns 409 when the session is not active or missing MicroVM binding", async () => {
    mocks.session = activeSession({
      status: "PROVISIONING",
      microVmEndpoint: null,
      authTokenRef: null,
    });
    const result = await createHandler(jwtEvent());

    expect(result.statusCode).toBe(409);
    expect(JSON.parse(result.body)).toMatchObject({ errorCode: "SESSION_NOT_ACTIVE" });
  });

  it("returns 409 for an ACTIVE session past its expiresAt", async () => {
    mocks.session = activeSession({ expiresAt: Math.floor(Date.now() / 1000) - 1 });
    const result = await createHandler(jwtEvent());

    expect(result.statusCode).toBe(409);
  });

  it("mints an embed token for the authenticated owner of an active session", async () => {
    const result = await createHandler(jwtEvent());

    expect(result.statusCode).toBe(201);
    const body = JSON.parse(result.body) as { embedToken: string; expiresAt: number };
    expect(body.embedToken.length).toBeGreaterThan(0);
    expect(body.expiresAt).toBeGreaterThan(Date.now());
  });
});

describe("resolve-embed-token handler", () => {
  const tokenService = new EmbedTokenService({ secret: "test-secret", ttlSec: 60 });

  const mintCalls: [string, string][] = [];

  beforeEach(() => {
    mocks.session = activeSession();
    mocks.items.clear();
    mintCalls.length = 0;
    setAuthTokenMinterForTest(async (region, microVmId) => {
      mintCalls.push([region, microVmId]);
      return "minted-jwe";
    });
  });

  it("mints the JWE on demand from launchRegion/microVmId, ignoring authTokenRef", async () => {
    // An older record still carrying a JWE must not be echoed back.
    mocks.session = activeSession({ authTokenRef: "legacy-stored-jwe" });
    const issued = tokenService.issue({ sessionId: "sess-1", userId: "user-1", now: () => Date.now() });
    const result = await resolveHandler({ body: JSON.stringify({ token: issued.token }) } as APIGatewayProxyEvent);
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).authToken).toBe("minted-jwe");
    expect(result.body).not.toContain("legacy-stored-jwe");
    expect(mintCalls).toEqual([["us-east-1", "mv-1"]]);
  });

  it("fails closed with 502 when minting fails", async () => {
    setAuthTokenMinterForTest(async () => {
      throw new Error("AccessDenied");
    });
    const issued = tokenService.issue({ sessionId: "sess-1", userId: "user-1", now: () => Date.now() });
    const result = await resolveHandler({ body: JSON.stringify({ token: issued.token }) } as APIGatewayProxyEvent);
    expect(result.statusCode).toBe(502);
    expect(result.body).not.toContain("jwe");
  });

  it("returns 401 for an expired embed token", async () => {
    const issued = tokenService.issue({
      sessionId: "sess-1",
      userId: "user-1",
      now: () => 1_000,
    });
    const result = await resolveHandler({
      body: JSON.stringify({ token: issued.token }),
    } as APIGatewayProxyEvent);

    expect(result.statusCode).toBe(401);
  });

  it("returns 401 for a tampered embed token", async () => {
    const issued = tokenService.issue({
      sessionId: "sess-1",
      userId: "user-1",
      now: () => Date.now(),
    });
    const tampered = `${issued.token}x`;
    const result = await resolveHandler({
      body: JSON.stringify({ token: tampered }),
    } as APIGatewayProxyEvent);

    expect(result.statusCode).toBe(401);
  });

  it("returns 404 when the session is inactive or missing MicroVM binding", async () => {
    const issued = tokenService.issue({
      sessionId: "sess-1",
      userId: "user-1",
      now: () => Date.now(),
    });
    mocks.session = activeSession({
      status: "TERMINATED",
      microVmEndpoint: null,
      authTokenRef: null,
    });
    const result = await resolveHandler({
      body: JSON.stringify({ token: issued.token }),
    } as APIGatewayProxyEvent);

    expect(result.statusCode).toBe(404);
    expect(JSON.parse(result.body)).toMatchObject({ errorCode: "SESSION_NOT_FOUND" });
  });

  it("resolves a valid embed token to MicroVM host and auth headers", async () => {
    const issued = tokenService.issue({
      sessionId: "sess-1",
      userId: "user-1",
      now: () => Date.now(),
    });
    const result = await resolveHandler({
      body: JSON.stringify({ token: issued.token }),
    } as APIGatewayProxyEvent);

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toMatchObject({
      microVmHost: "abc.lambda-microvm.us-east-1.on.aws",
      authToken: "minted-jwe",
      authPort: "3000",
    });
  });

  it("rejects a token passed as a path parameter (no unauthenticated GET resolver)", async () => {
    const issued = tokenService.issue({
      sessionId: "sess-1",
      userId: "user-1",
      now: () => Date.now(),
    });
    const result = await resolveHandler({
      pathParameters: { token: issued.token },
    } as unknown as APIGatewayProxyEvent);

    expect(result.statusCode).toBe(400);
    expect(mintCalls).toHaveLength(0);
  });

  it("resolves a token sent in the JSON body of POST /internal/embed-resolve", async () => {
    const issued = tokenService.issue({
      sessionId: "sess-1",
      userId: "user-1",
      now: () => Date.now(),
    });
    const result = await resolveHandler({
      body: JSON.stringify({ token: issued.token }),
      isBase64Encoded: false,
    } as APIGatewayProxyEvent);

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toMatchObject({ authPort: "3000" });
  });

  it("accepts a base64-encoded body", async () => {
    const issued = tokenService.issue({
      sessionId: "sess-1",
      userId: "user-1",
      now: () => Date.now(),
    });
    const result = await resolveHandler({
      body: Buffer.from(JSON.stringify({ token: issued.token })).toString("base64"),
      isBase64Encoded: true,
    } as APIGatewayProxyEvent);

    expect(result.statusCode).toBe(200);
  });

  it("rejects a missing or malformed token with 400", async () => {
    for (const body of [undefined, "", "not-json", JSON.stringify({ token: 1 })]) {
      const result = await resolveHandler({ body } as unknown as APIGatewayProxyEvent);
      expect(result.statusCode).toBe(400);
    }
  });

  it("refuses to resolve an ACTIVE session past its expiresAt", async () => {
    const issued = tokenService.issue({
      sessionId: "sess-1",
      userId: "user-1",
      now: () => Date.now(),
    });
    mocks.session = activeSession({ expiresAt: Math.floor(Date.now() / 1000) - 1 });
    const result = await resolveHandler({
      body: JSON.stringify({ token: issued.token }),
    } as APIGatewayProxyEvent);

    expect(result.statusCode).toBe(404);
  });
});

describe("One-time exchange and viewer grants", () => {
  const tokenService = new EmbedTokenService({ secret: "test-secret", ttlSec: 60 });
  const body = (payload: unknown) =>
    ({ body: JSON.stringify(payload), isBase64Encoded: false }) as APIGatewayProxyEvent;

  beforeEach(() => {
    mocks.session = activeSession();
    mocks.items.clear();
    setAuthTokenMinterForTest(async () => "minted-jwe");
  });

  it("records one session-connected audit entry per successful exchange", async () => {
    mocks.audit.length = 0;
    const issued = tokenService.issue({ sessionId: "sess-1", userId: "user-1", now: () => Date.now() });
    const { viewerSecret } = JSON.parse((await resolveHandler(body({ token: issued.token }))).body);
    await resolveHandler(body({ viewer: viewerSecret }));
    await resolveHandler(body({ token: issued.token }));
    expect(mocks.audit).toEqual([{ sessionId: "sess-1", userId: "user-1" }]);
  });

  it("exchanges a token once; a replay is rejected with 401", async () => {
    const issued = tokenService.issue({ sessionId: "sess-1", userId: "user-1", now: () => Date.now() });
    const first = await resolveHandler(body({ token: issued.token }));
    expect(first.statusCode).toBe(200);
    const parsed = JSON.parse(first.body);
    expect(parsed.viewerSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(parsed.viewerMaxAgeSec).toBeGreaterThan(0);
    expect(parsed.authToken).toBe("minted-jwe");

    const replay = await resolveHandler(body({ token: issued.token }));
    expect(replay.statusCode).toBe(401);
    expect(JSON.parse(replay.body).errorCode).toBe("EMBED_TOKEN_ALREADY_USED");
  });

  it("stores only the SHA-256 of the viewer secret, never the secret or the JWE", async () => {
    const issued = tokenService.issue({ sessionId: "sess-1", userId: "user-1", now: () => Date.now() });
    const { viewerSecret } = JSON.parse((await resolveHandler(body({ token: issued.token }))).body);
    const dump = JSON.stringify([...mocks.items.entries()]);
    expect(dump).not.toContain(viewerSecret);
    expect(dump).not.toContain("minted-jwe");
    expect(dump).toContain(`EMBEDVIEW#${hashViewerSecret(viewerSecret)}`);
    expect(dump).toContain(`EMBEDTOK#${issued.claims.tokenId}`);
  });

  it("resolves the viewer secret for later requests, bound to the same session", async () => {
    const issued = tokenService.issue({ sessionId: "sess-1", userId: "user-1", now: () => Date.now() });
    const { viewerSecret } = JSON.parse((await resolveHandler(body({ token: issued.token }))).body);
    const later = await resolveHandler(body({ viewer: viewerSecret }));
    expect(later.statusCode).toBe(200);
    expect(JSON.parse(later.body)).toEqual({
      microVmHost: "abc.lambda-microvm.us-east-1.on.aws",
      authToken: "minted-jwe",
      authPort: "3000",
      // Edge cache policy, bounded by the session's expiresAt.
      cacheTtlSec: 30,
      sessionExpiresAt: 9_999_999_999,
    });

    // Session ended → the viewer grant no longer works.
    mocks.session = activeSession({ status: "TERMINATED" });
    expect((await resolveHandler(body({ viewer: viewerSecret }))).statusCode).toBe(404);
  });

  it("rejects unknown, malformed and expired viewer secrets", async () => {
    expect((await resolveHandler(body({ viewer: "B".repeat(43) }))).statusCode).toBe(401);
    expect((await resolveHandler(body({ viewer: "short" }))).statusCode).toBe(401);
    mocks.session = activeSession({ expiresAt: Math.floor(Date.now() / 1000) + 1 });
    const issued = tokenService.issue({ sessionId: "sess-1", userId: "user-1", now: () => Date.now() });
    const { viewerSecret } = JSON.parse((await resolveHandler(body({ token: issued.token }))).body);
    const key = `EMBEDVIEW#${hashViewerSecret(viewerSecret)}`;
    mocks.items.set(key, { ...mocks.items.get(key), expiresAt: Math.floor(Date.now() / 1000) - 1 });
    expect((await resolveHandler(body({ viewer: viewerSecret }))).statusCode).toBe(401);
  });

  it("a failed JWE mint does not consume the token; the same token then succeeds", async () => {
    const issued = tokenService.issue({ sessionId: "sess-1", userId: "user-1", now: () => Date.now() });
    setAuthTokenMinterForTest(async () => {
      throw Object.assign(new Error("slow"), { name: "TimeoutError" });
    });
    const failed = await resolveHandler(body({ token: issued.token }));
    expect(failed.statusCode).toBe(502);
    expect([...mocks.items.keys()].some((k) => k.startsWith("EMBEDTOK#"))).toBe(false);
    expect([...mocks.items.keys()].some((k) => k.startsWith("EMBEDVIEW#"))).toBe(false);

    setAuthTokenMinterForTest(async () => "minted-jwe");
    const retried = await resolveHandler(body({ token: issued.token }));
    expect(retried.statusCode).toBe(200);
    // Still one-time after success.
    expect((await resolveHandler(body({ token: issued.token }))).statusCode).toBe(401);
  });

  it("rejects ambiguous bodies carrying both token and viewer", async () => {
    expect((await resolveHandler(body({ token: "a", viewer: "b" }))).statusCode).toBe(400);
  });
});
