// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Unit tests for the infra-owned Lambda adapters (task 6.1 → verified by 6.2).
 *
 * Two mapping concerns are covered:
 *
 * 1. Each service adapter (create/get/delete) maps a transport-agnostic
 *    use-case result `{ ok, status, body }` to the correct
 *    `APIGatewayProxyResult` (statusCode = status, JSON body, JSON content-type)
 *    regardless of the `ok` flag — so both success and error tuples are mapped
 *    purely by their `status`/`body`.
 * 2. Identity comes only from the JWT authorizer `sub` claim; a
 *    missing claim fails closed (no principalId / raw-header fallback), and
 *    the legacy session-token paths of get/delete are gone.
 *
 * Requirements: 4.7. This is Infrastructure-as-Code adapter glue; per the design
 * doc, property-based testing does not apply — these are deterministic unit
 * tests. The `control-plane` use-case classes and the SDK-client `runtime.js`
 * seam are stubbed so the tests exercise the adapter's mapping in isolation,
 * without any live AWS dependency; the authorizer's real `authenticateCreateSession`
 * gate is preserved (only the service classes are overridden).
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import type { APIGatewayProxyEvent } from "aws-lambda";

/** Mutable holder for the tuple each stubbed service `.handle()` returns. */
const mocks = vi.hoisted(() => ({
  results: {
    create: undefined as unknown,
    get: undefined as unknown,
    delete: undefined as unknown,
  },
}));

// Preserve the real control-plane exports (notably `authenticateCreateSession`,
// which the authorizer adapter genuinely relies on) and override only the
// create service class + the audit-emitter factory the create handler constructs.
vi.mock("@safebrowse/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@safebrowse/control-plane")>();
  class CreateSessionService {
    constructor(_deps: unknown) {}
    async handle(_req: unknown): Promise<unknown> {
      return mocks.results.create;
    }
  }
  return {
    ...actual,
    CreateSessionService,
    createStructuredJsonAuditEmitter: () => ({ emit: () => undefined }),
  };
});

// Stub the SDK-backed dependency seam so the handlers never construct a real
// DynamoDB client or resolve a Secrets Manager secret. The stubbed service
// classes ignore these deps entirely.
vi.mock("./runtime.js", () => ({
  getSessionRepository: () => ({}),
  getSessionTokenService: async () => ({}),
}));

// Imported after the mocks are registered (vi.mock is hoisted above imports).
import { handler as createHandler } from "./create-session.handler.js";
import { handler as getHandler } from "./get-session.handler.js";
import { handler as deleteHandler } from "./delete-session.handler.js";
import { resolveCredential } from "./http.js";

/** A minimal `APIGatewayProxyEvent` sufficient for the adapters under test. */
function proxyEvent(
  overrides: Partial<APIGatewayProxyEvent> = {},
): APIGatewayProxyEvent {
  return {
    headers: {},
    pathParameters: { id: "session-1" },
    queryStringParameters: null,
    requestContext: { authorizer: { jwt: { claims: { sub: "user-abc" } } } },
    ...overrides,
  } as unknown as APIGatewayProxyEvent;
}

describe("service adapters map { ok, status, body } → APIGatewayProxyResult", () => {
  beforeEach(() => {
    mocks.results.create = undefined;
    mocks.results.get = undefined;
    mocks.results.delete = undefined;
  });

  describe("create-session adapter", () => {
    it("maps a success tuple to statusCode=status with a JSON body", async () => {
      mocks.results.create = {
        ok: true,
        status: 201,
        body: {
          sessionId: "s1",
          status: "ACTIVE",
        },
      };

      const result = await createHandler(proxyEvent());

      expect(result.statusCode).toBe(201);
      expect(result.headers).toEqual({ "Content-Type": "application/json" });
      expect(result.body).toBe(
        JSON.stringify({
          sessionId: "s1",
          status: "ACTIVE",
        }),
      );
    });

    it("maps an error tuple (ok=false) purely by its status/body", async () => {
      mocks.results.create = {
        ok: false,
        status: 504,
        body: { errorCode: "PROVISION_TIMEOUT" },
      };

      const result = await createHandler(proxyEvent());

      expect(result.statusCode).toBe(504);
      expect(result.body).toBe(JSON.stringify({ errorCode: "PROVISION_TIMEOUT" }));
    });
  });

  describe("get-session / delete-session adapters", () => {
    it.each([
      ["get", getHandler],
      ["delete", deleteHandler],
    ] as const)("%s: returns 401 without a JWT sub and never uses the legacy token path", async (_name, handler) => {
      mocks.results.get = { ok: true, status: 200, body: { leaked: true } };
      mocks.results.delete = { ok: true, status: 200, body: { leaked: true } };

      const result = await handler(
        proxyEvent({
          requestContext: { authorizer: { principalId: "attacker" } } as never,
          headers: { Authorization: "Bearer forged" },
          queryStringParameters: { t: "forged" },
        }),
      );

      expect(result.statusCode).toBe(401);
      expect(result.body).not.toContain("leaked");
    });
  });
});

describe("resolveCredential (fail closed)", () => {
  it("returns the JWT sub claim", () => {
    expect(resolveCredential(proxyEvent())).toBe("user-abc");
  });

  it("ignores principalId and the raw Authorization header", () => {
    expect(
      resolveCredential(
        proxyEvent({
          requestContext: { authorizer: { principalId: "attacker" } } as never,
          headers: { Authorization: "Bearer victim-user-id" },
        }),
      ),
    ).toBeUndefined();
    expect(
      resolveCredential(
        proxyEvent({ requestContext: {} as never, headers: { Authorization: "victim" } }),
      ),
    ).toBeUndefined();
  });
});
