// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Ships control-plane audit entries to the dedicated audit log group
 * (`AUDIT_LOG_GROUP_NAME`, `/safebrowse/<env>/audit`).
 *
 * The {@link AuditEmitter} is synchronous, so entries are buffered here and
 * sent with `PutLogEvents` when the handler calls {@link flushAudit} before it
 * returns. If the audit log group cannot be written (an error, a timeout, or
 * events rejected in a `PutLogEvents` response), the affected entries are
 * written to stdout (the function's own log group) together with an
 * `audit-failure` line, so an audit record is not silently dropped.
 *
 * The flush runs on the request path, so the client uses short timeouts and
 * one retry ({@link AUDIT_CLIENT_CONFIG}), and {@link CloudWatchAuditWriter.flush}
 * additionally caps the whole send at {@link AUDIT_FLUSH_TIMEOUT_MS}.
 *
 * Without `AUDIT_LOG_GROUP_NAME` (local runs, unit tests) entries go to stdout.
 */
import { randomUUID } from "node:crypto";

import {
  CloudWatchLogsClient,
  CreateLogStreamCommand,
  PutLogEventsCommand,
  type CloudWatchLogsClientConfig,
  type RejectedLogEventsInfo,
} from "@aws-sdk/client-cloudwatch-logs";
import {
  createStructuredJsonAuditEmitter,
  stdoutLogLineWriter,
  type AuditEmitter,
  type LogLineWriter,
} from "@safebrowse/control-plane";

/**
 * CloudWatch Logs client settings for the audit writer. `throwOnRequestTimeout`
 * is required: without it `requestTimeout` only logs a warning.
 * Worst case per flush: 2 attempts x (1 s connect + 2 s request) plus backoff.
 */
export const AUDIT_CLIENT_CONFIG = {
  maxAttempts: 2,
  requestHandler: {
    connectionTimeout: 1_000,
    requestTimeout: 2_000,
    throwOnRequestTimeout: true,
  },
} as const satisfies CloudWatchLogsClientConfig;

/**
 * Upper bound on one {@link CloudWatchAuditWriter.flush}, independent of the
 * SDK settings; must stay well below the resolver Lambda timeout (10 s).
 */
export const AUDIT_FLUSH_TIMEOUT_MS = 5_000;

/** The subset of the CloudWatch Logs client used here (test seam). */
export interface LogsClient {
  send(command: CreateLogStreamCommand | PutLogEventsCommand): Promise<unknown>;
}

interface BufferedEvent {
  readonly timestamp: number;
  readonly message: string;
}

/**
 * Buffers serialized audit lines and writes them to one log stream per Lambda
 * execution environment.
 */
export class CloudWatchAuditWriter {
  private pending: BufferedEvent[] = [];
  private streamReady: Promise<void> | undefined;

  constructor(
    private readonly client: LogsClient,
    private readonly logGroupName: string,
    private readonly logStreamName: string,
    private readonly fallback: LogLineWriter = stdoutLogLineWriter,
    private readonly now: () => number = Date.now,
    private readonly flushTimeoutMs: number = AUDIT_FLUSH_TIMEOUT_MS,
  ) {}

  /** {@link LogLineWriter} handed to the audit sink. Never throws. */
  readonly write: LogLineWriter = (line: string): void => {
    this.pending.push({ timestamp: this.now(), message: line });
  };

  /**
   * Send buffered entries; on failure or timeout, write them to stdout
   * instead. Never throws.
   */
  async flush(): Promise<void> {
    if (this.pending.length === 0) return;
    const batch = this.pending;
    this.pending = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(Object.assign(new Error("audit flush timed out"), { name: "TimeoutError" }));
      }, this.flushTimeoutMs);
    });
    try {
      const response = await Promise.race([this.send(batch), deadline]);
      const rejected = rejectedIndexes(response?.rejectedLogEventsInfo, batch.length);
      if (rejected.length > 0) {
        this.reportFailure(
          rejected.map((i) => batch[i]!),
          "RejectedLogEvents",
        );
      }
    } catch (error) {
      this.streamReady = undefined;
      this.reportFailure(batch, (error as Error)?.name ?? "Error");
    } finally {
      clearTimeout(timer);
    }
  }

  private async send(
    batch: readonly BufferedEvent[],
  ): Promise<{ rejectedLogEventsInfo?: RejectedLogEventsInfo } | undefined> {
    await this.ensureStream();
    return (await this.client.send(
      new PutLogEventsCommand({
        logGroupName: this.logGroupName,
        logStreamName: this.logStreamName,
        logEvents: batch.map((e) => ({ timestamp: e.timestamp, message: e.message })),
      }),
    )) as { rejectedLogEventsInfo?: RejectedLogEventsInfo } | undefined;
  }

  /** Write the entries to stdout plus one `audit-failure` line. */
  private reportFailure(events: readonly BufferedEvent[], errorName: string): void {
    for (const event of events) this.fallback(event.message);
    this.fallback(
      JSON.stringify({
        event: "audit-failure",
        destination: this.logGroupName,
        errorName,
        entries: events.length,
        timestamp: new Date(this.now()).toISOString(),
      }),
    );
  }

  private ensureStream(): Promise<void> {
    if (this.streamReady === undefined) {
      this.streamReady = this.client
        .send(
          new CreateLogStreamCommand({
            logGroupName: this.logGroupName,
            logStreamName: this.logStreamName,
          }),
        )
        .then(
          () => undefined,
          (error: unknown) => {
            if ((error as Error)?.name === "ResourceAlreadyExistsException") return;
            throw error;
          },
        );
    }
    return this.streamReady;
  }
}

/**
 * Indexes of the events a `PutLogEvents` response reports as rejected.
 * `tooOldLogEventEndIndex` is exclusive and `tooNewLogEventStartIndex`
 * inclusive (API reference); `expiredLogEventEndIndex` has no documented
 * bound, so it is treated as inclusive (a duplicate beats a lost record).
 */
export function rejectedIndexes(
  info: RejectedLogEventsInfo | undefined,
  count: number,
): number[] {
  if (info === undefined) return [];
  const { tooOldLogEventEndIndex: tooOld, expiredLogEventEndIndex: expired, tooNewLogEventStartIndex: tooNew } = info;
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    if (
      (tooOld !== undefined && i < tooOld) ||
      (expired !== undefined && i <= expired) ||
      (tooNew !== undefined && i >= tooNew)
    ) {
      out.push(i);
    }
  }
  return out;
}

/** `YYYY/MM/DD/<function name>/<uuid>`; log stream names may not contain `:` or `*`. */
export function auditLogStreamName(functionName: string, now: Date = new Date()): string {
  const day = now.toISOString().slice(0, 10).replace(/-/g, "/");
  const fn = functionName.replace(/[:*]/g, "_");
  return `${day}/${fn}/${randomUUID()}`;
}

let writer: CloudWatchAuditWriter | undefined;
let emitter: AuditEmitter | undefined;

/** The process-wide audit emitter for this Lambda execution environment. */
export function getAuditEmitter(): AuditEmitter {
  if (emitter === undefined) {
    const logGroupName = process.env["AUDIT_LOG_GROUP_NAME"];
    if (logGroupName !== undefined && logGroupName.length > 0) {
      writer = new CloudWatchAuditWriter(
        new CloudWatchLogsClient(AUDIT_CLIENT_CONFIG),
        logGroupName,
        auditLogStreamName(process.env["AWS_LAMBDA_FUNCTION_NAME"] ?? "safebrowse"),
      );
      emitter = createStructuredJsonAuditEmitter({ now: Date.now, write: writer.write });
    } else {
      emitter = createStructuredJsonAuditEmitter({ now: Date.now });
    }
  }
  return emitter;
}

/** Send buffered audit entries. Call before every handler returns. */
export async function flushAudit(): Promise<void> {
  await writer?.flush();
}
