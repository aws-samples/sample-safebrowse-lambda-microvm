// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Unit tests for the Session lifecycle-enforcement + MicroVM teardown
 * coordinator (task 10.4).
 *
 * Exercises the full "Teardown (idle / TTL / user-end / crash)" flow against the
 * in-memory repository, the real MicroVmDestroyer, the AuditEmitter, and a
 * ControllableClock — asserting idle/TTL/force-release termination, URL+token
 * invalidation on TERMINATING (Req 7.4), `terminate-microvm` destruction
 * (Req 6.3 / 8.2), capacity release back to the pool (Req 9.2), audit emission
 * (Req 10.3), suspend/resume wiring, and unexpected-termination handling
 * (Req 8.4).
 */
import { describe, expect, it, vi } from "vitest";
import { IDLE_TIMEOUT_SEC, SESSION_TTL_SEC } from "@safebrowse/shared";
import { ControllableClock } from "@safebrowse/shared/testing";

import { AuditEmitter } from "../audit.js";
import type { AuditEntry } from "../audit.js";
import { MicroVmDestroyer } from "../destruction.js";
import type { DestroyMicroVm } from "../destruction.js";
import { InMemorySessionRepository } from "./repository.js";
import { SessionLifecycleCoordinator } from "./lifecycle.js";
import type {
  ResumeMicroVm,
  SessionLifecycleCoordinatorConfig,
  SuspendMicroVm,
} from "./lifecycle.js";
import type { SessionRecord } from "./record.js";

const START_MS = 1_000_000;

interface Harness {
  clock: ControllableClock;
  repository: InMemorySessionRepository;
  auditEntries: AuditEntry[];
  destroyCalls: string[];
  makeCoordinator(
    record: SessionRecord,
    overrides?: Partial<SessionLifecycleCoordinatorConfig>,
  ): SessionLifecycleCoordinator;
}

/** Build the shared test harness (clock, repo, audit sink, destroyer). */
function harness(destroy?: DestroyMicroVm): Harness {
  const clock = new ControllableClock(START_MS);
  const repository = new InMemorySessionRepository({ now: () => new Date(clock.now()) });
  const auditEntries: AuditEntry[] = [];
  const audit = new AuditEmitter({
    sink: { write: (entry) => auditEntries.push(entry) },
    now: () => clock.now(),
  });
  const destroyCalls: string[] = [];
  const destroyer = new MicroVmDestroyer({
    destroy:
      destroy ??
      ((target): void => {
        destroyCalls.push(target.microVmId);
      }),
    raiseAlert: () => {},
    now: () => clock.now(),
  });
  return {
    clock,
    repository,
    auditEntries,
    destroyCalls,
    makeCoordinator(record, overrides = {}): SessionLifecycleCoordinator {
      return new SessionLifecycleCoordinator({
        record,
        clock,
        repository,
        destroyer,
        audit,
        ...overrides,
      });
    },
  };
}

/**
 * Seed an ACTIVE session in the repository (create → bind MicroVM → activate)
 * and return its live record snapshot.
 */
async function seedActive(
  repository: InMemorySessionRepository,
  overrides: { userId?: string; microVmId?: string } = {},
): Promise<SessionRecord> {
  const userId = overrides.userId ?? "alice";
  const microVmId = overrides.microVmId ?? "mvm-1";
  const created = await repository.createSession({ userId });
  await repository.bindMicroVm(created.sessionId, {
    microVmId,
    microVmEndpoint: `https://${microVmId}.example`,
    authTokenRef: `auth-${microVmId}`,
    ephemeralStorageId: `stg-${microVmId}`,
  });
  const active = await repository.activateSession(created.sessionId, {
    sessionTokenHash: "hash-1",
  });
  return active;
}

describe("SessionLifecycleCoordinator", () => {
  it("terminates on idle timeout: invalidates token, destroys the VM, releases capacity, audits (Req 7.1/7.4/6.3/9.2/10.3)", async () => {
    const h = harness();
    const record = await seedActive(h.repository, { microVmId: "mvm-idle" });
    const coordinator = h.makeCoordinator(record);

    // No termination before the idle timeout.
    h.clock.advance(IDLE_TIMEOUT_SEC * 1000 - 1);
    expect(coordinator.status).toBe("ACTIVE");

    // Cross the 300 s idle boundary → TERMINATING → teardown.
    h.clock.advance(1);
    expect(coordinator.status).toBe("TERMINATING");
    expect(coordinator.terminationReason).toBe("idle-timeout");

    const outcome = await coordinator.whenSettled();
    expect(outcome).toEqual({ ok: true, reason: "idle-timeout", quarantined: false });
    expect(coordinator.status).toBe("TERMINATED");

    // terminate-microvm destroyed the bound VM (Req 6.3 / 8.2).
    expect(h.destroyCalls).toEqual(["mvm-idle"]);

    // The persisted record: TERMINATED, token tombstoned (Req 7.4), reason recorded.
    const persisted = await h.repository.getSession(record.sessionId);
    expect(persisted?.status).toBe("TERMINATED");
    expect(persisted?.sessionTokenHash).toBeNull();
    expect(persisted?.terminationReason).toBe("idle-timeout");
    expect(persisted?.terminatedAt).not.toBeNull();

    // A `session-terminated` audit entry was emitted (Req 10.3).
    expect(h.auditEntries).toContainEqual(
      expect.objectContaining({
        event: "session-terminated",
        sessionId: record.sessionId,
        terminationReason: "idle-timeout",
      }),
    );
  });

  it("resets the idle timer on each Input_Event (Req 7.1)", async () => {
    const h = harness();
    const record = await seedActive(h.repository);
    const coordinator = h.makeCoordinator(record);

    // Advance almost to idle timeout, then record input to reset it.
    h.clock.advance(IDLE_TIMEOUT_SEC * 1000 - 10);
    expect(coordinator.recordInput()).toBe(true);

    // Another near-timeout advance: still ACTIVE because the timer was reset.
    h.clock.advance(IDLE_TIMEOUT_SEC * 1000 - 10);
    expect(coordinator.status).toBe("ACTIVE");

    // Now cross the (reset) boundary.
    h.clock.advance(10);
    expect(coordinator.status).toBe("TERMINATING");
    await coordinator.whenSettled();
  });

  it("terminates on TTL expiry regardless of activity (Req 7.2)", async () => {
    const h = harness();
    const record = await seedActive(h.repository);
    const coordinator = h.makeCoordinator(record);

    // Keep resetting the idle timer so only the TTL can fire.
    for (let elapsed = 0; elapsed < SESSION_TTL_SEC * 1000; elapsed += 60_000) {
      h.clock.advance(60_000);
      coordinator.recordInput();
    }

    expect(coordinator.status).toBe("TERMINATING");
    expect(coordinator.terminationReason).toBe("session-TTL-expiry");
    const outcome = await coordinator.whenSettled();
    expect(outcome?.reason).toBe("session-TTL-expiry");
    expect(coordinator.status).toBe("TERMINATED");
  });

  it("frees the per-user capacity slot on termination (Req 9.2/1.8)", async () => {
    const h = harness();
    const repository = new InMemorySessionRepository({
      now: () => new Date(h.clock.now()),
      perUserSessionCap: 1,
    });
    // Rebuild a coordinator factory bound to the capped repository.
    const record = await seedActive(repository, { userId: "bob", microVmId: "mvm-bob" });
    const coordinator = new SessionLifecycleCoordinator({
      record,
      clock: h.clock,
      repository,
      destroyer: new MicroVmDestroyer({
        destroy: () => {},
        raiseAlert: () => {},
        now: () => h.clock.now(),
      }),
    });

    // With the cap reached (1 active), a second create is rejected.
    await expect(repository.createSession({ userId: "bob" })).rejects.toBeDefined();

    // Terminate the session and let teardown release capacity.
    coordinator.requestUserTermination();
    await coordinator.whenSettled();
    expect(coordinator.status).toBe("TERMINATED");

    // Capacity was returned to the pool → a new session for the same user succeeds.
    await expect(repository.createSession({ userId: "bob" })).resolves.toBeDefined();
  });

  it("marks unexpected-termination and invalidates access on unexpected MicroVM death (Req 8.4)", async () => {
    const h = harness();
    const record = await seedActive(h.repository, { microVmId: "mvm-dead" });
    const coordinator = h.makeCoordinator(record);

    coordinator.reportUnexpectedDeath();
    expect(coordinator.status).toBe("TERMINATING");
    expect(coordinator.terminationReason).toBe("unexpected-termination");

    const outcome = await coordinator.whenSettled();
    expect(outcome).toEqual({ ok: true, reason: "unexpected-termination", quarantined: false });

    const persisted = await h.repository.getSession(record.sessionId);
    expect(persisted?.status).toBe("TERMINATED");
    expect(persisted?.sessionTokenHash).toBeNull();
    expect(persisted?.terminationReason).toBe("unexpected-termination");
  });

  it("marks the Session FAILED and quarantines when destruction keeps failing (Req 6.7/8.6)", async () => {
    const alerts: unknown[] = [];
    const clock = new ControllableClock(START_MS);
    const repository = new InMemorySessionRepository({ now: () => new Date(clock.now()) });
    const destroyer = new MicroVmDestroyer({
      destroy: () => {
        throw new Error("terminate-microvm failed");
      },
      raiseAlert: (alert) => alerts.push(alert),
      now: () => clock.now(),
    });
    const record = await seedActive(repository, { microVmId: "mvm-stuck" });
    const coordinator = new SessionLifecycleCoordinator({
      record,
      clock,
      repository,
      destroyer,
    });

    coordinator.requestUserTermination();
    const outcome = await coordinator.whenSettled();

    expect(outcome).toEqual({ ok: false, reason: "user-initiated", quarantined: true });
    expect(coordinator.status).toBe("FAILED");
    expect(destroyer.isQuarantined("mvm-stuck")).toBe(true);
    expect(alerts).toHaveLength(1);

    const persisted = await repository.getSession(record.sessionId);
    expect(persisted?.status).toBe("FAILED");
  });

  it("wires suspend-microvm / resume-microvm around the IDLE_SUSPENDED transition", async () => {
    const h = harness();
    const suspendMicroVm = vi.fn<Parameters<SuspendMicroVm>, void>();
    const resumeMicroVm = vi.fn<Parameters<ResumeMicroVm>, void>();
    const record = await seedActive(h.repository, { microVmId: "mvm-susp" });
    const coordinator = h.makeCoordinator(record, { suspendMicroVm, resumeMicroVm });

    await coordinator.suspend();
    expect(coordinator.status).toBe("IDLE_SUSPENDED");
    expect(suspendMicroVm).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: record.sessionId, microVmId: "mvm-susp" }),
    );

    await coordinator.resume();
    expect(coordinator.status).toBe("ACTIVE");
    expect(resumeMicroVm).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: record.sessionId, microVmId: "mvm-susp" }),
    );
  });

  it("force-releases and marks terminated when teardown stalls past the budget (Req 7.6)", async () => {
    // A destroy that never resolves models a stalled terminate-microvm.
    const stalled: DestroyMicroVm = () => new Promise<void>(() => {});
    const h = harness(stalled);
    const record = await seedActive(h.repository, { microVmId: "mvm-stall" });
    const coordinator = h.makeCoordinator(record);

    coordinator.requestUserTermination();
    expect(coordinator.status).toBe("TERMINATING");

    // Advance past the 10 s force-release budget: the forceReleaseTimer fires.
    h.clock.advance(10_000);
    // Let the force-release capacity write settle.
    await Promise.resolve();
    await Promise.resolve();

    expect(coordinator.status).toBe("TERMINATED");
    const persisted = await h.repository.getSession(record.sessionId);
    expect(persisted?.status).toBe("TERMINATED");
  });

  it("whenSettled returns null before any termination is triggered", async () => {
    const h = harness();
    const record = await seedActive(h.repository);
    const coordinator = h.makeCoordinator(record);

    expect(await coordinator.whenSettled()).toBeNull();
  });
});
