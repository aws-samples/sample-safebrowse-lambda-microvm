// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/** Authn/authz branches of `GET /sessions/{id}`. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { APIGatewayProxyEvent } from "aws-lambda";

const mocks = vi.hoisted(() => ({
  lookups: [] as string[],
  audit: [] as unknown[],
  flushed: 0,
}));

vi.mock("./audit-log.js", () => ({
  getAuditEmitter: () => ({
    emitSessionAccessDenied: (entry: unknown) => mocks.audit.push(entry),
  }),
  flushAudit: async () => {
    mocks.flushed += 1;
  },
}));

vi.mock("./runtime.js", () => ({
  getSessionRepository: () => ({
    getSession: async (sessionId: string) => {
      mocks.lookups.push(sessionId);
      if (sessionId !== "sess-1") return null;
      return {
        sessionId: "sess-1",
        userId: "user-1",
        status: "ACTIVE",
        createdAt: "2026-12-15T00:00:00.000Z",
        expiresAt: "2026-12-15T01:00:00.000Z",
        microVmEndpoint: "https://mv-1.example.com",
      };
    },
  }),
}));

import { handler } from "./get-session.handler.js";

const event = (sub: string | undefined, id: string | null = "sess-1", extra: Record<string, unknown> = {}) =>
  ({
    pathParameters: id === null ? null : { id },
    requestContext: { authorizer: sub === undefined ? {} : { jwt: { claims: { sub } } } },
    headers: {},
    ...extra,
  }) as unknown as APIGatewayProxyEvent;

const body = (result: { body: string }) => JSON.parse(result.body) as Record<string, unknown>;

describe("get-session authn/authz", () => {
  beforeEach(() => {
    mocks.lookups.length = 0;
    mocks.audit.length = 0;
    mocks.flushed = 0;
  });

  it("returns 200 with the session details for the owner", async () => {
    const result = await handler(event("user-1"));
    expect(result.statusCode).toBe(200);
    expect(body(result)).toEqual({
      status: "ACTIVE",
      createdAt: "2026-12-15T00:00:00.000Z",
      expiresAt: "2026-12-15T01:00:00.000Z",
      microVmEndpoint: "https://mv-1.example.com",
    });
  });

  it("returns 403 and no session details for a non-owner", async () => {
    const result = await handler(event("user-2"));
    expect(result.statusCode).toBe(403);
    expect(body(result)).toEqual({ errorCode: "FORBIDDEN", message: "Not authorized to access this session" });
    expect(result.body).not.toContain("mv-1.example.com");
  });

  it("records session-access-denied for a non-owner and flushes before returning", async () => {
    await handler(event("user-2"));
    expect(mocks.audit).toEqual([{ sessionId: "sess-1", userId: "user-2", action: "get-session" }]);
    expect(mocks.flushed).toBe(1);
  });

  it("records no audit entry for the owner, an unknown session, or a missing subject", async () => {
    await handler(event("user-1"));
    await handler(event("user-1", "sess-unknown"));
    await handler(event(undefined));
    expect(mocks.audit).toEqual([]);
    expect(mocks.flushed).toBe(3);
  });

  it("returns 401 without a JWT subject and does not read the session", async () => {
    const result = await handler(event(undefined));
    expect(result.statusCode).toBe(401);
    expect(body(result)["errorCode"]).toBe("UNAUTHENTICATED");
    expect(mocks.lookups).toEqual([]);
  });

  it("returns 401 for an empty subject even when an Authorization header is present", async () => {
    const result = await handler(
      event("", "sess-1", { headers: { Authorization: "Bearer forged" } }),
    );
    expect(result.statusCode).toBe(401);
    expect(mocks.lookups).toEqual([]);
  });

  it("returns 404 for an unknown session", async () => {
    const result = await handler(event("user-1", "sess-unknown"));
    expect(result.statusCode).toBe(404);
    expect(body(result)["errorCode"]).toBe("SESSION_NOT_FOUND");
  });

  it("returns 400 when the session id is missing", async () => {
    const result = await handler(event("user-1", null));
    expect(result.statusCode).toBe(400);
    expect(mocks.lookups).toEqual([]);
  });
});
