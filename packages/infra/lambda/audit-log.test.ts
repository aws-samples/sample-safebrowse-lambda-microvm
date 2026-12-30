// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { describe, expect, it, vi } from "vitest";
import {
  CreateLogStreamCommand,
  PutLogEventsCommand,
} from "@aws-sdk/client-cloudwatch-logs";

import {
  AUDIT_CLIENT_CONFIG,
  CloudWatchAuditWriter,
  auditLogStreamName,
  rejectedIndexes,
  type LogsClient,
} from "./audit-log.js";

function fakeClient(fail: (cmd: unknown) => Error | undefined = () => undefined) {
  const sent: unknown[] = [];
  const client: LogsClient = {
    send: async (cmd) => {
      sent.push(cmd);
      const error = fail(cmd);
      if (error !== undefined) throw error;
      return {};
    },
  };
  return { client, sent };
}

const named = (name: string) => Object.assign(new Error(name), { name });

describe("CloudWatchAuditWriter", () => {
  it("creates the stream once and sends buffered entries to the audit log group", async () => {
    const { client, sent } = fakeClient();
    const writer = new CloudWatchAuditWriter(client, "/safebrowse/dev/audit", "s1", () => {}, () => 1000);
    writer.write('{"event":"session-created"}');
    await writer.flush();
    writer.write('{"event":"session-terminated"}');
    await writer.flush();

    expect(sent.filter((c) => c instanceof CreateLogStreamCommand)).toHaveLength(1);
    const puts = sent.filter((c) => c instanceof PutLogEventsCommand) as PutLogEventsCommand[];
    expect(puts).toHaveLength(2);
    expect(puts[0]!.input).toEqual({
      logGroupName: "/safebrowse/dev/audit",
      logStreamName: "s1",
      logEvents: [{ timestamp: 1000, message: '{"event":"session-created"}' }],
    });
  });

  it("treats an existing stream as ready", async () => {
    const { client, sent } = fakeClient((c) =>
      c instanceof CreateLogStreamCommand ? named("ResourceAlreadyExistsException") : undefined,
    );
    const writer = new CloudWatchAuditWriter(client, "g", "s", () => {});
    writer.write("x");
    await writer.flush();
    expect(sent.some((c) => c instanceof PutLogEventsCommand)).toBe(true);
  });

  it("falls back to stdout with an audit-failure line when the log group cannot be written", async () => {
    const { client } = fakeClient((c) =>
      c instanceof PutLogEventsCommand ? named("AccessDeniedException") : undefined,
    );
    const lines: string[] = [];
    const writer = new CloudWatchAuditWriter(client, "g", "s", (l) => lines.push(l));
    writer.write('{"event":"session-created"}');
    await expect(writer.flush()).resolves.toBeUndefined();

    expect(lines[0]).toBe('{"event":"session-created"}');
    expect(JSON.parse(lines[1]!)).toMatchObject({
      event: "audit-failure",
      errorName: "AccessDeniedException",
      entries: 1,
    });
  });

  it("falls back to stdout without throwing when the send throws TimeoutError", async () => {
    const { client } = fakeClient((c) =>
      c instanceof PutLogEventsCommand ? named("TimeoutError") : undefined,
    );
    const lines: string[] = [];
    const writer = new CloudWatchAuditWriter(client, "g", "s", (l) => lines.push(l));
    writer.write('{"event":"session-failed"}');
    await expect(writer.flush()).resolves.toBeUndefined();

    expect(lines[0]).toBe('{"event":"session-failed"}');
    expect(JSON.parse(lines[1]!)).toMatchObject({ event: "audit-failure", errorName: "TimeoutError", entries: 1 });
  });

  it("falls back to stdout when the send hangs past the flush deadline", async () => {
    vi.useFakeTimers();
    try {
      const client: LogsClient = {
        send: (cmd) => (cmd instanceof PutLogEventsCommand ? new Promise(() => {}) : Promise.resolve({})),
      };
      const lines: string[] = [];
      const writer = new CloudWatchAuditWriter(client, "g", "s", (l) => lines.push(l), Date.now, 50);
      writer.write('{"event":"session-connected"}');
      const flushed = writer.flush();
      await vi.advanceTimersByTimeAsync(50);
      await expect(flushed).resolves.toBeUndefined();

      expect(lines[0]).toBe('{"event":"session-connected"}');
      expect(JSON.parse(lines[1]!)).toMatchObject({ event: "audit-failure", errorName: "TimeoutError", entries: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes events rejected in the PutLogEvents response to stdout", async () => {
    const client: LogsClient = {
      send: async (cmd) =>
        cmd instanceof PutLogEventsCommand
          ? { rejectedLogEventsInfo: { tooOldLogEventEndIndex: 1, tooNewLogEventStartIndex: 2 } }
          : {},
    };
    const lines: string[] = [];
    const writer = new CloudWatchAuditWriter(client, "g", "s", (l) => lines.push(l));
    writer.write("a");
    writer.write("b");
    writer.write("c");
    await expect(writer.flush()).resolves.toBeUndefined();

    expect(lines.slice(0, 2)).toEqual(["a", "c"]);
    expect(JSON.parse(lines[2]!)).toMatchObject({ event: "audit-failure", errorName: "RejectedLogEvents", entries: 2 });
  });

  it("writes nothing to stdout when the response reports no rejected events", async () => {
    const lines: string[] = [];
    const writer = new CloudWatchAuditWriter(fakeClient().client, "g", "s", (l) => lines.push(l));
    writer.write("a");
    await writer.flush();
    expect(lines).toEqual([]);
  });

  it("does nothing when no entry is buffered", async () => {
    const { client, sent } = fakeClient();
    await new CloudWatchAuditWriter(client, "g", "s").flush();
    expect(sent).toHaveLength(0);
  });
});

describe("auditLogStreamName", () => {
  it("is date-prefixed and strips characters CloudWatch Logs rejects", () => {
    const name = auditLogStreamName("fn:with*chars", new Date("2026-12-07T00:00:00Z"));
    expect(name).toMatch(/^2026\/12\/07\/fn_with_chars\/[0-9a-f-]{36}$/);
  });
});

describe("rejectedIndexes", () => {
  it("applies the documented inclusive/exclusive bounds", () => {
    expect(rejectedIndexes(undefined, 3)).toEqual([]);
    expect(rejectedIndexes({}, 3)).toEqual([]);
    expect(rejectedIndexes({ tooOldLogEventEndIndex: 2 }, 4)).toEqual([0, 1]);
    expect(rejectedIndexes({ tooNewLogEventStartIndex: 2 }, 4)).toEqual([2, 3]);
    expect(rejectedIndexes({ expiredLogEventEndIndex: 0 }, 4)).toEqual([0]);
  });
});

describe("AUDIT_CLIENT_CONFIG", () => {
  it("bounds each audit request and retries at most once", () => {
    expect(AUDIT_CLIENT_CONFIG).toEqual({
      maxAttempts: 2,
      requestHandler: { connectionTimeout: 1_000, requestTimeout: 2_000, throwOnRequestTimeout: true },
    });
  });
});
