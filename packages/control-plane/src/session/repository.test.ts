// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Unit tests for the in-memory Session repository — the pure-logic model of the
 * conditional-write invariants (Req 1.1, 1.8, 1.2/1.5, 6.2/6.6, 3.5/3.6, 7.2).
 */
import { describe, expect, it } from "vitest";
import {
  CONNECTION_LIMIT,
  ERROR_CODES,
  PER_USER_SESSION_CAP,
  SESSION_TTL_SEC,
  SafeBrowseError,
} from "@safebrowse/shared";

import { InMemorySessionRepository } from "./repository.js";
import { SessionAllocationError } from "./allocator.js";
import type { MicroVmBinding } from "./allocator.js";

function binding(overrides: Partial<MicroVmBinding> = {}): MicroVmBinding {
  return {
    microVmId: "mvm-1",
    microVmEndpoint: "https://mvm-1.example",
    authTokenRef: "auth-ref-1",
    ...overrides,
  };
}

describe("InMemorySessionRepository", () => {
  it("creates a PROVISIONING record with a unique id and the TTL attribute (Req 1.1, 7.2)", async () => {
    const createdAt = new Date("2024-01-01T00:00:00.000Z");
    const repo = new InMemorySessionRepository({ now: () => createdAt });

    const record = await repo.createSession({ userId: "user-a" });

    expect(record.status).toBe("PROVISIONING");
    expect(record.sessionId).toMatch(/[0-9a-f-]{36}/);
    expect(record.connectionLimit).toBe(CONNECTION_LIMIT);
    expect(record.activeConnections).toBe(0);
    // expiresAt is createdAt + Session_TTL in epoch seconds (the TTL attribute).
    expect(record.expiresAt).toBe(Math.floor(createdAt.getTime() / 1000) + SESSION_TTL_SEC);
  });

  it("assigns distinct ids across many creations (Req 1.1)", async () => {
    const repo = new InMemorySessionRepository();
    const ids = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      const record = await repo.createSession({ userId: `user-${i}` });
      ids.add(record.sessionId);
    }
    expect(ids.size).toBe(50);
  });

  it("rejects creation past the per-user cap with CONCURRENT_SESSION_LIMIT (Req 1.8)", async () => {
    const repo = new InMemorySessionRepository({ perUserSessionCap: 2 });
    await repo.createSession({ userId: "user-a" });
    await repo.createSession({ userId: "user-a" });

    await expect(repo.createSession({ userId: "user-a" })).rejects.toMatchObject({
      errorCode: ERROR_CODES.CONCURRENT_SESSION_LIMIT,
    });
    // A different user is unaffected.
    await expect(repo.createSession({ userId: "user-b" })).resolves.toBeDefined();
  });

  it("binds exactly one MicroVM and rejects a second bind (Req 1.2/1.5)", async () => {
    const repo = new InMemorySessionRepository();
    const { sessionId } = await repo.createSession({ userId: "user-a" });

    const bound = await repo.bindMicroVm(sessionId, binding());
    expect(bound.microVmId).toBe("mvm-1");
    expect(bound.ephemeralStorageId).toBe("mvm-1");

    await expect(
      repo.bindMicroVm(sessionId, binding({ microVmId: "mvm-2" })),
    ).rejects.toBeInstanceOf(SessionAllocationError);
  });

  it("never reuses a microVmId or storage id across sessions (Req 6.2/6.6)", async () => {
    const repo = new InMemorySessionRepository();
    const first = await repo.createSession({ userId: "user-a" });
    const second = await repo.createSession({ userId: "user-b" });
    await repo.bindMicroVm(first.sessionId, binding({ microVmId: "mvm-x", ephemeralStorageId: "stg-x" }));

    await expect(
      repo.bindMicroVm(second.sessionId, binding({ microVmId: "mvm-x", ephemeralStorageId: "stg-y" })),
    ).rejects.toMatchObject({ kind: "MICROVM_REUSE" });

    await expect(
      repo.bindMicroVm(second.sessionId, binding({ microVmId: "mvm-z", ephemeralStorageId: "stg-x" })),
    ).rejects.toMatchObject({ kind: "STORAGE_REUSE" });
  });

  it("rejects binding to an unknown session (SESSION_NOT_FOUND)", async () => {
    const repo = new InMemorySessionRepository();
    await expect(repo.bindMicroVm("missing", binding())).rejects.toMatchObject({
      kind: "SESSION_NOT_FOUND",
    });
  });

  it("enforces the single-connection limit and frees the slot on close (Req 3.5/3.6)", async () => {
    const repo = new InMemorySessionRepository();
    const { sessionId } = await repo.createSession({ userId: "user-a" });

    const opened = await repo.openConnection(sessionId);
    expect(opened.activeConnections).toBe(1);

    await expect(repo.openConnection(sessionId)).rejects.toMatchObject({
      errorCode: ERROR_CODES.CONNECTION_LIMIT,
    });

    const closed = await repo.closeConnection(sessionId);
    expect(closed.activeConnections).toBe(0);

    // Slot freed → a fresh connection succeeds again.
    await expect(repo.openConnection(sessionId)).resolves.toMatchObject({
      activeConnections: 1,
    });
  });

  it("close is idempotent at zero and open on a missing session throws", async () => {
    const repo = new InMemorySessionRepository();
    const { sessionId } = await repo.createSession({ userId: "user-a" });

    const stillZero = await repo.closeConnection(sessionId);
    expect(stillZero.activeConnections).toBe(0);

    await expect(repo.openConnection("missing")).rejects.toBeInstanceOf(SessionAllocationError);
  });

  it("defaults the per-user cap to PER_USER_SESSION_CAP", async () => {
    const repo = new InMemorySessionRepository();
    for (let i = 0; i < PER_USER_SESSION_CAP; i += 1) {
      await repo.createSession({ userId: "user-a" });
    }
    await expect(repo.createSession({ userId: "user-a" })).rejects.toBeInstanceOf(SafeBrowseError);
  });
});
