// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * CloudWatch-style structured-JSON audit sink (task 10.5).
 *
 * Task 6.5 built the pure {@link AuditEmitter} against an injectable
 * {@link AuditSink} interface (`write(entry)`), deferring the concrete transport
 * to this task. This module supplies that concrete sink: it wires the emitter's
 * strongly-typed {@link AuditEntry} union to CloudWatch Logs as
 * **structured JSON** (design.md → "Audit logging: CloudWatch Logs (structured
 * JSON)" and "Audit entry (CloudWatch Logs, structured JSON)"), emitting one
 * JSON object per line for the create / connect / terminate / failure events
 * (Req 10.1–10.4) and, via the emitter, surfacing the `audit-failure` indication
 * when a write fails (Req 10.6).
 *
 * It stays deliberately dependency-light. Rather than importing the CloudWatch
 * Logs SDK, the sink depends on a thin injectable {@link LogLineWriter} seam
 * (`(line: string) => void`). The default writer emits the JSON line to stdout,
 * which is exactly how a Lambda / container Control_Plane ships logs to
 * CloudWatch Logs — the platform captures stdout and ingests each line as a log
 * event, so no SDK call or extra infra is needed (design.md → "without extra
 * infra"). A production deployment that must target the CloudWatch Logs
 * `PutLogEvents` API directly can supply an alternative writer (a ~20-line
 * adapter over `@aws-sdk/client-cloudwatch-logs`) without changing the emitter
 * or the entry shape.
 *
 * Long-term immutable 90-day retention and the deny-delete resource policy are
 * **deferred** (Req 15) and intentionally NOT implemented here — this sink only
 * emits the entries.
 */
import { AuditEmitter } from "./audit.js";
import type { AuditEntry, AuditSink } from "./audit.js";
import type { NowFn } from "./session-token.js";

/**
 * A thin, injectable log-line writer. Receives one already-serialized
 * structured-JSON audit line and is responsible for shipping it to the log
 * transport. It MAY throw to signal a write failure; the {@link AuditEmitter}
 * converts that throw into an `audit-failure` indication (Req 10.6).
 */
export type LogLineWriter = (line: string) => void;

/**
 * Default {@link LogLineWriter}: write the JSON line to stdout. In a Lambda /
 * container Control_Plane, stdout is captured by the platform and ingested into
 * CloudWatch Logs as a structured-JSON log event — no SDK call required.
 */
export const stdoutLogLineWriter: LogLineWriter = (line: string): void => {
  // A single structured-JSON line per audit event (CloudWatch treats each line
  // as one log event and parses the JSON into queryable fields).
  process.stdout.write(`${line}\n`);
};

/**
 * Serialize one {@link AuditEntry} to a single structured-JSON line. The entry
 * union has no field capable of carrying Rendered_Output or keystroke content
 * (Req 10.5), so the serialized line structurally cannot leak sensitive data.
 */
export function serializeAuditEntry(entry: AuditEntry): string {
  return JSON.stringify(entry);
}

/** Configuration for a {@link StructuredJsonAuditSink}. */
export interface StructuredJsonAuditSinkConfig {
  /**
   * The underlying log-line writer. Defaults to {@link stdoutLogLineWriter}
   * (stdout → CloudWatch Logs). Provide a custom writer to target the CloudWatch
   * Logs API directly or to route logs elsewhere.
   */
  readonly write?: LogLineWriter;
}

/**
 * Concrete {@link AuditSink} that emits each audit entry as a single
 * structured-JSON log line via the injected {@link LogLineWriter}. A writer
 * failure propagates out of {@link write}, which the {@link AuditEmitter}
 * converts into an `audit-failure` indication (Req 10.6).
 */
export class StructuredJsonAuditSink implements AuditSink {
  private readonly writeLine: LogLineWriter;

  constructor(config: StructuredJsonAuditSinkConfig = {}) {
    this.writeLine = config.write ?? stdoutLogLineWriter;
  }

  /** Emit one structured-JSON audit line. Throws if the underlying writer throws. */
  write(entry: AuditEntry): void {
    this.writeLine(serializeAuditEntry(entry));
  }
}

/** Configuration for {@link createStructuredJsonAuditEmitter}. */
export interface StructuredJsonAuditEmitterConfig {
  /** Injected clock; returns the current time in epoch milliseconds. */
  readonly now: NowFn;
  /** Optional custom log-line writer; defaults to {@link stdoutLogLineWriter}. */
  readonly write?: LogLineWriter;
}

/**
 * Convenience factory that wires an {@link AuditEmitter} to a
 * {@link StructuredJsonAuditSink}. This is the CloudWatch-backed emitter the
 * Control_Plane injects into create-session (session-created / session-failure,
 * Req 10.1 / 10.4), the Session Gateway (session-connected, Req 10.2), and the
 * lifecycle coordinator (session-terminated, Req 10.3) so all four event
 * families land in CloudWatch Logs as structured JSON, with `audit-failure`
 * surfaced on write failure (Req 10.6).
 */
export function createStructuredJsonAuditEmitter(
  config: StructuredJsonAuditEmitterConfig,
): AuditEmitter {
  const sink = new StructuredJsonAuditSink(
    config.write !== undefined ? { write: config.write } : {},
  );
  return new AuditEmitter({ sink, now: config.now });
}
