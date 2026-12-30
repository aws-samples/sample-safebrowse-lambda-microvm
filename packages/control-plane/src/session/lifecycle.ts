// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Session lifecycle enforcement + MicroVM teardown coordinator (task 10.4).
 *
 * This is the Control_Plane / Session_Manager subcomponent that ties the pure
 * {@link SessionStateMachine} (task 2.7) to persistence + real teardown side
 * effects. The state machine owns *when* a Session terminates (its idle 300 s,
 * TTL 3600 s, and force-release 10 s timers, all driven by the injected
 * {@link Clock}); this coordinator owns *what happens* on each transition,
 * wiring the machine's hooks to the repository, the {@link MicroVmDestroyer},
 * the {@link AuditEmitter}, and the optional suspend/resume seams. It implements
 * the "Teardown (idle / TTL / user-end / crash)" flow from design.md:
 *
 *   On entering TERMINATING (idle-timeout / TTL-expiry / user-initiated /
 *   browser-crash / unexpected MicroVM death):
 *     1. **Invalidate URL + token (Req 7.4 / 8.4).** Persist the atomic
 *        `TERMINATING` transition via {@link SessionRepository.terminateSession},
 *        which tombstones the stored `sessionTokenHash` so every subsequent
 *        Gateway connect fails the token↔session binding check.
 *     2. **Emit the termination audit entry (Req 10.3)** via the AuditEmitter
 *        (`session-terminated` with the termination-reason enum + UTC timestamp).
 *     3. **Call `terminate-microvm` (Req 6.3 / 8.2)** through the MicroVmDestroyer
 *        so the MicroVM *and its ephemeral storage* are destroyed with bounded
 *        retry; on exhaustion the destroyer quarantines the MicroVM and raises a
 *        `teardown-failure` alert (Req 6.7 / 8.6).
 *     4. **Release capacity back to the pool (Req 9.2 / 8.2)** on success via
 *        {@link SessionRepository.completeTermination} (→ `TERMINATED`, decrement
 *        the per-user counter), and drive the machine to `TERMINATED`. On
 *        destruction failure, mark the Session `FAILED` (the quarantined MicroVM
 *        is deliberately *not* returned to the pool, Req 6.7).
 *
 *   If teardown has not completed within the force-release budget (10 s, Req 7.6)
 *   the machine's `forceReleaseTimer` fires: the coordinator force-releases the
 *   Session (release capacity + mark terminated) and the machine transitions
 *   `TERMINATED` regardless of the in-flight teardown.
 *
 * The MicroVM operations are injectable async seams (`terminate-microvm` lives
 * behind the {@link MicroVmDestroyer}; `suspend-microvm` / `resume-microvm` are
 * optional {@link SuspendMicroVm} / {@link ResumeMicroVm} seams) so this module
 * is exercisable with in-memory fakes and a {@link ControllableClock} — no real
 * AWS. Because the state-machine hooks are synchronous but teardown is async,
 * entering TERMINATING kicks off the teardown and stores its promise; callers
 * (and tests) await {@link SessionLifecycleCoordinator.whenSettled} to observe
 * the terminal outcome.
 */
import type { Clock } from "@safebrowse/shared/testing";

import type { AuditEmitter } from "../audit.js";
import type { DestructionTarget, MicroVmDestroyer } from "../destruction.js";
import type { SessionRecord, TerminationReason } from "./record.js";
import type { SessionRepository } from "./repository.js";
import { SessionStateMachine } from "./state-machine.js";

// --- Optional suspend / resume seams (no real AWS) -------------------------

/** Context handed to the optional {@link SuspendMicroVm} seam. */
export interface SuspendMicroVmContext {
  readonly sessionId: string;
  readonly microVmId: string;
  readonly microVmEndpoint: string;
}

/**
 * Injectable `suspend-microvm` seam: preserve a MicroVM's memory + disk at low
 * idle cost (design → "Cold start, suspend, and resume considerations"). Purely
 * an optimization — correctness/teardown semantics are defined against
 * terminate — so it is optional; when omitted, {@link SessionLifecycleCoordinator.suspend}
 * transitions the machine to `IDLE_SUSPENDED` without an external call.
 */
export type SuspendMicroVm = (context: SuspendMicroVmContext) => void | Promise<void>;

/** Context handed to the optional {@link ResumeMicroVm} seam. */
export interface ResumeMicroVmContext {
  readonly sessionId: string;
  readonly microVmId: string;
  readonly microVmEndpoint: string;
}

/**
 * Injectable `resume-microvm` seam: restore a suspended MicroVM on reconnect
 * (design → "Resume"). Optional; when omitted, {@link SessionLifecycleCoordinator.resume}
 * transitions the machine back to `ACTIVE` without an external call.
 */
export type ResumeMicroVm = (context: ResumeMicroVmContext) => void | Promise<void>;

// --- Coordinator configuration + outcome -----------------------------------

/** Dependencies for a {@link SessionLifecycleCoordinator}. */
export interface SessionLifecycleCoordinatorConfig {
  /**
   * The initial Session record snapshot the coordinator drives — typically an
   * `ACTIVE` record just handed off from create-session, though a `PROVISIONING`
   * record is also accepted (the state machine starts the appropriate timers).
   */
  readonly record: SessionRecord;
  /** Injected clock driving the idle / TTL / force-release timers. */
  readonly clock: Clock;
  /** Session record store (persists TERMINATING invalidation + terminal capacity release). */
  readonly repository: SessionRepository;
  /** Owns `terminate-microvm` (VM + ephemeral storage) with bounded retry + quarantine. */
  readonly destroyer: MicroVmDestroyer;
  /** Optional audit emitter for the `session-terminated` entry (Req 10.3). */
  readonly audit?: AuditEmitter;
  /** Optional `suspend-microvm` seam. */
  readonly suspendMicroVm?: SuspendMicroVm;
  /** Optional `resume-microvm` seam. */
  readonly resumeMicroVm?: ResumeMicroVm;
}

/** The terminal outcome of a Session's teardown. */
export interface TeardownOutcome {
  /** `true` when the MicroVM was destroyed and the Session reached `TERMINATED`. */
  readonly ok: boolean;
  /** The termination reason that drove teardown (Req 10.3). */
  readonly reason: TerminationReason;
  /** `true` when destruction failed after retries and the MicroVM was quarantined (Req 6.7 / 8.6). */
  readonly quarantined: boolean;
}

/**
 * Drives one Session through termination, tying the state machine to persistence
 * and real MicroVM teardown. Construct once per Session (typically right after
 * it becomes `ACTIVE`); the idle/TTL/force-release timers then fire
 * deterministically as the injected clock advances, and every termination
 * trigger routes through the same teardown sequence.
 */
export class SessionLifecycleCoordinator {
  private readonly machine: SessionStateMachine;
  private readonly repository: SessionRepository;
  private readonly destroyer: MicroVmDestroyer;
  private readonly audit: AuditEmitter | undefined;
  private readonly suspendMicroVm: SuspendMicroVm | undefined;
  private readonly resumeMicroVm: ResumeMicroVm | undefined;

  /** The in-flight (or settled) teardown promise; set once TERMINATING is entered. */
  private teardown: Promise<TeardownOutcome> | null = null;
  /** Guards the terminal write + capacity release so it happens exactly once. */
  private settled = false;

  constructor(config: SessionLifecycleCoordinatorConfig) {
    this.repository = config.repository;
    this.destroyer = config.destroyer;
    this.audit = config.audit;
    this.suspendMicroVm = config.suspendMicroVm;
    this.resumeMicroVm = config.resumeMicroVm;

    this.machine = new SessionStateMachine({
      record: config.record,
      clock: config.clock,
      hooks: {
        onTerminating: (record, reason) => this.onTerminating(record, reason),
        onForceRelease: (record) => this.onForceRelease(record),
        onTerminateMicroVm: (record) => this.onTerminateMicroVm(record),
      },
    });
  }

  /** The current lifecycle status. */
  get status(): SessionRecord["status"] {
    return this.machine.status;
  }

  /** The current in-memory record snapshot. */
  get record(): SessionRecord {
    return this.machine.record;
  }

  /** The recorded termination reason, or null if not (yet) terminating (Req 10.3). */
  get terminationReason(): TerminationReason | null {
    return this.machine.terminationReason;
  }

  // --- Steady-state drivers ------------------------------------------------

  /**
   * Record an Input_Event: resets the 300 s idle timer (Req 7.1). Returns `false`
   * (no-op) unless the Session is `ACTIVE` / `IDLE_SUSPENDED`.
   */
  recordInput(): boolean {
    return this.machine.recordInput();
  }

  /**
   * Optionally suspend the MicroVM on short idle (design → suspend/resume):
   * invoke the `suspend-microvm` seam (when configured and a MicroVM is bound),
   * then transition `ACTIVE` → `IDLE_SUSPENDED`. The 300 s idle and 3600 s TTL
   * timers keep running while suspended, so a suspended Session still terminates
   * on timeout (Req 7.1 / 7.2).
   */
  async suspend(): Promise<SessionRecord> {
    const current = this.machine.record;
    if (this.suspendMicroVm !== undefined && current.microVmId !== null) {
      await this.suspendMicroVm({
        sessionId: current.sessionId,
        microVmId: current.microVmId,
        microVmEndpoint: current.microVmEndpoint ?? "",
      });
    }
    return this.machine.suspend();
  }

  /**
   * Resume a suspended MicroVM on reconnect (design → "Resume"): invoke the
   * `resume-microvm` seam (when configured and a MicroVM is bound), then
   * transition `IDLE_SUSPENDED` → `ACTIVE` and restart the idle timer.
   */
  async resume(): Promise<SessionRecord> {
    const current = this.machine.record;
    if (this.resumeMicroVm !== undefined && current.microVmId !== null) {
      await this.resumeMicroVm({
        sessionId: current.sessionId,
        microVmId: current.microVmId,
        microVmEndpoint: current.microVmEndpoint ?? "",
      });
    }
    return this.machine.resume();
  }

  // --- Termination triggers ------------------------------------------------

  /**
   * Explicit user end-session (Req 7.3): drive `ACTIVE` → `TERMINATING` with
   * reason `user-initiated`, kicking off teardown. Await {@link whenSettled} for
   * the terminal outcome.
   */
  requestUserTermination(): SessionRecord {
    return this.machine.requestUserTermination();
  }

  /**
   * Isolated_Browser crash (Req 11.1 / 11.5): drive `ACTIVE` → `TERMINATING` with
   * reason `unexpected-termination`, kicking off teardown.
   */
  reportBrowserCrash(): SessionRecord {
    return this.machine.reportBrowserCrash();
  }

  /**
   * Unexpected MicroVM death (Req 8.4): drive `ACTIVE` → `TERMINATING` with reason
   * `unexpected-termination`. Teardown then invalidates the URL + token (Req 8.4)
   * and destroys/releases the (already-dead) MicroVM's resources.
   */
  reportUnexpectedDeath(): SessionRecord {
    return this.machine.reportUnexpectedDeath();
  }

  /**
   * Await the Session's teardown to settle, resolving with its
   * {@link TeardownOutcome}, or `null` if no termination has been triggered.
   * Safe to call repeatedly.
   */
  async whenSettled(): Promise<TeardownOutcome | null> {
    return this.teardown === null ? null : this.teardown;
  }

  // --- State-machine hooks (wired at construction) -------------------------

  /**
   * Fired when the machine enters TERMINATING. Kicks off the async teardown and
   * stores its promise. Any teardown error is contained inside
   * {@link runTeardown}, so this hook never throws back into the state machine.
   */
  private onTerminating(record: SessionRecord, reason: TerminationReason): void {
    if (this.teardown !== null) {
      return; // A termination is already in progress (idempotent).
    }
    this.teardown = this.runTeardown(record, reason);
  }

  /**
   * Fired when the forceReleaseTimer elapses before teardown completed (Req 7.6):
   * force-release capacity and mark terminated. The machine then transitions
   * `TERMINATED` via the `force-release` event regardless of the in-flight
   * teardown.
   */
  private onForceRelease(record: SessionRecord): void {
    void this.settleTerminated(record.sessionId);
  }

  /**
   * Fired on the browser-ready timeout (Req 1.7): best-effort `terminate-microvm`
   * of the MicroVM whose browser never became ready. Bounded retry / quarantine
   * is the destroyer's job; the machine independently marks the Session FAILED.
   */
  private onTerminateMicroVm(record: SessionRecord): void {
    if (record.microVmId !== null) {
      void this.destroyer.destroy(this.targetFor(record));
    }
  }

  // --- Teardown sequence ---------------------------------------------------

  /**
   * The full teardown sequence for a terminating Session (design → "Teardown"):
   * invalidate the token, emit the termination audit entry, destroy the
   * MicroVM + ephemeral storage, then release capacity (success) or mark FAILED
   * (destruction exhausted → quarantined). Never throws; persistence hiccups are
   * swallowed so they cannot mask the authoritative destroy/quarantine outcome.
   */
  private async runTeardown(
    record: SessionRecord,
    reason: TerminationReason,
  ): Promise<TeardownOutcome> {
    // 1. Invalidate the Session_Token atomically with TERMINATING
    //    (Req 7.4 / 8.4): tombstone the stored token hash so every subsequent
    //    connect fails the binding check.
    await this.safe(() => this.repository.terminateSession(record.sessionId, { reason }));

    // 2. Emit the termination audit entry (Req 10.3).
    this.audit?.emitSessionTerminated({
      sessionId: record.sessionId,
      terminationReason: reason,
    });

    // 3. terminate-microvm: destroy the MicroVM + ephemeral storage with bounded
    //    retry (Req 6.3 / 8.2). A Session that never bound a MicroVM has nothing
    //    to destroy and is treated as a successful teardown.
    let destroyed = true;
    let quarantined = false;
    if (record.microVmId !== null) {
      const result = await this.destroyer.destroy(this.targetFor(record));
      destroyed = result.ok;
      quarantined = !result.ok;
    }

    if (destroyed) {
      // 4. Release capacity back to the pool + mark TERMINATED (Req 9.2 / 8.2).
      await this.settleTerminated(record.sessionId);
      return { ok: true, reason, quarantined: false };
    }

    // Destruction failed after retries → the MicroVM is quarantined (Req 6.7 /
    // 8.6) and deliberately not returned to the pool; mark the Session FAILED.
    await this.settleFailed(record.sessionId);
    return { ok: false, reason, quarantined };
  }

  /**
   * Commit the successful terminal outcome exactly once: persist `TERMINATED` +
   * capacity release (Req 9.2), then drive the machine to `TERMINATED` if it is
   * still `TERMINATING` (it may already be `TERMINATED` via force-release).
   */
  private async settleTerminated(sessionId: string): Promise<void> {
    if (this.settled) {
      return;
    }
    this.settled = true;
    await this.safe(() => this.repository.completeTermination(sessionId));
    if (this.machine.status === "TERMINATING") {
      this.machine.completeTermination();
    }
  }

  /**
   * Commit the destruction-failure terminal outcome exactly once: persist
   * `FAILED`, then drive the machine to `FAILED` (quarantine) if it is still
   * `TERMINATING`.
   */
  private async settleFailed(sessionId: string): Promise<void> {
    if (this.settled) {
      return;
    }
    this.settled = true;
    await this.safe(() => this.repository.failSession(sessionId));
    if (this.machine.status === "TERMINATING") {
      this.machine.failDestruction();
    }
  }

  /** Build the destruction target (VM + ephemeral storage) for a record. */
  private targetFor(record: SessionRecord): DestructionTarget {
    return {
      microVmId: record.microVmId as string,
      ephemeralStorageId: record.ephemeralStorageId ?? (record.microVmId as string),
      sessionId: record.sessionId,
    };
  }

  /** Run a persistence write, swallowing failures so teardown always proceeds. */
  private async safe(operation: () => Promise<unknown>): Promise<void> {
    try {
      await operation();
    } catch {
      // Swallow: the destroy/quarantine outcome and the returned TeardownOutcome
      // are the authoritative signals; a persistence hiccup must not throw out of
      // teardown or mask them.
    }
  }
}
