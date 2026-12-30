// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Unit tests for the create-session use case (task 10.2).
 *
 * Exercises the happy path and every failure path's unique errorCode (Req 5.4 /
 * 11.4) against the in-memory repository, a controllable clock, and injectable
 * fakes for run-microvm / create-microvm-auth-token / browser-ready /
 * terminate-microvm — no real AWS.
 */
import { describe, expect, it, vi } from "vitest";
import {
  BROWSER_READY_TIMEOUT_SEC,
  DEFAULT_LAUNCH_REGION,
  ERROR_CODES,
  IDLE_TIMEOUT_SEC,
  PROVISION_TIMEOUT_SEC,
  SESSION_TTL_SEC,
} from "@safebrowse/shared";
import { ControllableClock } from "@safebrowse/shared/testing";

import { AuditEmitter } from "../audit.js";
import type { AuditEntry } from "../audit.js";
import { SessionTokenService } from "../session-token.js";
import { InMemorySessionRepository } from "./repository.js";
import type { InMemorySessionRepositoryOptions } from "./repository.js";
import {
  CreateSessionService,
  createSessionsInParallel,
} from "./create-session.js";
import type {
  CreateMicroVmAuthToken,
  RunMicroVm,
  TerminateMicroVm,
  WaitForBrowserReady,
} from "./create-session.js";

/** Flush pending microtasks/macrotasks so scheduled clock timers can be advanced. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

interface HarnessOverrides {
  readonly repositoryOptions?: InMemorySessionRepositoryOptions;
  readonly verifyCredential?: (credential: string | null | undefined) => string | null;
  readonly runMicroVm?: RunMicroVm;
  readonly createMicroVmAuthToken?: CreateMicroVmAuthToken;
  readonly waitForBrowserReady?: WaitForBrowserReady;
  readonly terminateMicroVm?: TerminateMicroVm;
}

function harness(overrides: HarnessOverrides = {}): {
  service: CreateSessionService;
  clock: ControllableClock;
  repository: InMemorySessionRepository;
  auditEntries: AuditEntry[];
  terminate: ReturnType<typeof vi.fn>;
} {
  const clock = new ControllableClock(1_000_000);
  const repository = new InMemorySessionRepository(overrides.repositoryOptions);
  const tokenService = new SessionTokenService({ secret: "test-secret" });
  const auditEntries: AuditEntry[] = [];
  const audit = new AuditEmitter({
    sink: { write: (entry) => auditEntries.push(entry) },
    now: () => clock.now(),
  });

  const runMicroVm: RunMicroVm =
    overrides.runMicroVm ??
    (async ({ sessionId }) => ({
      microVmId: `mvm-${sessionId}`,
      microVmEndpoint: `https://${sessionId}.example`,
    }));
  const createMicroVmAuthToken: CreateMicroVmAuthToken =
    overrides.createMicroVmAuthToken ??
    (async ({ microVmId }) => ({ authTokenRef: `auth-${microVmId}`, authPort: 3000 }));
  const waitForBrowserReady: WaitForBrowserReady =
    overrides.waitForBrowserReady ?? (async () => undefined);
  const terminate = vi.fn(overrides.terminateMicroVm ?? (async () => undefined));

  const service = new CreateSessionService({
    repository,
    tokenService,
    clock,
    verifyCredential: overrides.verifyCredential ?? ((c) => (c ? `user-${c}` : null)),
    runMicroVm,
    createMicroVmAuthToken,
    waitForBrowserReady,
    terminateMicroVm: terminate,
    audit,
  });

  return { service, clock, repository, auditEntries, terminate };
}

describe("CreateSessionService", () => {
  it("provisions a session and returns a session-bound token without MicroVM credentials", async () => {
    const { service, repository, auditEntries } = harness();

    const res = await service.handle({ credential: "alice" });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.status).toBe(201);
    expect(res.body.sessionId).toMatch(/[0-9a-f-]{36}/);
    expect(res.body.sessionToken.length).toBeGreaterThan(0);
    // The MicroVM endpoint and JWE must never be returned to the client.
    expect(res.body).not.toHaveProperty("directAccess");
    expect(JSON.stringify(res.body)).not.toContain(`auth-mvm-${res.body.sessionId}`);
    expect(JSON.stringify(res.body)).not.toContain(`${res.body.sessionId}.example`);
    expect(res.body.idleTimeoutSec).toBe(IDLE_TIMEOUT_SEC);
    expect(res.body.ttlSec).toBe(SESSION_TTL_SEC);

    // The record is ACTIVE, bound to exactly one MicroVM, and stores only the hash.
    const record = await repository.getSession(res.body.sessionId);
    expect(record?.status).toBe("ACTIVE");
    expect(record?.launchRegion).toBe(DEFAULT_LAUNCH_REGION);
    expect(record?.microVmId).toBe(`mvm-${res.body.sessionId}`);
    expect(record?.sessionTokenHash).toBeTruthy();
    expect(record?.sessionTokenHash).not.toBe(res.body.sessionToken);

    // session-created was audited (Req 10.1); no failure entry.
    expect(auditEntries.map((e) => e.event)).toContain("session-created");
    expect(auditEntries.some((e) => e.event === "session-failure")).toBe(false);
  });

  it("denies an unauthenticated caller with UNAUTHENTICATED/401 and allocates nothing (Req 2.1/2.2)", async () => {
    const { service, repository } = harness();

    const res = await service.handle({ credential: null });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.status).toBe(401);
    expect(res.body.errorCode).toBe(ERROR_CODES.UNAUTHENTICATED);
    // The auth gate short-circuits before any record is created.
    await expect(repository.getSession("any")).resolves.toBeUndefined();
  });

  it("rejects past the per-user cap with CONCURRENT_SESSION_LIMIT/409 (Req 1.8)", async () => {
    const { service } = harness({ repositoryOptions: { perUserSessionCap: 1 } });

    const first = await service.handle({ credential: "alice" });
    expect(first.ok).toBe(true);

    const second = await service.handle({ credential: "alice" });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.status).toBe(409);
    expect(second.body.errorCode).toBe(ERROR_CODES.CONCURRENT_SESSION_LIMIT);
  });

  it("rejects past global capacity with CAPACITY_LIMIT/503 (Req 9.3)", async () => {
    const { service } = harness({ repositoryOptions: { globalCapacity: 1 } });

    expect((await service.handle({ credential: "alice" })).ok).toBe(true);

    const overflow = await service.handle({ credential: "bob" });
    expect(overflow.ok).toBe(false);
    if (overflow.ok) return;
    expect(overflow.status).toBe(503);
    expect(overflow.body.errorCode).toBe(ERROR_CODES.CAPACITY_LIMIT);
  });

  it("maps a run-microvm failure to PROVISION_TIMEOUT/504 and marks the session FAILED (Req 1.6)", async () => {
    const { service, repository, auditEntries } = harness({
      runMicroVm: async () => {
        throw new Error("run-microvm rejected");
      },
    });

    const res = await service.handle({ credential: "alice" });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.status).toBe(504);
    expect(res.body.errorCode).toBe(ERROR_CODES.PROVISION_TIMEOUT);

    const failures = auditEntries.filter((e) => e.event === "session-failure");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ userId: "user-alice", failureReason: ERROR_CODES.PROVISION_TIMEOUT });
    const record = await repository.getSession(
      (failures[0] as { sessionId: string }).sessionId,
    );
    expect(record?.status).toBe("FAILED");
  });

  it("times out MicroVM allocation after PROVISION_TIMEOUT with PROVISION_TIMEOUT/504 (Req 1.6)", async () => {
    const { service, clock } = harness({
      runMicroVm: () => new Promise(() => undefined), // never resolves
    });

    const pending = service.handle({ credential: "alice" });
    await flush();
    clock.advance(PROVISION_TIMEOUT_SEC * 1000);
    const res = await pending;

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.body.errorCode).toBe(ERROR_CODES.PROVISION_TIMEOUT);
  });

  it("terminates the MicroVM and returns BROWSER_LAUNCH_FAILED/502 on browser-ready failure (Req 1.7)", async () => {
    const { service, repository, terminate, auditEntries } = harness({
      waitForBrowserReady: async () => {
        throw new Error("browser never came up");
      },
    });

    const res = await service.handle({ credential: "alice" });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.status).toBe(502);
    expect(res.body.errorCode).toBe(ERROR_CODES.BROWSER_LAUNCH_FAILED);

    // The allocated MicroVM was torn down (Req 1.7) and the session marked FAILED.
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(terminate.mock.calls[0][0]).toMatchObject({ reason: "browser-launch-failed" });
    const failures = auditEntries.filter((e) => e.event === "session-failure");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ userId: "user-alice", failureReason: ERROR_CODES.BROWSER_LAUNCH_FAILED });
    const record = await repository.getSession(
      (failures[0] as { sessionId: string }).sessionId,
    );
    expect(record?.status).toBe("FAILED");
  });

  it("times out browser-ready after BROWSER_READY_TIMEOUT with BROWSER_LAUNCH_FAILED/502 (Req 1.7)", async () => {
    const { service, clock, terminate } = harness({
      waitForBrowserReady: () => new Promise(() => undefined), // never ready
    });

    const pending = service.handle({ credential: "alice" });
    await flush();
    clock.advance(BROWSER_READY_TIMEOUT_SEC * 1000);
    const res = await pending;

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.body.errorCode).toBe(ERROR_CODES.BROWSER_LAUNCH_FAILED);
    expect(terminate).toHaveBeenCalledTimes(1);
  });

  it("rejects an unsupported region with INVALID_REGION/400", async () => {
    const { service } = harness();

    const res = await service.handle({ credential: "alice", region: "ap-south-1" });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.status).toBe(400);
    expect(res.body.errorCode).toBe(ERROR_CODES.INVALID_REGION);
  });

  it("persists the selected launchRegion on the session record", async () => {
    const { service, repository } = harness();

    const res = await service.handle({ credential: "alice", region: "eu-west-1" });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const record = await repository.getSession(res.body.sessionId);
    expect(record?.launchRegion).toBe("eu-west-1");
  });

  it("provisions independently in parallel so one failure never blocks others (Req 9.4/9.5)", async () => {
    let call = 0;
    const { service } = harness({
      // Every other allocation fails; successes must still complete.
      runMicroVm: async ({ sessionId }) => {
        call += 1;
        if (call % 2 === 0) {
          throw new Error("intermittent run-microvm failure");
        }
        return {
          microVmId: `mvm-${sessionId}`,
          microVmEndpoint: `https://${sessionId}.example`,
        };
      },
    });

    const results = await createSessionsInParallel(service, [
      { credential: "u1" },
      { credential: "u2" },
      { credential: "u3" },
      { credential: "u4" },
    ]);

    expect(results).toHaveLength(4);
    const okCount = results.filter((r) => r.ok).length;
    const failCount = results.filter((r) => !r.ok).length;
    expect(okCount).toBe(2);
    expect(failCount).toBe(2);
    // Failures carry the correct unique code.
    for (const r of results) {
      if (!r.ok) {
        expect(r.body.errorCode).toBe(ERROR_CODES.PROVISION_TIMEOUT);
      }
    }
  });
});

describe("CreateSessionService slot is released only after the VM is terminated", () => {
  function expectTerminatedBeforeRelease(
    terminate: ReturnType<typeof vi.fn>,
    failSession: ReturnType<typeof vi.spyOn>,
  ): void {
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(terminate.mock.calls[0][0]).toMatchObject({ reason: "provision-failed" });
    expect(failSession).toHaveBeenCalledTimes(1);
    expect(terminate.mock.invocationCallOrder[0]!).toBeLessThan(failSession.mock.invocationCallOrder[0]!);
  }

  it("terminates the VM before failSession when bindMicroVm throws", async () => {
    const { service, repository, terminate } = harness();
    vi.spyOn(repository, "bindMicroVm").mockRejectedValueOnce(new Error("bind failed"));
    const failSession = vi.spyOn(repository, "failSession");

    const res = await service.handle({ credential: "alice" });

    expect(res.ok).toBe(false);
    expectTerminatedBeforeRelease(terminate, failSession);
  });

  it("terminates the VM before failSession when createMicroVmAuthToken throws", async () => {
    const { service, repository, terminate } = harness({
      createMicroVmAuthToken: async () => {
        throw new Error("auth token failed");
      },
    });
    const failSession = vi.spyOn(repository, "failSession");

    const res = await service.handle({ credential: "alice" });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.body.errorCode).toBe(ERROR_CODES.PROVISION_TIMEOUT);
    expect(terminate.mock.calls[0][0]).toMatchObject({ microVmId: expect.stringMatching(/^mvm-/) });
    expectTerminatedBeforeRelease(terminate, failSession);
  });

  it("terminates the VM before failSession when activateSession throws", async () => {
    const { service, repository, terminate } = harness();
    vi.spyOn(repository, "activateSession").mockRejectedValueOnce(new Error("INVALID_STATUS"));
    const failSession = vi.spyOn(repository, "failSession");

    const res = await service.handle({ credential: "alice" });

    expect(res.ok).toBe(false);
    expectTerminatedBeforeRelease(terminate, failSession);
  });

  it("keeps the slot until a run-microvm call that resolves after the deadline is terminated", async () => {
    let resolveRun!: (v: { microVmId: string; microVmEndpoint: string }) => void;
    const { service, repository, clock, terminate } = harness({
      runMicroVm: () =>
        new Promise((resolve) => {
          resolveRun = resolve;
        }),
    });
    const failSession = vi.spyOn(repository, "failSession");

    const pending = service.handle({ credential: "alice" });
    await flush();
    clock.advance(PROVISION_TIMEOUT_SEC * 1000);
    const res = await pending;

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.body.errorCode).toBe(ERROR_CODES.PROVISION_TIMEOUT);
    // The VM has not arrived yet: nothing terminated, slot still held.
    expect(terminate).not.toHaveBeenCalled();
    expect(failSession).not.toHaveBeenCalled();

    resolveRun({ microVmId: "mvm-late", microVmEndpoint: "https://late.example" });
    await flush();

    expect(terminate.mock.calls[0][0]).toMatchObject({ microVmId: "mvm-late" });
    expectTerminatedBeforeRelease(terminate, failSession);
  });

  it("terminates a VM that launched before the deadline when auth-token creation hangs", async () => {
    const { service, repository, clock, terminate } = harness({
      createMicroVmAuthToken: () => new Promise(() => undefined),
    });
    const failSession = vi.spyOn(repository, "failSession");

    const pending = service.handle({ credential: "alice" });
    await flush();
    clock.advance(PROVISION_TIMEOUT_SEC * 1000);
    const res = await pending;

    expect(res.ok).toBe(false);
    expectTerminatedBeforeRelease(terminate, failSession);
  });
});

describe("CreateSessionService keeps the slot when terminate-microvm fails", () => {
  const failingTerminate: TerminateMicroVm = async () => {
    throw new Error("TerminateMicrovm throttled");
  };

  function silenceErrors(): ReturnType<typeof vi.spyOn> {
    return vi.spyOn(console, "error").mockImplementation(() => undefined);
  }

  it.each([
    [
      "createMicroVmAuthToken throws",
      {
        createMicroVmAuthToken: async () => {
          throw new Error("auth token failed");
        },
      },
      ERROR_CODES.PROVISION_TIMEOUT,
    ],
    [
      "browser-ready fails",
      {
        waitForBrowserReady: async () => {
          throw new Error("chromium crashed");
        },
      },
      ERROR_CODES.BROWSER_LAUNCH_FAILED,
    ],
  ] as const)("does not call failSession and logs when %s", async (_name, extra, code) => {
    const errorLog = silenceErrors();
    const { service, repository, terminate } = harness({
      ...extra,
      terminateMicroVm: failingTerminate,
    });
    const failSession = vi.spyOn(repository, "failSession");

    const res = await service.handle({ credential: "alice" });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.body.errorCode).toBe(code);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(failSession).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining("terminate-microvm failed"),
      expect.objectContaining({ microVmId: expect.stringMatching(/^mvm-/) }),
    );
    errorLog.mockRestore();
  });

  it("does not call failSession when bindMicroVm and terminate both fail", async () => {
    const errorLog = silenceErrors();
    const { service, repository } = harness({ terminateMicroVm: failingTerminate });
    vi.spyOn(repository, "bindMicroVm").mockRejectedValueOnce(new Error("bind failed"));
    const failSession = vi.spyOn(repository, "failSession");

    const res = await service.handle({ credential: "alice" });

    expect(res.ok).toBe(false);
    expect(failSession).not.toHaveBeenCalled();
    errorLog.mockRestore();
  });

  it("does not call failSession when activateSession and terminate both fail", async () => {
    const errorLog = silenceErrors();
    const { service, repository } = harness({ terminateMicroVm: failingTerminate });
    vi.spyOn(repository, "activateSession").mockRejectedValueOnce(new Error("INVALID_STATUS"));
    const failSession = vi.spyOn(repository, "failSession");

    const res = await service.handle({ credential: "alice" });

    expect(res.ok).toBe(false);
    expect(failSession).not.toHaveBeenCalled();
    errorLog.mockRestore();
  });

  it("does not release the slot for a late VM that cannot be terminated", async () => {
    const errorLog = silenceErrors();
    let resolveRun!: (v: { microVmId: string; microVmEndpoint: string }) => void;
    const { service, repository, clock, terminate } = harness({
      runMicroVm: () =>
        new Promise((resolve) => {
          resolveRun = resolve;
        }),
      terminateMicroVm: failingTerminate,
    });
    const failSession = vi.spyOn(repository, "failSession");

    const pending = service.handle({ credential: "alice" });
    await flush();
    clock.advance(PROVISION_TIMEOUT_SEC * 1000);
    await pending;
    resolveRun({ microVmId: "mvm-late", microVmEndpoint: "https://late.example" });
    await flush();

    expect(terminate).toHaveBeenCalledTimes(1);
    expect(failSession).not.toHaveBeenCalled();
    errorLog.mockRestore();
  });
});
