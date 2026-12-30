// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Session_Token invalidation on termination (pure logic).
 *
 * Implements design.md → "Session Lifecycle State Machine":
 *
 *   > **Token invalidation** happens atomically with the `TERMINATING`
 *   > transition (Req 7.4): subsequent Gateway connects fail the token↔session
 *   > binding check.
 *   > **Unexpected MicroVM death** ... jump straight to `TERMINATING` with reason
 *   > `unexpected-termination` and invalidate tokens (Req 8.4).
 *
 * and design Property 9 ("Termination invalidates the Session_Token"): *for any*
 * Session terminated by idle timeout, TTL expiry, user request, or unexpected
 * MicroVM death, every subsequent token-verified access attempt is denied.
 *
 * The design realizes invalidation by **tombstoning the record's
 * `sessionTokenHash`** as part of the `TERMINATING` transition. Because the
 * clearing the stored hash invalidates the token because its stored-hash binding
 * no longer matches. This keeps invalidation a single atomic mutation that
 * composes with the state machine (task 2.7) rather than duplicating its
 * transition table.
 *
 * {@link invalidateSessionAccess} is the mutation applied atomically with the
 * `TERMINATING` transition: set `status` = `TERMINATING`, stamp the
 * `terminationReason`, and null out `sessionTokenHash`. Pure: it returns a new
 * record and never mutates the input (mirroring the immutable-snapshot
 * convention of the record model / allocator).
 *
 * The connect-time check that consumed session tokens (`authorizeConnect`) and
 * the token-only get/delete services built on it were removed: no deployed
 * handler used them, and every deployed session route authorizes the caller by
 * Cognito JWT `sub` and owner check instead, so a leaked session token alone
 * cannot read or delete a session.
 *
 * Time is injected via a `now()` function (epoch milliseconds) so expiry and the
 * termination decision are deterministic under a controllable clock in property
 * tests (`@safebrowse/shared/testing`).
 */
import { isNonTerminalStatus } from "./record.js";
import type { SessionRecord, TerminationReason } from "./record.js";

/** Options for {@link invalidateSessionAccess}. */
export interface InvalidateSessionAccessOptions {
  /**
   * Why the Session is terminating (Req 10.3). Applied only when the record does
   * not already carry a reason, so the first-recorded reason for a termination
   * is preserved across idempotent re-invalidation.
   */
  readonly reason: TerminationReason;
}

/**
 * Invalidate a Session's `Session_Token` **atomically with the
 * `TERMINATING` transition** (Req 7.4 / 8.4). Returns a new record in which:
 *
 *   - `status` is `TERMINATING` when the Session was still live (non-terminal);
 *     an already-terminal Session (`TERMINATED` / `FAILED`) keeps its status so
 *     this stays a safe, idempotent operation.
 *   - `sessionTokenHash` is `null` — the tombstone that invalidates the
 *     session token's stored-hash binding.
 *   - `terminationReason` is set to `options.reason` unless one was already
 *     recorded (first reason wins).
 *
 * The input record is never mutated. This function performs no I/O and allocates
 * nothing; the state machine (task 2.7) and teardown wiring (task 10.4) apply the
 * returned record and drive `terminate-microvm` / `terminatedAt` separately.
 */
export function invalidateSessionAccess(
  record: SessionRecord,
  options: InvalidateSessionAccessOptions,
): SessionRecord {
  const nextStatus = isNonTerminalStatus(record.status)
    ? "TERMINATING"
    : record.status;

  return {
    ...record,
    status: nextStatus,
    // Tombstone the stored token hash so future token validation fails.
    sessionTokenHash: null,
    terminationReason: record.terminationReason ?? options.reason,
  };
}

/**
 * True once a Session's access has been invalidated — i.e. it is terminating,
 * terminated, or failed, or its stored token hash has been tombstoned. Such a
 * Session can never accept a new connection.
 */
export function isAccessInvalidated(record: SessionRecord): boolean {
  return (
    record.status === "TERMINATING" ||
    record.status === "TERMINATED" ||
    record.status === "FAILED" ||
    record.sessionTokenHash === null
  );
}
