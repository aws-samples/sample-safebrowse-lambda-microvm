// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Session lifecycle state machine and lifecycle timers (pure logic).
 *
 * Implements the transition table and the five lifecycle timers defined in
 * design.md → "Session Lifecycle State Machine":
 *
 *   Legal transitions:
 *     PROVISIONING  → ACTIVE            (browser reports ready)
 *     PROVISIONING  → FAILED            (no MicroVM in 10 s, Req 1.6; or
 *                                        browser not ready in 15 s, Req 1.7)
 *     ACTIVE        → IDLE_SUSPENDED    (optional suspend on short idle)
 *     IDLE_SUSPENDED→ ACTIVE            (resume on reconnect)
 *     ACTIVE        → TERMINATING       (idle 300 s / TTL 3600 s / user-end /
 *                                        browser crash / unexpected death)
 *     IDLE_SUSPENDED→ TERMINATING       (idle 300 s / TTL 3600 s)
 *     TERMINATING   → TERMINATED        (destroyed, or force-released, Req 7.6)
 *     TERMINATING   → FAILED            (destruction failed after retries,
 *                                        quarantine, Req 6.7 / 8.6)
 *
 *   Timers (all driven by an injected {@link Clock} so tests are deterministic):
 *     provisionTimer     10 s   PROVISIONING with no MicroVM → FAILED (Req 1.6)
 *     browserReadyTimer  15 s   MicroVM allocated but browser not ready → FAILED
 *                               and terminate the MicroVM (Req 1.7)
 *     idleTimer         300 s   reset on each Input_Event; on fire → TERMINATING
 *                               with reason `idle-timeout` (Req 7.1)
 *     ttlTimer         3600 s   from `createdAt`; on fire → TERMINATING with
 *                               reason `session-TTL-expiry` (Req 7.2)
 *     forceReleaseTimer  10 s   from a termination trigger; if teardown has not
 *                               completed → force-release → TERMINATED (Req 7.6)
 *
 * The machine holds an immutable {@link SessionRecord} snapshot and produces a
 * new snapshot on every transition (mirroring DynamoDB conditional-write
 * semantics — the allocator owns the MicroVM binding fields). Illegal
 * transitions throw {@link IllegalTransitionError} and mutate nothing.
 */
import {
  BROWSER_READY_TIMEOUT_SEC,
  FORCE_RELEASE_TIMEOUT_SEC,
  IDLE_TIMEOUT_SEC,
  PROVISION_TIMEOUT_SEC,
} from "@safebrowse/shared";
import type { Clock, TimerHandle } from "@safebrowse/shared/testing";

import type { SessionRecord, SessionStatus, TerminationReason } from "./record.js";

/**
 * The lifecycle events that drive transitions. Each maps to exactly one legal
 * `(from → to)` edge in the transition table (see {@link TRANSITION_TABLE}).
 */
export type SessionEvent =
  | "browser-ready"
  | "provision-timeout"
  | "browser-ready-timeout"
  | "suspend"
  | "resume"
  | "idle-timeout"
  | "ttl-expiry"
  | "user-initiated"
  | "browser-crash"
  | "unexpected-death"
  | "destroyed"
  | "force-release"
  | "destruction-failed";

/** Why a Session provisioning attempt failed (audit `failureReason`, Req 10.4). */
export type ProvisioningFailureCause = "provision-timeout" | "browser-ready-timeout";

/** A single legal edge in the transition table. */
interface TransitionSpec {
  readonly to: SessionStatus;
  /** Termination reason recorded when this edge enters TERMINATING (Req 10.3). */
  readonly terminationReason?: TerminationReason;
}

/**
 * The complete legal transition table, keyed by source status then event.
 * Any `(status, event)` pair absent here is an illegal transition.
 */
const TRANSITION_TABLE: Readonly<
  Record<SessionStatus, Partial<Record<SessionEvent, TransitionSpec>>>
> = {
  PROVISIONING: {
    "browser-ready": { to: "ACTIVE" },
    "provision-timeout": { to: "FAILED" },
    "browser-ready-timeout": { to: "FAILED" },
  },
  ACTIVE: {
    suspend: { to: "IDLE_SUSPENDED" },
    "idle-timeout": { to: "TERMINATING", terminationReason: "idle-timeout" },
    "ttl-expiry": { to: "TERMINATING", terminationReason: "session-TTL-expiry" },
    "user-initiated": { to: "TERMINATING", terminationReason: "user-initiated" },
    "browser-crash": { to: "TERMINATING", terminationReason: "unexpected-termination" },
    "unexpected-death": {
      to: "TERMINATING",
      terminationReason: "unexpected-termination",
    },
  },
  IDLE_SUSPENDED: {
    resume: { to: "ACTIVE" },
    "idle-timeout": { to: "TERMINATING", terminationReason: "idle-timeout" },
    "ttl-expiry": { to: "TERMINATING", terminationReason: "session-TTL-expiry" },
  },
  TERMINATING: {
    destroyed: { to: "TERMINATED" },
    "force-release": { to: "TERMINATED" },
    "destruction-failed": { to: "FAILED" },
  },
  TERMINATED: {},
  FAILED: {},
};

/** Look up the legal target of `(from, event)`, or `undefined` if illegal. */
export function resolveTransition(
  from: SessionStatus,
  event: SessionEvent,
): TransitionSpec | undefined {
  return TRANSITION_TABLE[from][event];
}

/** True when `(from, event)` is a legal transition. */
export function isLegalTransition(from: SessionStatus, event: SessionEvent): boolean {
  return resolveTransition(from, event) !== undefined;
}

/** Raised when an event is applied to a status that has no legal edge for it. */
export class IllegalTransitionError extends Error {
  readonly from: SessionStatus;
  readonly event: SessionEvent;

  constructor(from: SessionStatus, event: SessionEvent) {
    super(`Illegal transition: cannot apply "${event}" while in status "${from}"`);
    this.name = "IllegalTransitionError";
    this.from = from;
    this.event = event;
    Object.setPrototypeOf(this, IllegalTransitionError.prototype);
  }
}

/** Context passed to {@link SessionStateMachineHooks.onTransition}. */
export interface TransitionContext {
  readonly from: SessionStatus;
  readonly to: SessionStatus;
  readonly event: SessionEvent;
  /** The new record snapshot after the transition committed. */
  readonly record: SessionRecord;
}

/**
 * Optional side-effect hooks. All are pure-logic seams that the Control_Plane
 * wiring (task 10.4) attaches real actions to (invalidate token, call
 * `terminate-microvm`, raise alerts); the state machine itself performs no I/O.
 */
export interface SessionStateMachineHooks {
  /** Fired after every committed transition. */
  onTransition?(context: TransitionContext): void;
  /**
   * Fired when the machine enters TERMINATING, with the trigger's reason. This
   * is where token/URL invalidation and `terminate-microvm` are wired (Req 7.4).
   */
  onTerminating?(record: SessionRecord, reason: TerminationReason): void;
  /**
   * Fired when the browser-ready timeout elapses: the allocated MicroVM must be
   * terminated before the Session is marked FAILED (Req 1.7).
   */
  onTerminateMicroVm?(record: SessionRecord): void;
  /**
   * Fired when the forceReleaseTimer elapses before teardown completed: the
   * MicroVM is force-released and the Session marked TERMINATED (Req 7.6).
   */
  onForceRelease?(record: SessionRecord): void;
}

/** Options for constructing a {@link SessionStateMachine}. */
export interface SessionStateMachineOptions {
  /** The initial Session record snapshot (typically freshly `PROVISIONING`). */
  readonly record: SessionRecord;
  /** Injected clock driving all lifecycle timers. */
  readonly clock: Clock;
  /** Optional side-effect hooks. */
  readonly hooks?: SessionStateMachineHooks;
}

/**
 * Drives one Session through its lifecycle. Construct with a `PROVISIONING`
 * record at creation time; the appropriate timers start automatically based on
 * the record's status, and fire deterministically as the injected clock advances.
 */
export class SessionStateMachine {
  private currentRecord: SessionRecord;
  private readonly clock: Clock;
  private readonly hooks: SessionStateMachineHooks;

  private provisionTimer: TimerHandle | null = null;
  private browserReadyTimer: TimerHandle | null = null;
  private idleTimer: TimerHandle | null = null;
  private ttlTimer: TimerHandle | null = null;
  private forceReleaseTimer: TimerHandle | null = null;

  /** Set when a provisioning attempt fails; drives the audit `failureReason` (Req 10.4). */
  private failureCauseValue: ProvisioningFailureCause | null = null;

  constructor(options: SessionStateMachineOptions) {
    this.currentRecord = options.record;
    this.clock = options.clock;
    this.hooks = options.hooks ?? {};
    this.startTimersForStatus();
  }

  /** The current lifecycle status. */
  get status(): SessionStatus {
    return this.currentRecord.status;
  }

  /** The current immutable record snapshot. */
  get record(): SessionRecord {
    return this.currentRecord;
  }

  /** The recorded termination reason, or null if not (yet) terminating (Req 10.3). */
  get terminationReason(): TerminationReason | null {
    return this.currentRecord.terminationReason;
  }

  /** The provisioning failure cause, or null if provisioning did not fail (Req 10.4). */
  get failureCause(): ProvisioningFailureCause | null {
    return this.failureCauseValue;
  }

  // --- Provisioning events -------------------------------------------------

  /**
   * Signal that a MicroVM has been allocated for a still-`PROVISIONING` Session.
   * Cancels the provisionTimer (Req 1.6 satisfied) and starts the 15 s
   * browserReadyTimer (Req 1.7). No status change; the allocator owns the
   * record's MicroVM binding fields. No-op if not `PROVISIONING`.
   */
  markMicroVmAllocated(): void {
    if (this.status !== "PROVISIONING") {
      return;
    }
    this.cancelProvisionTimer();
    this.startBrowserReadyTimer();
  }

  /** Signal the Isolated_Browser is accepting connections → ACTIVE (Req 1.4). */
  markBrowserReady(): SessionRecord {
    return this.fireEvent("browser-ready");
  }

  // --- Steady-state events -------------------------------------------------

  /**
   * Record an Input_Event: updates `lastInputAt` and resets the idleTimer
   * (Req 7.1). Legal only while ACTIVE or IDLE_SUSPENDED; returns `false`
   * (record unchanged) in any other status.
   */
  recordInput(): boolean {
    if (this.status !== "ACTIVE" && this.status !== "IDLE_SUSPENDED") {
      return false;
    }
    this.currentRecord = {
      ...this.currentRecord,
      lastInputAt: this.nowIso(),
    };
    this.startIdleTimer();
    return true;
  }

  /** Optional suspend on short idle: ACTIVE → IDLE_SUSPENDED. */
  suspend(): SessionRecord {
    return this.fireEvent("suspend");
  }

  /** Resume on reconnect: IDLE_SUSPENDED → ACTIVE. */
  resume(): SessionRecord {
    return this.fireEvent("resume");
  }

  // --- Termination triggers ------------------------------------------------

  /** Explicit user end-session (Req 7.3): ACTIVE → TERMINATING (`user-initiated`). */
  requestUserTermination(): SessionRecord {
    return this.fireEvent("user-initiated");
  }

  /** Browser crash (Req 11.1/11.5): ACTIVE → TERMINATING (`unexpected-termination`). */
  reportBrowserCrash(): SessionRecord {
    return this.fireEvent("browser-crash");
  }

  /** Unexpected MicroVM death (Req 8.4): ACTIVE → TERMINATING (`unexpected-termination`). */
  reportUnexpectedDeath(): SessionRecord {
    return this.fireEvent("unexpected-death");
  }

  /** Teardown completed: TERMINATING → TERMINATED. */
  completeTermination(): SessionRecord {
    return this.fireEvent("destroyed");
  }

  /** Destruction failed after retries (Req 6.7/8.6): TERMINATING → FAILED (quarantine). */
  failDestruction(): SessionRecord {
    return this.fireEvent("destruction-failed");
  }

  // --- Core transition engine ----------------------------------------------

  /**
   * Apply `event` to the current status. Commits a new record snapshot and runs
   * the relevant hooks, or throws {@link IllegalTransitionError} (mutating
   * nothing) if the transition is not legal.
   */
  private fireEvent(event: SessionEvent): SessionRecord {
    const from = this.status;
    const spec = resolveTransition(from, event);
    if (spec === undefined) {
      throw new IllegalTransitionError(from, event);
    }
    return this.applyTransition(from, event, spec);
  }

  /**
   * Fire an event from a timer callback. Timers can race with an intervening
   * transition (e.g. the TTL timer coming due after the Session already began
   * terminating); rather than throw, an illegal timer event is ignored.
   */
  private fireTimerEvent(event: SessionEvent): void {
    if (isLegalTransition(this.status, event)) {
      this.fireEvent(event);
    }
  }

  private applyTransition(
    from: SessionStatus,
    event: SessionEvent,
    spec: TransitionSpec,
  ): SessionRecord {
    const to = spec.to;

    // Record provisioning failure cause before building the snapshot (Req 10.4).
    if (event === "provision-timeout" || event === "browser-ready-timeout") {
      this.failureCauseValue = event;
    }

    this.currentRecord = this.buildSnapshot(to, spec.terminationReason, event);

    // Manage timers for the new status.
    this.onEnterStatus(from, to, event);

    // Fire hooks after the snapshot committed.
    if (event === "browser-ready-timeout") {
      this.hooks.onTerminateMicroVm?.(this.currentRecord);
    }
    if (to === "TERMINATING" && spec.terminationReason !== undefined) {
      this.hooks.onTerminating?.(this.currentRecord, spec.terminationReason);
    }
    this.hooks.onTransition?.({ from, to, event, record: this.currentRecord });
    return this.currentRecord;
  }

  /** Produce the new immutable record snapshot for a transition. */
  private buildSnapshot(
    to: SessionStatus,
    terminationReason: TerminationReason | undefined,
    event: SessionEvent,
  ): SessionRecord {
    const base = this.currentRecord;
    switch (to) {
      case "TERMINATING":
        return {
          ...base,
          status: to,
          terminationReason: terminationReason ?? base.terminationReason,
        };
      case "TERMINATED":
        return {
          ...base,
          status: to,
          terminatedAt: this.nowIso(),
        };
      case "FAILED":
        return {
          ...base,
          status: to,
          terminatedAt: this.nowIso(),
          // Destruction failure during teardown quarantines the MicroVM (Req 6.7/8.6).
          quarantined: event === "destruction-failed" ? true : base.quarantined,
        };
      default:
        return { ...base, status: to };
    }
  }

  // --- Timer lifecycle -----------------------------------------------------

  /** Start the timers appropriate to the current status (called at construction). */
  private startTimersForStatus(): void {
    switch (this.status) {
      case "PROVISIONING":
        if (this.currentRecord.microVmId === null) {
          this.startProvisionTimer();
        } else {
          this.startBrowserReadyTimer();
        }
        this.startTtlTimer();
        break;
      case "ACTIVE":
      case "IDLE_SUSPENDED":
        this.startIdleTimer();
        this.startTtlTimer();
        break;
      case "TERMINATING":
        this.startForceReleaseTimer();
        break;
      default:
        break;
    }
  }

  /** Adjust timers when entering a new status. */
  private onEnterStatus(
    _from: SessionStatus,
    to: SessionStatus,
    _event: SessionEvent,
  ): void {
    switch (to) {
      case "ACTIVE":
        // Reached from PROVISIONING (browser-ready) or IDLE_SUSPENDED (resume).
        this.cancelProvisionTimer();
        this.cancelBrowserReadyTimer();
        this.startIdleTimer();
        this.ensureTtlTimer();
        break;
      case "IDLE_SUSPENDED":
        // Idle and TTL timers keep running while suspended (Req 7.1/7.2).
        this.ensureTtlTimer();
        break;
      case "TERMINATING":
        this.cancelLifecycleTimers();
        this.startForceReleaseTimer();
        break;
      case "TERMINATED":
      case "FAILED":
        this.cancelLifecycleTimers();
        this.cancelForceReleaseTimer();
        break;
      default:
        break;
    }
  }

  private startProvisionTimer(): void {
    this.cancelProvisionTimer();
    this.provisionTimer = this.clock.setTimer(() => {
      this.provisionTimer = null;
      this.fireTimerEvent("provision-timeout");
    }, PROVISION_TIMEOUT_SEC * 1000);
  }

  private startBrowserReadyTimer(): void {
    this.cancelBrowserReadyTimer();
    this.browserReadyTimer = this.clock.setTimer(() => {
      this.browserReadyTimer = null;
      this.fireTimerEvent("browser-ready-timeout");
    }, BROWSER_READY_TIMEOUT_SEC * 1000);
  }

  /** (Re)start the idleTimer — called on entering ACTIVE and on each Input_Event. */
  private startIdleTimer(): void {
    this.cancelIdleTimer();
    this.idleTimer = this.clock.setTimer(() => {
      this.idleTimer = null;
      this.fireTimerEvent("idle-timeout");
    }, IDLE_TIMEOUT_SEC * 1000);
  }

  /**
   * Start the ttlTimer relative to `createdAt` (`expiresAt` epoch seconds). Fires
   * `ttl-expiry` when the absolute Session_TTL is reached regardless of activity
   * (Req 7.2). Clamped to ≥ 0 so an already-expired record fires promptly.
   */
  private startTtlTimer(): void {
    this.cancelTtlTimer();
    const remainingMs = this.currentRecord.expiresAt * 1000 - this.clock.now();
    this.ttlTimer = this.clock.setTimer(() => {
      this.ttlTimer = null;
      this.fireTimerEvent("ttl-expiry");
    }, Math.max(0, remainingMs));
  }

  /** Ensure the ttlTimer is running (it spans ACTIVE ⇄ IDLE_SUSPENDED). */
  private ensureTtlTimer(): void {
    if (this.ttlTimer === null) {
      this.startTtlTimer();
    }
  }

  private startForceReleaseTimer(): void {
    this.cancelForceReleaseTimer();
    this.forceReleaseTimer = this.clock.setTimer(() => {
      this.forceReleaseTimer = null;
      if (this.status === "TERMINATING") {
        this.hooks.onForceRelease?.(this.currentRecord);
        this.fireEvent("force-release");
      }
    }, FORCE_RELEASE_TIMEOUT_SEC * 1000);
  }

  private cancelProvisionTimer(): void {
    this.provisionTimer?.cancel();
    this.provisionTimer = null;
  }

  private cancelBrowserReadyTimer(): void {
    this.browserReadyTimer?.cancel();
    this.browserReadyTimer = null;
  }

  private cancelIdleTimer(): void {
    this.idleTimer?.cancel();
    this.idleTimer = null;
  }

  private cancelTtlTimer(): void {
    this.ttlTimer?.cancel();
    this.ttlTimer = null;
  }

  private cancelForceReleaseTimer(): void {
    this.forceReleaseTimer?.cancel();
    this.forceReleaseTimer = null;
  }

  /** Cancel every provisioning/steady-state timer (used when leaving the live phase). */
  private cancelLifecycleTimers(): void {
    this.cancelProvisionTimer();
    this.cancelBrowserReadyTimer();
    this.cancelIdleTimer();
    this.cancelTtlTimer();
  }

  /** Current clock time as a UTC ISO-8601 string (record timestamps are ISO). */
  private nowIso(): string {
    return new Date(this.clock.now()).toISOString();
  }
}
