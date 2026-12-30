// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Unit tests for the CloudWatch-style structured-JSON audit sink (task 10.5).
 *
 * Verifies that create / connect / terminate / failure events emit valid
 * structured-JSON log lines through the injected writer (Req 10.1–10.4), that a
 * writer failure surfaces the `audit-failure` indication via the emitter
 * (Req 10.6), and that the serialized lines carry no field capable of holding
 * Rendered_Output or keystroke content (Req 10.5).
 */
import { describe, expect, it, vi } from "vitest";

import type { AuditEntry } from "./audit.js";
import {
  StructuredJsonAuditSink,
  createStructuredJsonAuditEmitter,
  serializeAuditEntry,
  stdoutLogLineWriter,
} from "./audit-sink.js";

/** A fixed clock returning a known instant for deterministic timestamps. */
const FIXED_MS = Date.UTC(2024, 0, 2, 3, 4, 5);
const fixedNow = (): number => FIXED_MS;

describe("serializeAuditEntry", () => {
  it("serializes an entry to a single-line JSON string with no newlines", () => {
    const entry: AuditEntry = {
      event: "session-created",
      sessionId: "sess-1",
      userId: "user-1",
      timestamp: new Date(FIXED_MS).toISOString(),
    };
    const line = serializeAuditEntry(entry);
    expect(line).not.toContain("\n");
    expect(JSON.parse(line)).toEqual(entry);
  });
});

describe("StructuredJsonAuditSink", () => {
  it("writes one structured-JSON line per entry through the injected writer", () => {
    const lines: string[] = [];
    const sink = new StructuredJsonAuditSink({ write: (line) => lines.push(line) });

    const entry: AuditEntry = {
      event: "session-connected",
      sessionId: "sess-2",
      timestamp: new Date(FIXED_MS).toISOString(),
    };
    sink.write(entry);

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toEqual(entry);
  });

  it("propagates a writer failure so the emitter can signal audit-failure", () => {
    const sink = new StructuredJsonAuditSink({
      write: () => {
        throw new Error("cloudwatch unavailable");
      },
    });
    expect(() =>
      sink.write({
        event: "session-connected",
        sessionId: "sess-3",
        timestamp: new Date(FIXED_MS).toISOString(),
      }),
    ).toThrow();
  });

  it("defaults to the stdout writer when none is provided", () => {
    const spy = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      const sink = new StructuredJsonAuditSink();
      sink.write({
        event: "session-connected",
        sessionId: "sess-4",
        timestamp: new Date(FIXED_MS).toISOString(),
      });
      expect(spy).toHaveBeenCalledTimes(1);
      const written = spy.mock.calls[0]?.[0] as string;
      expect(written.endsWith("\n")).toBe(true);
      expect(JSON.parse(written.trimEnd())).toMatchObject({ event: "session-connected" });
    } finally {
      spy.mockRestore();
    }
  });
});

describe("createStructuredJsonAuditEmitter", () => {
  it("emits session-access-denied with the caller, session and action", () => {
    const lines: string[] = [];
    const emitter = createStructuredJsonAuditEmitter({ now: fixedNow, write: (line) => lines.push(line) });

    const denied = emitter.emitSessionAccessDenied({
      sessionId: "s",
      userId: "intruder",
      action: "delete-session",
    });

    expect(denied.ok).toBe(true);
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      {
        event: "session-access-denied",
        sessionId: "s",
        userId: "intruder",
        action: "delete-session",
        timestamp: new Date(FIXED_MS).toISOString(),
      },
    ]);
  });

  it("emits structured JSON for create, terminate, and failure events", () => {
    const lines: string[] = [];
    const emitter = createStructuredJsonAuditEmitter({
      now: fixedNow,
      write: (line) => lines.push(line),
    });

    const created = emitter.emitSessionCreated({ sessionId: "s", userId: "u" });
    const terminated = emitter.emitSessionTerminated({
      sessionId: "s",
      terminationReason: "idle-timeout",
    });
    const failed = emitter.emitSessionFailure({ sessionId: "s", failureReason: "PROVISION_TIMEOUT" });

    expect(created.ok).toBe(true);
    expect(terminated.ok).toBe(true);
    expect(failed.ok).toBe(true);
    expect(lines).toHaveLength(3);

    const events = lines.map((line) => JSON.parse(line));
    expect(events.map((e) => e.event)).toEqual([
      "session-created",
      "session-terminated",
      "session-failure",
    ]);
    // UTC ISO-8601 timestamps from the injected clock (Req 10.1–10.4).
    for (const event of events) {
      expect(event.timestamp).toBe(new Date(FIXED_MS).toISOString());
      expect(event.sessionId).toBe("s");
    }
  });

  it("surfaces the audit-failure indication when the writer fails (Req 10.6)", () => {
    const emitter = createStructuredJsonAuditEmitter({
      now: fixedNow,
      write: () => {
        throw new Error("write rejected");
      },
    });

    const result = emitter.emitSessionCreated({ sessionId: "sess-x", userId: "user-x" });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.event).toBe("audit-failure");
      expect(result.failure.sessionId).toBe("sess-x");
      expect(result.failure.failedEvent).toBe("session-created");
      expect(result.error.errorCode).toBe("AUDIT_FAILURE");
    }
  });

  it("emitted lines carry no rendered-output or keystroke fields (Req 10.5)", () => {
    const lines: string[] = [];
    const emitter = createStructuredJsonAuditEmitter({
      now: fixedNow,
      write: (line) => lines.push(line),
    });
    emitter.emitSessionCreated({ sessionId: "s", userId: "u" });

    const parsed = JSON.parse(lines[0] as string) as Record<string, unknown>;
    const allowed = new Set(["event", "sessionId", "userId", "timestamp"]);
    for (const key of Object.keys(parsed)) {
      expect(allowed.has(key)).toBe(true);
    }
  });
});

describe("stdoutLogLineWriter", () => {
  it("appends a trailing newline for one-event-per-line ingestion", () => {
    const spy = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      stdoutLogLineWriter('{"event":"session-connected"}');
      expect(spy).toHaveBeenCalledWith('{"event":"session-connected"}\n');
    } finally {
      spy.mockRestore();
    }
  });
});
