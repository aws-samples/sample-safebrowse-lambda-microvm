// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Session record repository contract + an in-memory implementation.
 *
 * The repository is the persistence seam for the Session record (design.md →
 * "Data Models" → "Session record (DynamoDB)"). It exposes the invariant-bearing
 * writes the design says are "enforced by conditional writes", so both the
 * DynamoDB-backed implementation ({@link ../session/dynamo-repository.ts}) and
 * this in-memory one uphold the same guarantees:
 *
 *   1. **Unique `sessionId`** on create (Req 1.1) — DynamoDB uses
 *      `attribute_not_exists(sessionId)`; the in-memory allocator guards its map.
 *   2. **Per-user cap** on create (Req 1.8) — at most `PER_USER_SESSION_CAP`
 *      non-terminal Sessions per `userId`, rejected with `CONCURRENT_SESSION_LIMIT`.
 *   3. **One MicroVM per Session** on bind (Req 1.2 / 1.5 / 9.1) — a Session is
 *      bound to exactly one `microVmId`.
 *   4. **No reuse across Sessions** on bind (Req 6.2 / 6.6) — a `microVmId` /
 *      ephemeral-storage id is never bound to two Sessions.
 *   5. **`activeConnections ≤ connectionLimit` (= 1)** on connection open
 *      (Req 3.5 / 3.6) — a second concurrent connection is rejected.
 *
 * plus the `expiresAt` / `ttl` TTL attribute written at create (Req 7.2).
 *
 * This in-memory implementation **wraps {@link InMemorySessionAllocator}**, which
 * already models invariants 1–4 (and the global capacity cap), and layers the
 * mutable `activeConnections` counter (invariant 5) on top as an overlay so the
 * allocator's immutable-snapshot records are never edited in place. It is the
 * pure-logic model the DynamoDB repository mirrors, and backs the tests.
 */
import { ERROR_CODES, SafeBrowseError } from "@safebrowse/shared";

import {
  InMemorySessionAllocator,
  SessionAllocationError,
} from "./allocator.js";
import type {
  CreateSessionInput,
  MicroVmBinding,
  SessionAllocatorOptions,
} from "./allocator.js";
import { invalidateSessionAccess } from "./invalidation.js";
import type { SessionRecord, TerminationReason } from "./record.js";

/** Fields persisted when a Session's provisioning succeeds (PROVISIONING → ACTIVE). */
export interface ActivateSessionInput {
  /**
   * SHA-256 hash of the issued `Session_Token` to persist on the record
   * (`sessionTokenHash`) so the Gateway can validate the token↔session binding
   * on connect (Req 2.3 / 2.4). The raw token is never stored.
   */
  readonly sessionTokenHash: string;
}

/** Fields for a caller/lifecycle-initiated termination transition. */
export interface TerminateSessionInput {
  /**
   * Why the Session is terminating (Req 10.3). The first-recorded reason is
   * preserved across idempotent re-termination (see {@link invalidateSessionAccess}).
   */
  readonly reason: TerminationReason;
}

/**
 * Persistence contract for Session records. All operations are async to match
 * the DynamoDB-backed implementation; the in-memory one resolves synchronously.
 *
 * Invariant violations surface as either a {@link SessionAllocationError} (the
 * internal conditional-write guard failures: id collision, wrong status, already
 * bound, reuse) or a {@link SafeBrowseError} carrying a registry error code (the
 * user-facing capacity / connection limits).
 */
export interface SessionRepository {
  /**
   * Create a new `PROVISIONING` Session record with a unique `sessionId`
   * (Req 1.1) and the `expiresAt` / `ttl` TTL attribute (Req 7.2). Enforces the
   * per-user cap first (Req 1.8): if the caller already holds the maximum number
   * of non-terminal Sessions the create is rejected with `CONCURRENT_SESSION_LIMIT`
   * and nothing is written.
   *
   * @throws {SafeBrowseError} `CONCURRENT_SESSION_LIMIT` (Req 1.8) — and, for the
   *   DynamoDB implementation, `CAPACITY_LIMIT` is enforced by the allocator/global cap.
   */
  createSession(input: CreateSessionInput): Promise<SessionRecord>;

  /**
   * Bind exactly one MicroVM (and its ephemeral storage) to a `PROVISIONING`
   * Session (Req 1.2 / 1.5 / 9.1), refusing reuse of a `microVmId` /
   * ephemeral-storage id already bound to another Session (Req 6.2 / 6.6). The
   * write commits only if every guard holds.
   *
   * @throws {SessionAllocationError} `SESSION_NOT_FOUND` | `INVALID_STATUS` |
   *   `MICROVM_ALREADY_BOUND` | `MICROVM_REUSE` | `STORAGE_REUSE`.
   */
  bindMicroVm(sessionId: string, binding: MicroVmBinding): Promise<SessionRecord>;

  /** Fetch a Session record by id, or `undefined` if none exists. */
  getSession(sessionId: string): Promise<SessionRecord | undefined>;

  /**
   * Open (count) a User_Client connection, enforcing the single-connection limit
   * `activeConnections < connectionLimit` (= 1) via a conditional increment
   * (Req 3.5 / 3.6). Returns the updated record with the incremented count.
   *
   * @throws {SessionAllocationError} `SESSION_NOT_FOUND` — no such Session.
   * @throws {SafeBrowseError} `CONNECTION_LIMIT` — a connection is already active
   *   for the Session (Req 3.6).
   */
  openConnection(sessionId: string): Promise<SessionRecord>;

  /**
   * Release a previously-opened connection, decrementing `activeConnections`
   * (floored at 0) so the slot frees up. Idempotent at zero.
   *
   * @throws {SessionAllocationError} `SESSION_NOT_FOUND` — no such Session.
   */
  closeConnection(sessionId: string): Promise<SessionRecord>;

  /**
   * Commit a successful provisioning outcome: transition a `PROVISIONING`
   * Session to `ACTIVE` and persist the issued token's hash (Req 1.4 / 2.3).
   * The write is guarded so it only applies while the Session is still
   * `PROVISIONING`.
   *
   * @throws {SessionAllocationError} `SESSION_NOT_FOUND` — no such Session;
   *   `INVALID_STATUS` — the Session is not `PROVISIONING`.
   */
  activateSession(
    sessionId: string,
    input: ActivateSessionInput,
  ): Promise<SessionRecord>;

  /**
   * Persist a session token hash while the Session is still `PROVISIONING`, so
   * the MicroVM can attach to the serverless relay before activation completes.
   */
  setSessionTokenHash(sessionId: string, sessionTokenHash: string): Promise<SessionRecord>;

  /**
   * Replace the stored token hash for a connectable Session.
   */
  rotateSessionTokenHash(
    sessionId: string,
    sessionTokenHash: string,
  ): Promise<SessionRecord>;

  /**
   * Persist the KVS signaling channel created for a Session's WebRTC media plane.
   */
  setKvsChannel(
    sessionId: string,
    binding: { readonly channelArn: string; readonly channelName: string; readonly region: string },
  ): Promise<SessionRecord>;

  /**
   * Commit a failed provisioning outcome: transition a Session to `FAILED`
   * (stamping `terminatedAt`) — used when a MicroVM cannot be allocated in time
   * (Req 1.6) or the Browser_Runtime does not become ready in time (Req 1.7).
   * Idempotent when the Session is already terminal.
   *
   * @throws {SessionAllocationError} `SESSION_NOT_FOUND` — no such Session.
   */
  failSession(sessionId: string): Promise<SessionRecord>;

  /**
   * Begin termination of a Session at a caller/lifecycle request (e.g. an
   * explicit `DELETE /sessions/{id}`, Req 7.3): transition a still-live Session
   * to `TERMINATING`, tombstone the stored `sessionTokenHash`, and record the
   * termination reason — the same atomic invalidation {@link invalidateSessionAccess}
   * models (Req 7.4). This is what makes every subsequent connect fail the
   * token↔session binding check. Already-terminal / already-terminating Sessions
   * are returned unchanged (idempotent; the first-recorded reason wins).
   *
   * @throws {SessionAllocationError} `SESSION_NOT_FOUND` — no such Session.
   */
  terminateSession(
    sessionId: string,
    input: TerminateSessionInput,
  ): Promise<SessionRecord>;

  /**
   * Complete termination once MicroVM + ephemeral-storage destruction has
   * succeeded: transition a `TERMINATING` (or any still-live) Session to
   * `TERMINATED`, stamp `terminatedAt`, and **release its capacity back to the
   * available pool** by decrementing the per-user active-session count
   * (Req 9.2 / 8.2). This is the terminal write the lifecycle coordinator
   * (task 10.4) issues after a successful `terminate-microvm`, and it is what
   * frees the caller's per-user slot (Req 1.8) and the global capacity slot
   * (Req 9.3) for a subsequent Session. Already-terminal Sessions are returned
   * unchanged (idempotent; capacity is released exactly once).
   *
   * @throws {SessionAllocationError} `SESSION_NOT_FOUND` — no such Session.
   */
  completeTermination(sessionId: string): Promise<SessionRecord>;
}

/** Options for {@link InMemorySessionRepository}; forwarded to the wrapped allocator. */
export type InMemorySessionRepositoryOptions = SessionAllocatorOptions;

/**
 * In-memory {@link SessionRepository} backed by an {@link InMemorySessionAllocator}.
 *
 * Creation, binding, and the per-user / global capacity and no-reuse invariants
 * are delegated to the allocator (which owns the authoritative record map).
 * `activeConnections` is the one mutable field the allocator does not manage, so
 * it is tracked here as an overlay keyed by `sessionId` and merged onto the
 * allocator's snapshots — keeping records immutable and capacity accounting
 * (which counts by status, not connections) consistent.
 */
export class InMemorySessionRepository implements SessionRepository {
  private readonly allocator: InMemorySessionAllocator;
  /** sessionId → current active-connection count (overlay over the allocator's snapshot). */
  private readonly connections = new Map<string, number>();

  constructor(options: InMemorySessionRepositoryOptions = {}) {
    this.allocator = new InMemorySessionAllocator(options);
  }

  // Methods are `async` so the wrapped allocator's synchronous guard failures
  // surface as promise rejections (matching the DynamoDB implementation).

  async createSession(input: CreateSessionInput): Promise<SessionRecord> {
    const record = this.allocator.createSession(input);
    this.connections.set(record.sessionId, 0);
    return this.withConnections(record);
  }

  async bindMicroVm(sessionId: string, binding: MicroVmBinding): Promise<SessionRecord> {
    const record = this.allocator.bindMicroVm(sessionId, binding);
    return this.withConnections(record);
  }

  async getSession(sessionId: string): Promise<SessionRecord | undefined> {
    const record = this.allocator.getSession(sessionId);
    return record === undefined ? undefined : this.withConnections(record);
  }

  async openConnection(sessionId: string): Promise<SessionRecord> {
    const record = this.requireSession(sessionId);
    const current = this.connections.get(sessionId) ?? record.activeConnections;
    // Conditional increment guard: mirror `activeConnections < connectionLimit`.
    if (current >= record.connectionLimit) {
      throw new SafeBrowseError(
        ERROR_CODES.CONNECTION_LIMIT,
        `Session ${sessionId} already has an active connection (limit ${record.connectionLimit})`,
        { sessionId, activeConnections: current, connectionLimit: record.connectionLimit },
      );
    }
    this.connections.set(sessionId, current + 1);
    return this.withConnections(record);
  }

  async closeConnection(sessionId: string): Promise<SessionRecord> {
    const record = this.requireSession(sessionId);
    const current = this.connections.get(sessionId) ?? record.activeConnections;
    this.connections.set(sessionId, Math.max(0, current - 1));
    return this.withConnections(record);
  }

  async activateSession(
    sessionId: string,
    input: ActivateSessionInput,
  ): Promise<SessionRecord> {
    const record = this.requireSession(sessionId);
    // Conditional guard: mirror `#status = PROVISIONING` on the persisted write.
    if (record.status !== "PROVISIONING") {
      throw new SessionAllocationError(
        "INVALID_STATUS",
        `Cannot activate a Session in status ${record.status}`,
      );
    }
    const updated = this.allocator.applyLifecycleUpdate(sessionId, {
      status: "ACTIVE",
      sessionTokenHash: input.sessionTokenHash,
    });
    return this.withConnections(updated);
  }

  async setSessionTokenHash(
    sessionId: string,
    sessionTokenHash: string,
  ): Promise<SessionRecord> {
    const record = this.requireSession(sessionId);
    if (record.status !== "PROVISIONING") {
      throw new SessionAllocationError(
        "INVALID_STATUS",
        `Cannot set token hash for Session in status ${record.status}`,
      );
    }
    const updated = this.allocator.applyLifecycleUpdate(sessionId, {
      sessionTokenHash,
    });
    return this.withConnections(updated);
  }

  async rotateSessionTokenHash(
    sessionId: string,
    sessionTokenHash: string,
  ): Promise<SessionRecord> {
    const record = this.requireSession(sessionId);
    if (record.status !== "ACTIVE" && record.status !== "IDLE_SUSPENDED") {
      throw new SessionAllocationError(
        "INVALID_STATUS",
        `Cannot rotate token hash for Session in status ${record.status}`,
      );
    }
    const updated = this.allocator.applyLifecycleUpdate(sessionId, {
      sessionTokenHash,
    });
    return this.withConnections(updated);
  }

  async setKvsChannel(
    sessionId: string,
    binding: { readonly channelArn: string; readonly channelName: string; readonly region: string },
  ): Promise<SessionRecord> {
    this.requireSession(sessionId);
    const updated = this.allocator.applyLifecycleUpdate(sessionId, {
      kvsChannelArn: binding.channelArn,
      kvsChannelName: binding.channelName,
      kvsRegion: binding.region,
    });
    return this.withConnections(updated);
  }

  async failSession(sessionId: string): Promise<SessionRecord> {
    const record = this.requireSession(sessionId);
    // Idempotent: an already-terminal Session keeps its outcome.
    if (record.status === "TERMINATED" || record.status === "FAILED") {
      return this.withConnections(record);
    }
    const updated = this.allocator.applyLifecycleUpdate(sessionId, {
      status: "FAILED",
    });
    return this.withConnections(updated);
  }

  async terminateSession(
    sessionId: string,
    input: TerminateSessionInput,
  ): Promise<SessionRecord> {
    const record = this.requireSession(sessionId);
    // Compute the invalidation transition (TERMINATING + tombstoned token hash +
    // first-recorded reason) with the shared pure-logic routine, then persist it.
    const invalidated = invalidateSessionAccess(record, { reason: input.reason });
    const updated = this.allocator.applyLifecycleUpdate(sessionId, {
      status: invalidated.status,
      sessionTokenHash: null,
      terminationReason: invalidated.terminationReason,
    });
    return this.withConnections(updated);
  }

  async completeTermination(sessionId: string): Promise<SessionRecord> {
    const record = this.requireSession(sessionId);
    // Idempotent: an already-terminal Session already released its capacity.
    if (record.status === "TERMINATED" || record.status === "FAILED") {
      return this.withConnections(record);
    }
    // Move to TERMINATED. The allocator counts only non-terminal Sessions, so
    // this frees the per-user (Req 1.8) and global (Req 9.3) capacity slots back
    // to the pool (Req 9.2 / 8.2), and stamps `terminatedAt`.
    const updated = this.allocator.applyLifecycleUpdate(sessionId, {
      status: "TERMINATED",
    });
    return this.withConnections(updated);
  }

  /** Look up a record or throw the internal `SESSION_NOT_FOUND` guard failure. */
  private requireSession(sessionId: string): SessionRecord {
    const record = this.allocator.getSession(sessionId);
    if (record === undefined) {
      throw new SessionAllocationError(
        "SESSION_NOT_FOUND",
        `No Session record for id ${sessionId}`,
      );
    }
    return record;
  }

  /** Merge the connection overlay onto an allocator snapshot. */
  private withConnections(record: SessionRecord): SessionRecord {
    const activeConnections = this.connections.get(record.sessionId) ?? record.activeConnections;
    if (activeConnections === record.activeConnections) {
      return record;
    }
    return { ...record, activeConnections };
  }
}
