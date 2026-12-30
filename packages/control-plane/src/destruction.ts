// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * MicroVM destruction-retry and quarantine logic (pure logic).
 *
 * Implements the teardown-failure handling described in design.md
 * ("Connect / stream / teardown flows" → "Failures retry up to 3× then
 * quarantine + alert") and Requirements 6.7 and 8.6:
 *
 *   - Req 6.7 — IF destruction of a MicroVM_Instance or its ephemeral storage
 *     fails, THEN the Control_Plane SHALL retry destruction up to 3 times and,
 *     if all retries fail, SHALL quarantine the MicroVM_Instance from assignment
 *     to any subsequent Session and raise an alert indicating the destruction
 *     failure.
 *   - Req 8.6 — IF release of the MicroVM_Instance or its ephemeral storage
 *     fails during teardown, THEN the Control_Plane SHALL retry the release and,
 *     if it does not succeed, SHALL quarantine the MicroVM_Instance and raise an
 *     alert.
 *
 * A MicroVM's `terminate-microvm` call destroys the VM together with its
 * ephemeral storage as a unit, so a single injectable {@link DestroyMicroVm}
 * operation models both. The routine attempts destruction at most
 * {@link MAX_DESTRUCTION_ATTEMPTS} (3) times, stops on the first success, and on
 * exhaustion quarantines the MicroVM (so the allocator can never assign it to a
 * subsequent Session — Req 6.2/6.6) and raises a structured `teardown-failure`
 * alert (Req 6.7/8.6).
 *
 * Both the destroy and alert operations are injectable so this logic is testable
 * against in-memory mocks with a controllable clock (`@safebrowse/shared/testing`)
 * without any real AWS `terminate-microvm` call. The real wiring — awaiting the
 * async `terminate-microvm` and marking the Session record `quarantined` — is
 * task 10.4; this module stays pure and transport-agnostic.
 *
 * Time is injected via a `now()` function (epoch milliseconds) so the alert
 * timestamp is deterministic under a controllable clock, and is formatted as UTC
 * ISO-8601 (reusing {@link formatUtcTimestamp}).
 */
import { formatUtcTimestamp } from "./audit.js";
import type { NowFn } from "./session-token.js";

/**
 * Maximum number of destruction attempts before quarantine (Req 6.7). "Retry
 * destruction up to 3 times" is read as at most three attempts in total: the
 * destroy operation is invoked no more than three times, and quarantine + alert
 * fire only after the third attempt fails.
 */
export const MAX_DESTRUCTION_ATTEMPTS = 3;

/**
 * The MicroVM (and its ephemeral storage) targeted for destruction. Ephemeral
 * storage is tracked alongside the VM so the alert names both; `sessionId` is
 * carried for alert/audit correlation when available.
 */
export interface DestructionTarget {
  /** The MicroVM id to destroy (Req 6.7). */
  readonly microVmId: string;
  /** The ephemeral-storage id destroyed with the MicroVM (Req 6.6/8.6). */
  readonly ephemeralStorageId: string;
  /** The Session this MicroVM was bound to, for alert correlation (optional). */
  readonly sessionId?: string;
}

/**
 * Injectable destruction operation. Models AWS `terminate-microvm` (VM +
 * ephemeral storage). It MUST signal failure by throwing (synchronously) or by
 * rejecting the returned promise; a normal return / resolution means the
 * MicroVM and its ephemeral storage were destroyed. `attempt` is the 1-based
 * attempt number, provided for logging/idempotency.
 */
export type DestroyMicroVm = (
  target: DestructionTarget,
  attempt: number,
) => void | Promise<void>;

/**
 * The structured alert raised when destruction fails after all retries
 * (Req 6.7/8.6). The `event` discriminator aligns with the `teardown-failure`
 * audit event in design.md → "Audit entry", so a wiring layer (task 10.5) can
 * forward it to the audit sink as well.
 */
export interface TeardownFailureAlert {
  /** Alert/audit discriminator (design.md → Audit entry `teardown-failure`). */
  readonly event: "teardown-failure";
  /** The quarantined MicroVM id (Req 6.7). */
  readonly microVmId: string;
  /** The ephemeral-storage id that could not be released (Req 8.6). */
  readonly ephemeralStorageId: string;
  /** The correlated Session id, when known. */
  readonly sessionId?: string;
  /** How many destruction attempts were made before quarantine. */
  readonly attempts: number;
  /** Non-sensitive description of the last destruction failure. */
  readonly reason: string;
  /** Alert timestamp, UTC ISO-8601. */
  readonly timestamp: string;
}

/**
 * Injectable alert raiser. Receives the structured {@link TeardownFailureAlert}
 * and delivers it to the operational alerting channel. Kept abstract so the
 * routine is testable without a real alerting backend. A throw from the raiser
 * is swallowed by the routine so a broken alert channel can never mask the
 * (already-completed) quarantine.
 */
export type RaiseAlert = (alert: TeardownFailureAlert) => void;

/**
 * Registry of MicroVM ids quarantined from any subsequent Session assignment
 * (Req 6.7/8.6). The allocator/assignment path consults {@link isQuarantined}
 * before binding a MicroVM so a quarantined id is never reused.
 */
export interface QuarantineList {
  /** Mark `microVmId` as quarantined; idempotent. */
  quarantine(microVmId: string): void;
  /** True if `microVmId` has been quarantined. */
  isQuarantined(microVmId: string): boolean;
}

/** A simple in-memory {@link QuarantineList}; the default when none is injected. */
export class InMemoryQuarantineList implements QuarantineList {
  private readonly ids = new Set<string>();

  quarantine(microVmId: string): void {
    this.ids.add(microVmId);
  }

  isQuarantined(microVmId: string): boolean {
    return this.ids.has(microVmId);
  }

  /** Snapshot of all quarantined MicroVM ids. */
  list(): string[] {
    return [...this.ids];
  }

  /** Number of quarantined MicroVM ids. */
  get size(): number {
    return this.ids.size;
  }
}

/** Configuration for a {@link MicroVmDestroyer}. */
export interface DestructionConfig {
  /** Injectable destruction operation (models `terminate-microvm`). */
  readonly destroy: DestroyMicroVm;
  /** Injectable alert raiser invoked on exhaustion (Req 6.7/8.6). */
  readonly raiseAlert: RaiseAlert;
  /** Injected clock; returns the current time in epoch milliseconds. */
  readonly now: NowFn;
  /**
   * Maximum destruction attempts before quarantine. Defaults to
   * {@link MAX_DESTRUCTION_ATTEMPTS} (3); values below 1 are coerced to 1.
   */
  readonly maxAttempts?: number;
  /**
   * Registry used to quarantine MicroVMs. Defaults to a fresh
   * {@link InMemoryQuarantineList}; inject a shared instance to have the
   * allocator honor quarantines.
   */
  readonly quarantineList?: QuarantineList;
}

/**
 * The outcome of a destruction attempt sequence.
 *
 *  - `ok: true`  — destruction succeeded; `attempts` is how many tries it took
 *    (1..maxAttempts).
 *  - `ok: false` — all attempts failed; the MicroVM was quarantined and an alert
 *    was raised. `attempts` equals the max, and `alert` is the raised alert.
 */
export type DestructionResult =
  | { readonly ok: true; readonly attempts: number }
  | {
      readonly ok: false;
      readonly quarantined: true;
      readonly attempts: number;
      readonly alert: TeardownFailureAlert;
    };

/** Extract a non-sensitive failure reason from an unknown thrown value. */
function reasonFrom(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  if (typeof error === "string" && error.length > 0) {
    return error;
  }
  return "destruction failed";
}

/**
 * Drives MicroVM/ephemeral-storage destruction with bounded retries, then
 * quarantine + alert on exhaustion. Construct once with the injectable
 * operations; call {@link destroy} per teardown.
 */
export class MicroVmDestroyer {
  private readonly destroyOp: DestroyMicroVm;
  private readonly raiseAlert: RaiseAlert;
  private readonly now: NowFn;
  private readonly maxAttempts: number;
  private readonly quarantineList: QuarantineList;

  constructor(config: DestructionConfig) {
    if (typeof config.destroy !== "function") {
      throw new Error("MicroVmDestroyer requires a destroy operation");
    }
    if (typeof config.raiseAlert !== "function") {
      throw new Error("MicroVmDestroyer requires a raiseAlert operation");
    }
    if (typeof config.now !== "function") {
      throw new Error("MicroVmDestroyer requires a now() clock function");
    }
    this.destroyOp = config.destroy;
    this.raiseAlert = config.raiseAlert;
    this.now = config.now;
    this.maxAttempts = normalizeMaxAttempts(config.maxAttempts);
    this.quarantineList = config.quarantineList ?? new InMemoryQuarantineList();
  }

  /** True if `microVmId` has been quarantined (never eligible for assignment). */
  isQuarantined(microVmId: string): boolean {
    return this.quarantineList.isQuarantined(microVmId);
  }

  /**
   * Attempt to destroy `target`, retrying up to `maxAttempts` times and stopping
   * on the first success (Req 6.7). If every attempt fails, quarantine the
   * MicroVM from any subsequent Session assignment and raise a `teardown-failure`
   * alert (Req 6.7/8.6), returning a non-ok result.
   *
   * A MicroVM already quarantined by a prior failed teardown is not retried: it
   * short-circuits to a non-ok result with a fresh alert, since a quarantined VM
   * must never be touched as a live resource again.
   */
  async destroy(target: DestructionTarget): Promise<DestructionResult> {
    if (this.quarantineList.isQuarantined(target.microVmId)) {
      return this.quarantineAndAlert(target, 0, "MicroVM is already quarantined");
    }

    let lastReason = "destruction failed";
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      try {
        await this.destroyOp(target, attempt);
        // Stop on the first success (Req 6.7).
        return { ok: true, attempts: attempt };
      } catch (error) {
        lastReason = reasonFrom(error);
      }
    }

    // All attempts failed → quarantine + alert (Req 6.7/8.6).
    return this.quarantineAndAlert(target, this.maxAttempts, lastReason);
  }

  /** Quarantine the MicroVM and raise a `teardown-failure` alert; build the result. */
  private quarantineAndAlert(
    target: DestructionTarget,
    attempts: number,
    reason: string,
  ): DestructionResult {
    // Quarantine first so the MicroVM is barred from assignment even if the
    // alert channel is unavailable.
    this.quarantineList.quarantine(target.microVmId);

    const alert: TeardownFailureAlert = {
      event: "teardown-failure",
      microVmId: target.microVmId,
      ephemeralStorageId: target.ephemeralStorageId,
      ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
      attempts,
      reason,
      timestamp: formatUtcTimestamp(this.now()),
    };

    // Best-effort: a broken alert channel must not undo the quarantine.
    try {
      this.raiseAlert(alert);
    } catch {
      // Swallow — quarantine is the authoritative containment action.
    }

    return { ok: false, quarantined: true, attempts, alert };
  }
}

/** Coerce a configured max-attempts value to a positive integer (default 3). */
function normalizeMaxAttempts(maxAttempts: number | undefined): number {
  if (maxAttempts === undefined || !Number.isFinite(maxAttempts)) {
    return MAX_DESTRUCTION_ATTEMPTS;
  }
  return Math.max(1, Math.floor(maxAttempts));
}
