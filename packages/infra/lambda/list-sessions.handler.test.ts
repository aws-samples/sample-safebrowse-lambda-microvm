// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/** Authn/authz branches of `GET /sessions`. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  process.env["TABLE_NAME"] = "sessions";
  process.env["USER_ID_INDEX_NAME"] = "userId-index";
  return { queries: [] as Record<string, unknown>[] };
});

const ITEMS = [
  { sessionId: "sess-a1", userId: "user-a", status: "ACTIVE", createdAt: "2026-12-15T02:00:00.000Z" },
  { sessionId: "sess-a2", userId: "user-a", status: "TERMINATED", createdAt: "2026-12-15T01:00:00.000Z", terminatedAt: "2026-12-15T01:30:00.000Z" },
  { sessionId: "sess-b1", userId: "user-b", status: "ACTIVE", createdAt: "2026-12-15T03:00:00.000Z" },
];

vi.mock("./runtime.js", () => ({
  getSessionDynamoClient: () => ({
    // Behaves like the GSI: returns only items whose userId matches :uid.
    query: async (input: { ExpressionAttributeValues: Record<string, unknown> }) => {
      mocks.queries.push(input as unknown as Record<string, unknown>);
      return ITEMS.filter((item) => item.userId === input.ExpressionAttributeValues[":uid"]);
    },
  }),
}));

import { handler } from "./list-sessions.handler.js";

type Event = Parameters<typeof handler>[0];
const event = (claims: Record<string, string> | undefined, extra: Record<string, unknown> = {}): Event =>
  ({ requestContext: { authorizer: claims === undefined ? {} : { jwt: { claims } } }, ...extra }) as unknown as Event;

const result = async (e: Event) => {
  const r = (await handler(e)) as { statusCode: number; body: string };
  return { statusCode: r.statusCode, body: JSON.parse(r.body) as Record<string, unknown> };
};

describe("list-sessions authn/authz", () => {
  beforeEach(() => {
    mocks.queries.length = 0;
  });

  it("returns 401 without a JWT subject and does not query", async () => {
    const r = await result(event(undefined));
    expect(r.statusCode).toBe(401);
    expect(mocks.queries).toEqual([]);
  });

  it("returns 401 for an empty subject", async () => {
    const r = await result(event({ sub: "" }));
    expect(r.statusCode).toBe(401);
    expect(mocks.queries).toEqual([]);
  });

  it("returns only the caller's sessions, keyed on the JWT subject", async () => {
    const r = await result(event({ sub: "user-a" }));
    expect(r.statusCode).toBe(200);
    const ids = (r.body["sessions"] as { sessionId: string }[]).map((s) => s.sessionId);
    expect(ids).toEqual(["sess-a1", "sess-a2"]);
    expect(mocks.queries).toHaveLength(1);
    expect(mocks.queries[0]).toMatchObject({
      TableName: "sessions",
      IndexName: "userId-index",
      ExpressionAttributeValues: { ":uid": "user-a" },
    });
  });

  it("ignores caller-supplied user ids outside the JWT claims", async () => {
    const r = await result(
      event(
        { sub: "user-b" },
        { queryStringParameters: { userId: "user-a" }, headers: { "x-user-id": "user-a" }, pathParameters: { userId: "user-a" } },
      ),
    );
    expect(r.statusCode).toBe(200);
    const ids = (r.body["sessions"] as { sessionId: string }[]).map((s) => s.sessionId);
    expect(ids).toEqual(["sess-b1"]);
    expect(mocks.queries[0]).toMatchObject({ ExpressionAttributeValues: { ":uid": "user-b" } });
  });

  it("returns an empty list for a user with no sessions", async () => {
    const r = await result(event({ sub: "user-c" }));
    expect(r.statusCode).toBe(200);
    expect(r.body).toEqual({ sessions: [] });
  });
});
