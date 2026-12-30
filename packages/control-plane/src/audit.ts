// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Audit emitter (pure logic).
 *
 * Implements the observability/audit behavior described in design.md ("Data
 * Models" → "Audit entry (CloudWatch Logs, structured JSON)") and Requirement 10
 * (10.1–10.6). The emitter builds strongly-typed, structured audit entries for
 * the four lifecycle/failure events the Control_Plane must record and hands each
 * entry to an injectable {@link AuditSink} (which models CloudWatch Logs; the
 * real wiring is task 10.5).
 *
 *   - `session-created`   — sessionId, userId, UTC timestamp (Req 10.1).
 *   - `session-connected` — sessionId, UTC timestamp (Req 10.2).
 *   - `session-terminated`— sessionId, terminationReason enum, UTC timestamp (Req 10.3).
 *   - `session-failure`   — sessionId, failureReason, UTC timestamp (Req 10.4).
 *
 * Sensitive content is excluded structurally (Req 10.5): every emit method takes
 * only a narrow, fully-typed input carrying the exact fields the corresponding
 * entry needs. There is no free-form payload or `unknown` field, so the API
 * cannot carry Rendered_Output or keystroke content — the entry shape simply has
 * no place to put them.
 *
 * If a required audit write fails (the sink throws), the emitter produces an
 * `audit-failure` indication identifying the affected `sessionId` and the audit
 * event that failed to record (Req 10.6). The audit-failure indication is
 * best-effort written to the sink as well; a further sink failure while writing
 * it is swallowed so a broken sink can never throw out of the emitter.
 *
 * Time is injected via a `now()` function (epoch milliseconds) so timestamps are
 * deterministic under a controllable clock in property tests
 * (`@safebrowse/shared/testing`). Timestamps are always formatted as UTC
 * ISO-8601 (`...Z`).
 */
import { ERROR_CODES, createError } from "@safebrowse/shared";
import type { SafeBrowseErrorPayload } from "@safebrowse/shared";
import type { TerminationReason } from "./session/record.js";
import type { NowFn } from "./session-token.js";

/**
 * The audit event discriminator. Mirrors the `event` enum in design.md → "Audit
 * entry". `session-*` events are emitted by this module; `teardown-failure` is
 * emitted by the destruction/quarantine logic (task 6.3); `audit-failure` is the
 * indication produced when an audit write fails (Req 10.6).
 */
export type AuditEventType =
  | "session-created"
  | "session-connected"
  | "session-terminated"
  | "session-failure"
  | "session-access-denied"
  | "teardown-failure"
  | "audit-failure";

/** All audit event types as a readonly array (useful for tests / iteration). */
export const AUDIT_EVENT_TYPES: readonly AuditEventType[] = [
  "session-created",
  "session-connected",
  "session-terminated",
  "session-failure",
  "session-access-denied",
  "teardown-failure",
  "audit-failure",
];

/** Fields common to every audit entry (Req 10.1–10.4). */
interface AuditEntryBase {
  /** The affected Session identifier (Req 10.1–10.4). */
  readonly sessionId: string;
  /** The event timestamp, UTC ISO-8601 (Req 10.1–10.4). */
  readonly timestamp: string;
}

/** Session creation entry (Req 10.1). */
export interface SessionCreatedEntry extends AuditEntryBase {
  readonly event: "session-created";
  /** The authenticated caller identifier (Req 10.1). */
  readonly userId: string;
}

/** User_Client connection entry (Req 10.2). */
export interface SessionConnectedEntry extends AuditEntryBase {
  readonly event: "session-connected";
  /** The session owner, when known to the emitting component. */
  readonly userId?: string;
}

/** Session termination entry (Req 10.3). */
export interface SessionTerminatedEntry extends AuditEntryBase {
  readonly event: "session-terminated";
  /** The termination reason enum (Req 10.3). */
  readonly terminationReason: TerminationReason;
  /** The session owner, when known to the emitting component. */
  readonly userId?: string;
}

/** Session-creation/provisioning/connection/browser-launch failure entry (Req 10.4). */
export interface SessionFailureEntry extends AuditEntryBase {
  readonly event: "session-failure";
  /** The failure reason (Req 10.4). */
  readonly failureReason: string;
  /** The session owner, when known to the emitting component. */
  readonly userId?: string;
}

/** A session read/delete refused with 403 because the caller is not the owner. */
export interface SessionAccessDeniedEntry extends AuditEntryBase {
  readonly event: "session-access-denied";
  /** The authenticated caller that was refused (JWT `sub`). */
  readonly userId: string;
  /** The refused operation. */
  readonly action: SessionAccessAction;
}

/** Operations whose ownership refusal is audited, so cross-user access attempts leave a trail. */
export type SessionAccessAction = "get-session" | "delete-session";

/** Audit-failure indication produced when an audit write fails (Req 10.6). */
export interface AuditFailureEntry extends AuditEntryBase {
  readonly event: "audit-failure";
  /** The audit event that failed to record (Req 10.6). */
  readonly failedEvent: AuditEventType;
}

/**
 * A structured audit entry as written to the sink. Discriminated on `event`.
 * Note the union deliberately has no field capable of carrying Rendered_Output
 * or keystroke content (Req 10.5).
 */
export type AuditEntry =
  | SessionCreatedEntry
  | SessionConnectedEntry
  | SessionTerminatedEntry
  | SessionFailureEntry
  | SessionAccessDeniedEntry
  | AuditFailureEntry;

/**
 * The injectable audit log sink. Models CloudWatch Logs structured-JSON
 * ingestion. `write` records a single structured entry and MAY throw to signal a
 * write failure (which the emitter converts into an audit-failure indication per
 * Req 10.6). The real CloudWatch-backed implementation is wired in task 10.5;
 * this module stays pure and transport-agnostic.
 */
export interface AuditSink {
  /** Record one structured audit entry. Throws on write failure. */
  write(entry: AuditEntry): void;
}

/** Configuration for an {@link AuditEmitter}. */
export interface AuditEmitterConfig {
  /** The destination sink (models CloudWatch Logs). */
  readonly sink: AuditSink;
  /** Injected clock; returns the current time in epoch milliseconds. */
  readonly now: NowFn;
}

/** Narrow input for {@link AuditEmitter.emitSessionCreated} (Req 10.1). */
export interface SessionCreatedInput {
  readonly sessionId: string;
  readonly userId: string;
}

/** Narrow input for {@link AuditEmitter.emitSessionConnected} (Req 10.2). */
export interface SessionConnectedInput {
  readonly sessionId: string;
  readonly userId?: string;
}

/** Narrow input for {@link AuditEmitter.emitSessionTerminated} (Req 10.3). */
export interface SessionTerminatedInput {
  readonly sessionId: string;
  readonly terminationReason: TerminationReason;
  readonly userId?: string;
}

/** Narrow input for {@link AuditEmitter.emitSessionFailure} (Req 10.4). */
export interface SessionFailureInput {
  readonly sessionId: string;
  readonly failureReason: string;
  readonly userId?: string;
}

/** Narrow input for {@link AuditEmitter.emitSessionAccessDenied}. */
export interface SessionAccessDeniedInput {
  readonly sessionId: string;
  readonly userId: string;
  readonly action: SessionAccessAction;
}

/**
 * The result of an emit attempt.
 *
 *  - `ok: true`  — the entry was written to the sink; `entry` is the record that
 *    was emitted.
 *  - `ok: false` — the sink failed; `failure` is the audit-failure indication
 *    (sessionId + the failed event, Req 10.6) and `error` is the registry-coded
 *    {@link SafeBrowseErrorPayload} (`AUDIT_FAILURE`).
 */
export type AuditEmitResult =
  | { readonly ok: true; readonly entry: AuditEntry }
  | {
      readonly ok: false;
      readonly failure: AuditFailureEntry;
      readonly error: SafeBrowseErrorPayload;
    };

/** Format an epoch-millisecond instant as a UTC ISO-8601 timestamp (`...Z`). */
export function formatUtcTimestamp(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

/**
 * Emits structured audit entries for Session create/connect/terminate/failure
 * events, and signals audit-failure when a write fails. Construct once per sink.
 */
export class AuditEmitter {
  private readonly sink: AuditSink;
  private readonly now: NowFn;

  constructor(config: AuditEmitterConfig) {
    if (config.sink === undefined || config.sink === null) {
      throw new Error("AuditEmitter requires an audit sink");
    }
    if (typeof config.now !== "function") {
      throw new Error("AuditEmitter requires a now() clock function");
    }
    this.sink = config.sink;
    this.now = config.now;
  }

  /** Emit a `session-created` entry (sessionId, userId, UTC timestamp) — Req 10.1. */
  emitSessionCreated(input: SessionCreatedInput): AuditEmitResult {
    const entry: SessionCreatedEntry = {
      event: "session-created",
      sessionId: input.sessionId,
      userId: input.userId,
      timestamp: this.timestamp(),
    };
    return this.write(entry);
  }

  /** Emit a `session-connected` entry (sessionId, UTC timestamp) — Req 10.2. */
  emitSessionConnected(input: SessionConnectedInput): AuditEmitResult {
    const entry: SessionConnectedEntry = {
      event: "session-connected",
      sessionId: input.sessionId,
      ...(input.userId !== undefined ? { userId: input.userId } : {}),
      timestamp: this.timestamp(),
    };
    return this.write(entry);
  }

  /** Emit a `session-terminated` entry (sessionId, reason enum, UTC timestamp) — Req 10.3. */
  emitSessionTerminated(input: SessionTerminatedInput): AuditEmitResult {
    const entry: SessionTerminatedEntry = {
      event: "session-terminated",
      sessionId: input.sessionId,
      terminationReason: input.terminationReason,
      ...(input.userId !== undefined ? { userId: input.userId } : {}),
      timestamp: this.timestamp(),
    };
    return this.write(entry);
  }

  /** Emit a `session-failure` entry (sessionId, failure reason, UTC timestamp) — Req 10.4. */
  emitSessionFailure(input: SessionFailureInput): AuditEmitResult {
    const entry: SessionFailureEntry = {
      event: "session-failure",
      sessionId: input.sessionId,
      failureReason: input.failureReason,
      ...(input.userId !== undefined ? { userId: input.userId } : {}),
      timestamp: this.timestamp(),
    };
    return this.write(entry);
  }

  /** Emit a `session-access-denied` entry for a 403 ownership refusal. */
  emitSessionAccessDenied(input: SessionAccessDeniedInput): AuditEmitResult {
    const entry: SessionAccessDeniedEntry = {
      event: "session-access-denied",
      sessionId: input.sessionId,
      userId: input.userId,
      action: input.action,
      timestamp: this.timestamp(),
    };
    return this.write(entry);
  }

  /** Current time formatted as a UTC ISO-8601 timestamp. */
  private timestamp(): string {
    return formatUtcTimestamp(this.now());
  }

  /**
   * Attempt to write `entry` to the sink. On success return `{ ok: true }`. On
   * sink failure, build the audit-failure indication (sessionId + failed event,
   * Req 10.6), best-effort write it to the sink (swallowing any further sink
   * failure so the emitter never throws), and return `{ ok: false }`.
   */
  private write(entry: AuditEntry): AuditEmitResult {
    try {
      this.sink.write(entry);
      return { ok: true, entry };
    } catch {
      const failure: AuditFailureEntry = {
        event: "audit-failure",
        sessionId: entry.sessionId,
        failedEvent: entry.event,
        timestamp: this.timestamp(),
      };
      // Best-effort: record the audit-failure itself, but never let a broken
      // sink throw out of the emitter.
      try {
        this.sink.write(failure);
      } catch {
        // Swallow — the returned indication is the authoritative signal.
      }
      return {
        ok: false,
        failure,
        error: createError(ERROR_CODES.AUDIT_FAILURE, "audit entry could not be emitted", {
          sessionId: failure.sessionId,
          failedEvent: failure.failedEvent,
        }),
      };
    }
  }
}
