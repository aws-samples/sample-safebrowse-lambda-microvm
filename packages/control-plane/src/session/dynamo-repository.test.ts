// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Unit tests for the DynamoDB-backed Session repository.
 *
 * These run against {@link FakeDynamoDocumentClient} — a compact, stateful
 * in-memory stand-in for the DynamoDB document client that honors the specific
 * `ConditionExpression`s / `UpdateExpression`s the repository emits (conditional
 * puts, transactions, conditional increments). This verifies the repository's
 * conditional writes end-to-end without an AWS dependency.
 */
import { describe, expect, it } from "vitest";
import { ERROR_CODES } from "@safebrowse/shared";

import { DynamoDbSessionRepository } from "./dynamo-repository.js";
import { SessionAllocationError } from "./allocator.js";
import { CONDITIONAL_CHECK_FAILED, TRANSACTION_CANCELED } from "./dynamo-client.js";
import type {
  DynamoDocumentClient,
  GetInput,
  PutInput,
  QueryInput,
  TransactWriteItem,
  UpdateInput,
} from "./dynamo-client.js";
import type { MicroVmBinding } from "./allocator.js";
import type { SessionRecord } from "./record.js";
import { SESSION_TTL_SEC } from "@safebrowse/shared";

const PK = "pk";

/** Error whose `name` the repository recognizes as a failed conditional write. */
class ConditionalCheckFailed extends Error {
  constructor(name: string) {
    super(name);
    this.name = name;
  }
}

type Item = Record<string, unknown>;

/** Resolve an attribute placeholder (`#x`) to its real name. */
function resolveName(token: string, names?: Readonly<Record<string, string>>): string {
  return token.startsWith("#") ? (names?.[token] ?? token) : token;
}

/** Resolve an operand token to a concrete value (value placeholder or attribute). */
function resolveOperand(
  token: string,
  item: Item | undefined,
  names?: Readonly<Record<string, string>>,
  values?: Readonly<Record<string, unknown>>,
): unknown {
  if (token.startsWith(":")) {
    return values?.[token];
  }
  return item?.[resolveName(token, names)];
}

/**
 * Split `input` on a top-level `separator` (either a word like `AND`/`OR` or a
 * literal `,`), ignoring separators nested inside parentheses. Returns trimmed,
 * non-empty parts.
 */
function splitTopLevel(input: string, separator: string): string[] {
  // Literal patterns only (the fake evaluator splits on AND / OR / ",").
  const patterns: Record<string, RegExp> = {
    AND: /(\bAND\b|[()])/,
    OR: /(\bOR\b|[()])/,
    ",": /([(),])/,
  };
  const pattern = patterns[separator];
  if (pattern === undefined) throw new Error(`unsupported separator: ${separator}`);
  const tokens = input.split(pattern);
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const raw of tokens) {
    if (raw === "(") {
      depth += 1;
      current += raw;
    } else if (raw === ")") {
      depth -= 1;
      current += raw;
    } else if (depth === 0 && raw === separator) {
      parts.push(current.trim());
      current = "";
    } else {
      current += raw;
    }
  }
  if (current.trim().length > 0) parts.push(current.trim());
  return parts.filter((p) => p.length > 0);
}

/** Evaluate a single atomic condition term. */
function evalAtom(
  atom: string,
  item: Item | undefined,
  names?: Readonly<Record<string, string>>,
  values?: Readonly<Record<string, unknown>>,
): boolean {
  const notExists = /^attribute_not_exists\(([^)]+)\)$/.exec(atom);
  if (notExists) {
    const name = resolveName(notExists[1]!.trim(), names);
    return item === undefined || item[name] === undefined;
  }
  const exists = /^attribute_exists\(([^)]+)\)$/.exec(atom);
  if (exists) {
    const name = resolveName(exists[1]!.trim(), names);
    return item !== undefined && item[name] !== undefined;
  }
  const cmp = /^(\S+)\s*(<>|<|>|=)\s*(\S+)$/.exec(atom);
  if (cmp) {
    const lhs = resolveOperand(cmp[1]!, item, names, values);
    const rhs = resolveOperand(cmp[3]!, item, names, values);
    if (lhs === undefined) return false;
    if (cmp[2] === "=") return lhs === rhs;
    if (cmp[2] === "<>") return lhs !== rhs;
    if (typeof lhs === "number" && typeof rhs === "number") {
      return cmp[2] === "<" ? lhs < rhs : lhs > rhs;
    }
    return false;
  }
  throw new Error(`Unsupported condition atom: ${atom}`);
}

/** Evaluate a condition expression in disjunctive form (OR of AND groups). */
function evalCondition(
  expr: string | undefined,
  item: Item | undefined,
  names?: Readonly<Record<string, string>>,
  values?: Readonly<Record<string, unknown>>,
): boolean {
  if (expr === undefined) return true;
  return splitTopLevel(expr, "OR").some((group) =>
    splitTopLevel(group, "AND").every((atom) => evalAtom(atom.trim(), item, names, values)),
  );
}

/** Apply a `SET ...` update expression to (a copy of) the current item. */
function applyUpdate(
  expr: string,
  item: Item,
  names?: Readonly<Record<string, string>>,
  values?: Readonly<Record<string, unknown>>,
): Item {
  const body = expr.replace(/^SET\s+/i, "");
  const next: Item = { ...item };
  for (const assignment of splitTopLevel(body, ",")) {
    const eq = assignment.indexOf("=");
    const target = resolveName(assignment.slice(0, eq).trim(), names);
    const rhs = assignment.slice(eq + 1).trim();

    const ifNotExists = /^if_not_exists\((\S+),\s*(:\w+)\)\s*\+\s*(:\w+)$/.exec(rhs);
    if (ifNotExists) {
      const base = item[resolveName(ifNotExists[1]!, names)] ?? values?.[ifNotExists[2]!];
      next[target] = (base as number) + (values?.[ifNotExists[3]!] as number);
      continue;
    }
    const arith = /^(\S+)\s*([+-])\s*(:\w+)$/.exec(rhs);
    if (arith) {
      const base = resolveOperand(arith[1]!, item, names, values) as number;
      const delta = values?.[arith[3]!] as number;
      next[target] = arith[2] === "+" ? base + delta : base - delta;
      continue;
    }
    next[target] = resolveOperand(rhs, item, names, values);
  }
  return next;
}

/** Minimal stateful fake of the DynamoDB document client. */
class FakeDynamoDocumentClient implements DynamoDocumentClient {
  private readonly store = new Map<string, Item>();

  put(input: PutInput): Promise<void> {
    const key = String(input.Item[PK]);
    const existing = this.store.get(key);
    if (
      !evalCondition(
        input.ConditionExpression,
        existing,
        input.ExpressionAttributeNames,
        input.ExpressionAttributeValues,
      )
    ) {
      return Promise.reject(new ConditionalCheckFailed(CONDITIONAL_CHECK_FAILED));
    }
    this.store.set(key, { ...input.Item });
    return Promise.resolve();
  }

  update(input: UpdateInput): Promise<Item | undefined> {
    const key = String(input.Key[PK]);
    const existing = this.store.get(key);
    if (
      !evalCondition(
        input.ConditionExpression,
        existing,
        input.ExpressionAttributeNames,
        input.ExpressionAttributeValues,
      )
    ) {
      return Promise.reject(new ConditionalCheckFailed(CONDITIONAL_CHECK_FAILED));
    }
    const base: Item = existing ?? { ...input.Key };
    const updated = applyUpdate(
      input.UpdateExpression,
      base,
      input.ExpressionAttributeNames,
      input.ExpressionAttributeValues,
    );
    this.store.set(key, updated);
    return Promise.resolve({ ...updated });
  }

  get(input: GetInput): Promise<Item | undefined> {
    const item = this.store.get(String(input.Key[PK]));
    return Promise.resolve(item === undefined ? undefined : { ...item });
  }

  query(input: QueryInput): Promise<Item[]> {
    // Minimal GSI stand-in: `#uid = :uid` over the userId attribute.
    const userId = input.ExpressionAttributeValues?.[":uid"];
    return Promise.resolve(
      [...this.store.values()].filter((item) => item["userId"] === userId).map((item) => ({ ...item })),
    );
  }

  transactWrite(items: readonly TransactWriteItem[]): Promise<void> {
    // Evaluate every guard against the pre-transaction state first (atomicity).
    for (const entry of items) {
      if ("Put" in entry) {
        const key = String(entry.Put.Item[PK]);
        if (
          !evalCondition(
            entry.Put.ConditionExpression,
            this.store.get(key),
            entry.Put.ExpressionAttributeNames,
            entry.Put.ExpressionAttributeValues,
          )
        ) {
          return Promise.reject(new ConditionalCheckFailed(TRANSACTION_CANCELED));
        }
      } else {
        const key = String(entry.Update.Key[PK]);
        if (
          !evalCondition(
            entry.Update.ConditionExpression,
            this.store.get(key),
            entry.Update.ExpressionAttributeNames,
            entry.Update.ExpressionAttributeValues,
          )
        ) {
          return Promise.reject(new ConditionalCheckFailed(TRANSACTION_CANCELED));
        }
      }
    }
    // All guards held → apply.
    for (const entry of items) {
      if ("Put" in entry) {
        this.store.set(String(entry.Put.Item[PK]), { ...entry.Put.Item });
      } else {
        const key = String(entry.Update.Key[PK]);
        const base: Item = this.store.get(key) ?? { ...entry.Update.Key };
        this.store.set(
          key,
          applyUpdate(
            entry.Update.UpdateExpression,
            base,
            entry.Update.ExpressionAttributeNames,
            entry.Update.ExpressionAttributeValues,
          ),
        );
      }
    }
    return Promise.resolve();
  }

  /** Test helper: raw item access by pk. */
  peek(pk: string): Item | undefined {
    return this.store.get(pk);
  }

  /** Test helper: simulate a DynamoDB TTL deletion. */
  remove(pk: string): void {
    this.store.delete(pk);
  }
}

function newRepo(
  overrides: Partial<{
    perUserSessionCap: number;
    now: () => Date;
    userIdIndexName: string;
    onSessionExpired: (record: SessionRecord) => void;
  }> = {},
): {
  repo: DynamoDbSessionRepository;
  client: FakeDynamoDocumentClient;
} {
  const client = new FakeDynamoDocumentClient();
  let counter = 0;
  const repo = new DynamoDbSessionRepository({
    client,
    tableName: "safebrowse-sessions",
    idGenerator: () => `session-${(counter += 1)}`,
    ...overrides,
  });
  return { repo, client };
}

function binding(overrides: Partial<MicroVmBinding> = {}): MicroVmBinding {
  return {
    microVmId: "mvm-1",
    microVmEndpoint: "https://mvm-1.example",
    authTokenRef: "auth-ref-1",
    ...overrides,
  };
}

describe("DynamoDbSessionRepository", () => {
  it("creates a record via a conditional put and writes the TTL attribute (Req 1.1, 7.2)", async () => {
    const createdAt = new Date("2024-02-01T00:00:00.000Z");
    const { repo, client } = newRepo({ now: () => createdAt });

    const record = await repo.createSession({ userId: "user-a" });

    expect(record.status).toBe("PROVISIONING");
    const stored = client.peek(`SESSION#${record.sessionId}`);
    expect(stored).toBeDefined();
    // The TTL attribute (default `ttl`) holds expiresAt (epoch seconds).
    expect(stored?.["ttl"]).toBe(record.expiresAt);
    // Null fields are omitted so attribute_not_exists guards hold until set.
    expect(stored?.["microVmId"]).toBeUndefined();
    // The per-user counter was incremented.
    expect(client.peek("USER#user-a")?.["activeSessions"]).toBe(1);
  });

  it("persists launchRegion on create and round-trips through getSession", async () => {
    const { repo } = newRepo();
    const created = await repo.createSession({
      userId: "user-a",
      launchRegion: "ap-northeast-1",
    });
    expect(created.launchRegion).toBe("ap-northeast-1");
    const fetched = await repo.getSession(created.sessionId);
    expect(fetched).toEqual(created);
    expect(await repo.getSession("missing")).toBeUndefined();
  });

  it("round-trips a stored record through getSession", async () => {
    const { repo } = newRepo();
    const created = await repo.createSession({ userId: "user-a" });
    const fetched = await repo.getSession(created.sessionId);
    expect(fetched).toEqual(created);
    expect(await repo.getSession("missing")).toBeUndefined();
  });

  it("enforces the per-user cap via the conditional counter (Req 1.8)", async () => {
    const { repo } = newRepo({ perUserSessionCap: 2 });
    await repo.createSession({ userId: "user-a" });
    await repo.createSession({ userId: "user-a" });

    await expect(repo.createSession({ userId: "user-a" })).rejects.toMatchObject({
      errorCode: ERROR_CODES.CONCURRENT_SESSION_LIMIT,
    });
    // Other users unaffected.
    await expect(repo.createSession({ userId: "user-b" })).resolves.toBeDefined();
  });

  it("releases the per-user cap when provisioning fails", async () => {
    const { repo, client } = newRepo({ perUserSessionCap: 1 });
    const failed = await repo.createSession({ userId: "user-a" });

    await repo.failSession(failed.sessionId);

    expect(client.peek("USER#user-a")?.["activeSessions"]).toBe(0);
    await expect(repo.createSession({ userId: "user-a" })).resolves.toBeDefined();
  });

  it("reports a sessionId collision distinctly from the cap", async () => {
    const { repo } = newRepo();
    // Force the generator to always return the same id → second create collides.
    const client = new FakeDynamoDocumentClient();
    const collidingRepo = new DynamoDbSessionRepository({
      client,
      tableName: "t",
      idGenerator: () => "dup",
    });
    await collidingRepo.createSession({ userId: "user-a" });
    await expect(collidingRepo.createSession({ userId: "user-b" })).rejects.toMatchObject({
      kind: "SESSION_ID_COLLISION",
    });
    // (repo unused sanity) ensure independent instance still works
    await expect(repo.createSession({ userId: "z" })).resolves.toBeDefined();
  });

  it("binds one MicroVM per session and blocks a second bind (Req 1.2/1.5)", async () => {
    const { repo, client } = newRepo();
    const { sessionId } = await repo.createSession({ userId: "user-a" });

    const bound = await repo.bindMicroVm(sessionId, binding());
    expect(bound.microVmId).toBe("mvm-1");
    expect(client.peek(`SESSION#${sessionId}`)?.["microVmId"]).toBe("mvm-1");
    // Reservation items were written.
    expect(client.peek("MVM#mvm-1")).toBeDefined();
    expect(client.peek("STG#mvm-1")).toBeDefined();

    await expect(
      repo.bindMicroVm(sessionId, binding({ microVmId: "mvm-2" })),
    ).rejects.toMatchObject({ kind: "MICROVM_ALREADY_BOUND" });
  });

  it("never reuses a microVmId or storage id across sessions (Req 6.2/6.6)", async () => {
    const { repo } = newRepo();
    const a = await repo.createSession({ userId: "user-a" });
    const b = await repo.createSession({ userId: "user-b" });
    await repo.bindMicroVm(a.sessionId, binding({ microVmId: "mvm-x", ephemeralStorageId: "stg-x" }));

    await expect(
      repo.bindMicroVm(b.sessionId, binding({ microVmId: "mvm-x", ephemeralStorageId: "stg-y" })),
    ).rejects.toMatchObject({ kind: "MICROVM_REUSE" });

    await expect(
      repo.bindMicroVm(b.sessionId, binding({ microVmId: "mvm-z", ephemeralStorageId: "stg-x" })),
    ).rejects.toMatchObject({ kind: "STORAGE_REUSE" });
  });

  it("rejects binding an unknown or non-provisioning session", async () => {
    const { repo } = newRepo();
    await expect(repo.bindMicroVm("missing", binding())).rejects.toMatchObject({
      kind: "SESSION_NOT_FOUND",
    });
  });

  it("enforces the single-connection limit and frees it on close (Req 3.5/3.6)", async () => {
    const { repo } = newRepo();
    const { sessionId } = await repo.createSession({ userId: "user-a" });

    const opened = await repo.openConnection(sessionId);
    expect(opened.activeConnections).toBe(1);

    await expect(repo.openConnection(sessionId)).rejects.toMatchObject({
      errorCode: ERROR_CODES.CONNECTION_LIMIT,
    });

    const closed = await repo.closeConnection(sessionId);
    expect(closed.activeConnections).toBe(0);
    await expect(repo.openConnection(sessionId)).resolves.toMatchObject({ activeConnections: 1 });
  });

  it("open on a missing session throws SESSION_NOT_FOUND; close is idempotent at zero", async () => {
    const { repo } = newRepo();
    const { sessionId } = await repo.createSession({ userId: "user-a" });

    await expect(repo.openConnection("missing")).rejects.toBeInstanceOf(SessionAllocationError);

    const stillZero = await repo.closeConnection(sessionId);
    expect(stillZero.activeConnections).toBe(0);
  });
});

describe("DynamoDbSessionRepository: capacity held by expired sessions", () => {
  const start = new Date("2024-02-01T00:00:00.000Z");
  const afterTtl = new Date(start.getTime() + (SESSION_TTL_SEC + 1) * 1000);

  function clockedRepo(extra: Partial<{ userIdIndexName: string; onSessionExpired: (r: SessionRecord) => void }> = {}) {
    let now = start;
    const { repo, client } = newRepo({ perUserSessionCap: 1, now: () => now, ...extra });
    return { repo, client, advance: (to: Date) => (now = to) };
  }

  it("stores the newest session's expiry as the counter TTL", async () => {
    const { repo, client } = clockedRepo();
    const record = await repo.createSession({ userId: "user-a" });
    expect(client.peek("USER#user-a")?.["ttl"]).toBe(record.expiresAt);
  });

  it("still refuses a create while the counted session is live", async () => {
    const { repo } = clockedRepo({ userIdIndexName: "userId-index" });
    await repo.createSession({ userId: "user-a" });
    await expect(repo.createSession({ userId: "user-a" })).rejects.toMatchObject({
      errorCode: ERROR_CODES.CONCURRENT_SESSION_LIMIT,
    });
  });

  it("terminates an expired, never-deleted session and frees its slot", async () => {
    const expired: SessionRecord[] = [];
    const { repo, client, advance } = clockedRepo({
      userIdIndexName: "userId-index",
      onSessionExpired: (r) => expired.push(r),
    });
    const old = await repo.createSession({ userId: "user-a" });
    advance(afterTtl);

    const fresh = await repo.createSession({ userId: "user-a" });

    expect(fresh.sessionId).not.toBe(old.sessionId);
    const stored = await repo.getSession(old.sessionId);
    expect(stored?.status).toBe("TERMINATED");
    expect(stored?.terminationReason).toBe("session-TTL-expiry");
    expect(expired.map((r) => r.sessionId)).toEqual([old.sessionId]);
    expect(client.peek("USER#user-a")?.["activeSessions"]).toBe(1);
  });

  it("resets the counter when the expired record was already deleted by TTL", async () => {
    const { repo, client, advance } = clockedRepo();
    const old = await repo.createSession({ userId: "user-a" });
    client.remove(`SESSION#${old.sessionId}`);
    advance(afterTtl);

    await expect(repo.createSession({ userId: "user-a" })).resolves.toBeDefined();
    expect(client.peek("USER#user-a")?.["activeSessions"]).toBe(1);
  });

  it("completes termination even when the counter was already released", async () => {
    const { repo, client } = clockedRepo();
    const record = await repo.createSession({ userId: "user-a" });
    client.remove("USER#user-a");
    await repo.terminateSession(record.sessionId, { reason: "user-initiated" });

    const completed = await repo.completeTermination(record.sessionId);

    expect(completed.status).toBe("TERMINATED");
  });
});
