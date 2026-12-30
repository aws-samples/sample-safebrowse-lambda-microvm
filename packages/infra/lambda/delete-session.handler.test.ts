// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { APIGatewayProxyEvent } from "aws-lambda";

const mocks = vi.hoisted(() => ({
  audit: [] as { kind: string; entry: unknown }[],
  flushed: 0,
  completeFails: false,
  terminateVmFails: false,
  // getSession returns these in order (the last one repeats).
  reads: [] as Record<string, unknown>[],
  terminateResult: undefined as Record<string, unknown> | undefined,
  calls: [] as string[],
  terminatedVmIds: [] as unknown[],
}));

const baseSession = {
  sessionId: "sess-1",
  userId: "user-1",
  status: "ACTIVE",
  microVmId: "mv-1",
  launchRegion: "us-east-1",
};

vi.mock("@aws-sdk/client-lambda-microvms", () => ({
  LambdaMicrovmsClient: class {
    async send(command: { input: { microvmIdentifier: unknown } }): Promise<unknown> {
      mocks.calls.push("TerminateMicrovm");
      mocks.terminatedVmIds.push(command.input.microvmIdentifier);
      if (mocks.terminateVmFails) throw new Error("terminate failed");
      return {};
    }
  },
  TerminateMicrovmCommand: class {
    constructor(readonly input: unknown) {}
  },
}));

vi.mock("./runtime.js", () => ({
  getSessionRepository: () => ({
    getSession: async () => {
      mocks.calls.push("getSession");
      const next = mocks.reads.length > 1 ? mocks.reads.shift() : mocks.reads[0];
      return next ?? baseSession;
    },
    terminateSession: async () => {
      mocks.calls.push("terminateSession");
      return mocks.terminateResult ?? { ...baseSession, status: "TERMINATING" };
    },
    completeTermination: async () => {
      mocks.calls.push("completeTermination");
      if (mocks.completeFails) throw new Error("boom");
      return { status: "TERMINATED", terminationReason: "user-initiated" };
    },
    failSession: async () => {
      mocks.calls.push("failSession");
      return { status: "FAILED" };
    },
  }),
}));

vi.mock("./audit-log.js", () => ({
  getAuditEmitter: () => ({
    emitSessionTerminated: (entry: unknown) => mocks.audit.push({ kind: "terminated", entry }),
    emitSessionFailure: (entry: unknown) => mocks.audit.push({ kind: "failure", entry }),
    emitSessionAccessDenied: (entry: unknown) => mocks.audit.push({ kind: "denied", entry }),
  }),
  flushAudit: async () => {
    mocks.flushed += 1;
  },
}));

import { handler } from "./delete-session.handler.js";

const event = (sub: string | undefined) =>
  ({
    pathParameters: { id: "sess-1" },
    requestContext: { authorizer: sub === undefined ? {} : { jwt: { claims: { sub } } } },
    headers: {},
  }) as unknown as APIGatewayProxyEvent;

describe("delete-session audit", () => {
  beforeEach(() => {
    mocks.audit.length = 0;
    mocks.flushed = 0;
    mocks.completeFails = false;
    mocks.terminateVmFails = false;
    mocks.reads = [];
    mocks.terminateResult = undefined;
    mocks.calls.length = 0;
    mocks.terminatedVmIds.length = 0;
  });

  it("records session-terminated with the owner and flushes before returning", async () => {
    const result = await handler(event("user-1"));
    expect(result.statusCode).toBe(200);
    expect(mocks.audit).toEqual([
      {
        kind: "terminated",
        entry: { sessionId: "sess-1", userId: "user-1", terminationReason: "user-initiated" },
      },
    ]);
    expect(mocks.flushed).toBe(1);
  });

  it("records session-failure when teardown fails", async () => {
    mocks.completeFails = true;
    await handler(event("user-1"));
    expect(mocks.audit).toEqual([
      {
        kind: "failure",
        entry: { sessionId: "sess-1", userId: "user-1", failureReason: "TERMINATE_FAILED" },
      },
    ]);
  });

  it("records session-access-denied for another user's session and does not terminate", async () => {
    const result = await handler(event("user-2"));
    expect(result.statusCode).toBe(403);
    expect(mocks.audit).toEqual([
      {
        kind: "denied",
        entry: { sessionId: "sess-1", userId: "user-2", action: "delete-session" },
      },
    ]);
    expect(mocks.calls).toEqual(["getSession"]);
    expect(mocks.flushed).toBe(1);
  });

  it("terminates the VM bound after the snapshot, using the record from terminateSession", async () => {
    mocks.reads = [{ ...baseSession, status: "PROVISIONING", microVmId: null }];
    mocks.terminateResult = { ...baseSession, status: "TERMINATING", microVmId: "mv-late" };

    const result = await handler(event("user-1"));

    expect(result.statusCode).toBe(200);
    expect(mocks.terminatedVmIds).toEqual(["mv-late"]);
    expect(mocks.calls).toContain("completeTermination");
  });

  it("re-reads the record when terminateSession returns no VM id", async () => {
    mocks.reads = [
      { ...baseSession, status: "PROVISIONING", microVmId: null },
      { ...baseSession, status: "TERMINATING", microVmId: "mv-reread" },
    ];
    mocks.terminateResult = { ...baseSession, status: "TERMINATING", microVmId: null };

    await handler(event("user-1"));

    expect(mocks.terminatedVmIds).toEqual(["mv-reread"]);
  });

  it("does not release the slot for a PROVISIONING session with no VM yet", async () => {
    mocks.reads = [{ ...baseSession, status: "PROVISIONING", microVmId: null }];
    mocks.terminateResult = { ...baseSession, status: "TERMINATING", microVmId: null };

    const result = await handler(event("user-1"));

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ status: "TERMINATING" });
    expect(mocks.calls).not.toContain("completeTermination");
    expect(mocks.calls).not.toContain("failSession");
    expect(mocks.calls).not.toContain("TerminateMicrovm");
  });

  it("does not release the slot when TerminateMicrovm fails, so a running VM never loses its slot", async () => {
    mocks.terminateVmFails = true;

    const result = await handler(event("user-1"));

    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body)).toMatchObject({ errorCode: "TERMINATE_FAILED" });
    expect(mocks.calls).not.toContain("completeTermination");
    expect(mocks.calls).not.toContain("failSession");
  });
});
