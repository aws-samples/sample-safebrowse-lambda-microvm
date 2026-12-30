// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * In-memory Session allocator.
 *
 * Owns Session record creation and the MicroVM binding, enforcing three
 * invariants from the design via conditional-write-style guards (mirroring
 * DynamoDB `ConditionExpression` checks — the write only commits if the guard
 * holds, otherwise it throws and mutates nothing):
 *
 *   1. Unique `sessionId` — every created record has an id distinct from all
 *      existing records (Req 1.1, design Property 4).
 *   2. One MicroVM per Session — a Session is bound to exactly one `microVmId`;
 *      a second bind attempt is rejected (Req 1.2 / 1.5 / 9.1, Property 1).
 *   3. No reuse across Sessions — a `microVmId` (and its ephemeral-storage id)
 *      is never bound to two different Sessions, neither concurrently nor after
 *      a prior Session terminated (Req 6.2 / 6.6, Property 2). Reserved ids are
 *      retained for the allocator's lifetime, so reuse is refused even after
 *      termination.
 *
 * It additionally enforces two capacity caps at creation time (task 2.5,
 * Property 6):
 *
 *   4. Per-user active-session cap — a caller may hold at most
 *      `PER_USER_SESSION_CAP` (5) non-terminal Sessions; a further create is
 *      rejected with `CONCURRENT_SESSION_LIMIT` (Req 1.8).
 *   5. Global capacity limit — the total number of non-terminal Sessions may not
 *      exceed the configured `globalCapacity`; a create beyond it is rejected
 *      with `CAPACITY_LIMIT` (Req 9.3).
 *
 * Both caps are checked before any id is generated or record written, so a
 * rejected create allocates no MicroVM and mutates no existing Session. Only
 * non-terminal Sessions (see {@link isNonTerminalStatus}) count toward a cap, so
 * terminated Sessions free capacity back up.
 *
 * The lifecycle state machine (task 2.7) and token issuance (task 3.x) are
 * intentionally out of scope here.
 */
import { randomUUID } from "node:crypto";

import {
  CONNECTION_LIMIT,
  DEFAULT_LAUNCH_REGION,
  ERROR_CODES,
  PER_USER_SESSION_CAP,
  SESSION_TTL_SEC,
  SafeBrowseError,
} from "@safebrowse/shared";
import type { SupportedRegion } from "@safebrowse/shared";

import type { SessionRecord, SessionStatus, TerminationReason } from "./record.js";
import { isNonTerminalStatus } from "./record.js";

/** The kinds of conditional-write guard failures the allocator can raise. */
export type SessionAllocationErrorKind =
  | "SESSION_ID_COLLISION"
  | "SESSION_NOT_FOUND"
  | "INVALID_STATUS"
  | "MICROVM_ALREADY_BOUND"
  | "MICROVM_REUSE"
  | "STORAGE_REUSE";

/**
 * Raised when a conditional-write guard fails. These represent invariant
 * violations (analogous to a DynamoDB `ConditionalCheckFailedException`) rather
 * than user-facing protocol errors, so they carry an internal `kind` instead of
 * a registry `ErrorCode`.
 */
export class SessionAllocationError extends Error {
  readonly kind: SessionAllocationErrorKind;

  constructor(kind: SessionAllocationErrorKind, message: string) {
    super(message);
    this.name = "SessionAllocationError";
    this.kind = kind;
    Object.setPrototypeOf(this, SessionAllocationError.prototype);
  }
}

/** Input to {@link InMemorySessionAllocator.createSession}. */
export interface CreateSessionInput {
  /** Authenticated caller identity resolved before creation (Req 2.1). */
  readonly userId: string;
  /** AWS region to launch the session MicroVM in; defaults to {@link DEFAULT_LAUNCH_REGION}. */
  readonly launchRegion?: SupportedRegion;
}

/**
 * The MicroVM resources produced by provisioning (`run-microvm` +
 * `create-microvm-auth-token`) that get bound to a Session.
 */
export interface MicroVmBinding {
  /** The allocated MicroVM id (Req 1.5). */
  readonly microVmId: string;
  /** The MicroVM's service-managed HTTPS endpoint. */
  readonly microVmEndpoint: string;
  /** Reference/handle for the auth-token JWE (never the raw secret). */
  readonly authTokenRef: string;
  /** MicroVM port authorized by the auth token. */
  readonly authPort?: number;
  /**
   * Identifier of the ephemeral storage attached to the MicroVM (Req 6.6). When
   * omitted it defaults to the `microVmId`, coupling storage identity to the VM
   * (a MicroVM's ephemeral storage is 1:1 with the VM).
   */
  readonly ephemeralStorageId?: string;
}

/**
 * The mutable lifecycle fields a {@link InMemorySessionAllocator.applyLifecycleUpdate}
 * call may persist onto a stored record. Only these fields change; the record's
 * identity (`sessionId`, `userId`) and MicroVM binding are immutable here. A
 * field is applied only when present in the patch (so `undefined` means "leave
 * unchanged"); an explicit `null` clears the value.
 */
export interface LifecyclePatch {
  /** New lifecycle status (e.g. `ACTIVE` on browser-ready, `FAILED` on provisioning failure). */
  readonly status?: SessionStatus;
  /** Stored `Session_Token` hash to persist (or `null` to tombstone on invalidation). */
  readonly sessionTokenHash?: string | null;
  /** Termination reason to record (Req 10.3). */
  readonly terminationReason?: TerminationReason | null;
  /** Teardown timestamp, UTC ISO-8601; auto-stamped for terminal states when omitted. */
  readonly terminatedAt?: string | null;
  /** Last Input_Event timestamp, UTC ISO-8601 (Req 7.1). */
  readonly lastInputAt?: string | null;
  /** KVS signaling channel ARN for WebRTC media. */
  readonly kvsChannelArn?: string | null;
  readonly kvsChannelName?: string | null;
  readonly kvsRegion?: string | null;
}

/** Options for constructing an {@link InMemorySessionAllocator}. */
export interface SessionAllocatorOptions {
  /**
   * Session id generator; defaults to `crypto.randomUUID`. Pluggable so tests
   * can drive collisions/determinism. Regardless of the generator, the
   * allocator guarantees uniqueness via the collision guard.
   */
  readonly idGenerator?: () => string;
  /** Clock used for `createdAt` / `expiresAt`; defaults to `() => new Date()`. */
  readonly now?: () => Date;
  /**
   * Maximum number of non-terminal Sessions a single `userId` may hold (Req 1.8).
   * A create beyond this is rejected with `CONCURRENT_SESSION_LIMIT`. Defaults to
   * `PER_USER_SESSION_CAP` (5). Must be a positive integer.
   */
  readonly perUserSessionCap?: number;
  /**
   * Maximum number of non-terminal Sessions across all users — the global
   * capacity limit (Req 9.3). A create beyond this is rejected with
   * `CAPACITY_LIMIT`. Defaults to `Number.POSITIVE_INFINITY` (uncapped). Must be
   * a positive integer or `Number.POSITIVE_INFINITY`.
   */
  readonly globalCapacity?: number;
}

/** Number of id-generation attempts before declaring a collision failure. */
const MAX_ID_ATTEMPTS = 8;

/** True when `value` is a usable cap: a positive integer, or (when allowed) +∞. */
function isValidCap(value: number, allowInfinity: boolean): boolean {
  if (allowInfinity && value === Number.POSITIVE_INFINITY) {
    return true;
  }
  return Number.isInteger(value) && value >= 1;
}

/**
 * In-memory model of the Session allocator. Suitable for property tests
 * (100+ iterations are cheap) and as the pure-logic core the DynamoDB
 * repository (task 10.1) mirrors with conditional writes.
 */
export class InMemorySessionAllocator {
  private readonly records = new Map<string, SessionRecord>();
  /** MicroVM ids ever bound to any Session — never released (enforces no-reuse). */
  private readonly reservedMicroVmIds = new Set<string>();
  /** Ephemeral-storage ids ever bound to any Session — never released. */
  private readonly reservedStorageIds = new Set<string>();

  private readonly idGenerator: () => string;
  private readonly now: () => Date;
  /** Per-user non-terminal Session cap (Req 1.8). */
  private readonly perUserSessionCap: number;
  /** Global non-terminal Session cap (Req 9.3); `+∞` when uncapped. */
  private readonly globalCapacity: number;

  constructor(options: SessionAllocatorOptions = {}) {
    this.idGenerator = options.idGenerator ?? randomUUID;
    this.now = options.now ?? (() => new Date());

    const perUserSessionCap = options.perUserSessionCap ?? PER_USER_SESSION_CAP;
    if (!isValidCap(perUserSessionCap, false)) {
      throw new RangeError(
        `perUserSessionCap must be a positive integer, received ${perUserSessionCap}`,
      );
    }
    this.perUserSessionCap = perUserSessionCap;

    const globalCapacity = options.globalCapacity ?? Number.POSITIVE_INFINITY;
    if (!isValidCap(globalCapacity, true)) {
      throw new RangeError(
        `globalCapacity must be a positive integer or Infinity, received ${globalCapacity}`,
      );
    }
    this.globalCapacity = globalCapacity;
  }

  /**
   * Create a new `PROVISIONING` Session record with a unique id (Req 1.1). No
   * MicroVM is bound yet — call {@link bindMicroVm} once provisioning yields one.
   *
   * The per-user (Req 1.8) and global (Req 9.3) capacity caps are checked first,
   * counting only non-terminal Sessions. If either cap is already reached the
   * create is rejected before any id is generated or record written, so nothing
   * is allocated and no existing Session is mutated.
   *
   * @throws {SafeBrowseError}
   *   - `CONCURRENT_SESSION_LIMIT` — the caller already holds
   *     `perUserSessionCap` non-terminal Sessions (Req 1.8).
   *   - `CAPACITY_LIMIT` — the global non-terminal Session count has reached
   *     `globalCapacity` (Req 9.3).
   * @throws {SessionAllocationError} `SESSION_ID_COLLISION` if the generator
   *   cannot produce an unused id within {@link MAX_ID_ATTEMPTS} attempts.
   */
  createSession(input: CreateSessionInput): SessionRecord {
    // Capacity guards run before any state change so a rejected create provably
    // allocates nothing and leaves existing Sessions unaffected (Req 1.8 / 9.3).
    const userActiveCount = this.activeSessionCountForUser(input.userId);
    if (userActiveCount >= this.perUserSessionCap) {
      throw new SafeBrowseError(
        ERROR_CODES.CONCURRENT_SESSION_LIMIT,
        `User already holds the maximum of ${this.perUserSessionCap} active sessions`,
        { userId: input.userId, activeSessions: userActiveCount, cap: this.perUserSessionCap },
      );
    }

    const globalActiveCount = this.activeSessionCount();
    if (globalActiveCount >= this.globalCapacity) {
      throw new SafeBrowseError(
        ERROR_CODES.CAPACITY_LIMIT,
        `Global capacity limit of ${this.globalCapacity} active sessions reached`,
        { activeSessions: globalActiveCount, capacity: this.globalCapacity },
      );
    }

    const sessionId = this.generateUniqueId();
    const createdAtDate = this.now();
    const createdAt = createdAtDate.toISOString();
    const expiresAt = Math.floor(createdAtDate.getTime() / 1000) + SESSION_TTL_SEC;

    const record: SessionRecord = {
      sessionId,
      userId: input.userId,
      launchRegion: input.launchRegion ?? DEFAULT_LAUNCH_REGION,
      status: "PROVISIONING",
      microVmId: null,
      microVmEndpoint: null,
      ephemeralStorageId: null,
      authTokenRef: null,
      sessionTokenHash: null,
      connectionLimit: CONNECTION_LIMIT,
      activeConnections: 0,
      terminationReason: null,
      createdAt,
      lastInputAt: null,
      expiresAt,
      terminatedAt: null,
      quarantined: false,
      kvsChannelArn: null,
      kvsChannelName: null,
      kvsRegion: null,
    };

    // Conditional put: id is guaranteed unused by generateUniqueId above.
    this.records.set(sessionId, record);
    return record;
  }

  /**
   * Bind exactly one MicroVM (and its ephemeral storage) to a `PROVISIONING`
   * Session (Req 1.2 / 1.5 / 9.1). The write commits only if every guard holds;
   * on any violation it throws and leaves all state unchanged.
   *
   * @throws {SessionAllocationError}
   *   - `SESSION_NOT_FOUND` — no record for `sessionId`.
   *   - `INVALID_STATUS` — the record is not `PROVISIONING`.
   *   - `MICROVM_ALREADY_BOUND` — the Session already has a MicroVM (one-per-session).
   *   - `MICROVM_REUSE` — the `microVmId` is (or was) bound to another Session.
   *   - `STORAGE_REUSE` — the ephemeral-storage id is (or was) bound elsewhere.
   */
  bindMicroVm(sessionId: string, binding: MicroVmBinding): SessionRecord {
    const existing = this.records.get(sessionId);
    if (existing === undefined) {
      throw new SessionAllocationError(
        "SESSION_NOT_FOUND",
        `No Session record for id ${sessionId}`,
      );
    }
    if (existing.status !== "PROVISIONING") {
      throw new SessionAllocationError(
        "INVALID_STATUS",
        `Cannot bind a MicroVM to a Session in status ${existing.status}`,
      );
    }
    if (existing.microVmId !== null) {
      throw new SessionAllocationError(
        "MICROVM_ALREADY_BOUND",
        `Session ${sessionId} is already bound to MicroVM ${existing.microVmId}`,
      );
    }

    const storageId = binding.ephemeralStorageId ?? binding.microVmId;

    if (this.reservedMicroVmIds.has(binding.microVmId)) {
      throw new SessionAllocationError(
        "MICROVM_REUSE",
        `MicroVM ${binding.microVmId} has already been bound to another Session`,
      );
    }
    if (this.reservedStorageIds.has(storageId)) {
      throw new SessionAllocationError(
        "STORAGE_REUSE",
        `Ephemeral storage ${storageId} has already been bound to another Session`,
      );
    }

    // All guards passed — reserve the ids (permanently) and commit the update.
    this.reservedMicroVmIds.add(binding.microVmId);
    this.reservedStorageIds.add(storageId);

    const updated: SessionRecord = {
      ...existing,
      microVmId: binding.microVmId,
      microVmEndpoint: binding.microVmEndpoint,
      ephemeralStorageId: storageId,
      authTokenRef: binding.authTokenRef,
    };
    this.records.set(sessionId, updated);
    return updated;
  }

  /**
   * Persist a lifecycle transition onto a stored record (the persistence seam
   * the {@link SessionRepository} and Session_Manager wiring use to commit
   * state-machine transitions such as PROVISIONING → ACTIVE / FAILED).
   *
   * The allocator does not own transition *policy* — the caller (state machine
   * / repository) decides which transition is legal — but it does own the
   * record map that capacity accounting reads, so the update must land here for
   * {@link activeSessionCount} to stay correct (a terminal status frees
   * capacity). Only the mutable lifecycle fields in {@link LifecyclePatch} can be
   * changed; the immutable identity/binding fields are untouched.
   *
   * When the patch moves the record to a terminal status (`TERMINATED` /
   * `FAILED`) and does not set `terminatedAt`, the allocator stamps it from its
   * injected clock so termination timestamps stay deterministic under tests.
   *
   * @throws {SessionAllocationError} `SESSION_NOT_FOUND` if no record exists.
   */
  applyLifecycleUpdate(sessionId: string, patch: LifecyclePatch): SessionRecord {
    const existing = this.records.get(sessionId);
    if (existing === undefined) {
      throw new SessionAllocationError(
        "SESSION_NOT_FOUND",
        `No Session record for id ${sessionId}`,
      );
    }

    const updated: SessionRecord = {
      ...existing,
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...("sessionTokenHash" in patch
        ? { sessionTokenHash: patch.sessionTokenHash ?? null }
        : {}),
      ...("terminationReason" in patch
        ? { terminationReason: patch.terminationReason ?? null }
        : {}),
      ...("terminatedAt" in patch ? { terminatedAt: patch.terminatedAt ?? null } : {}),
      ...("lastInputAt" in patch ? { lastInputAt: patch.lastInputAt ?? null } : {}),
      ...("kvsChannelArn" in patch ? { kvsChannelArn: patch.kvsChannelArn ?? null } : {}),
      ...("kvsChannelName" in patch
        ? { kvsChannelName: patch.kvsChannelName ?? null }
        : {}),
      ...("kvsRegion" in patch ? { kvsRegion: patch.kvsRegion ?? null } : {}),
    };

    // Stamp the teardown timestamp when entering a terminal status without one.
    const enteringTerminal = updated.status === "TERMINATED" || updated.status === "FAILED";
    const stamped: SessionRecord =
      enteringTerminal && updated.terminatedAt === null
        ? { ...updated, terminatedAt: this.now().toISOString() }
        : updated;

    this.records.set(sessionId, stamped);
    return stamped;
  }

  /** Look up a Session record by id, or `undefined` if none exists. */
  getSession(sessionId: string): SessionRecord | undefined {
    return this.records.get(sessionId);
  }

  /** True when a Session record exists for `sessionId`. */
  hasSession(sessionId: string): boolean {
    return this.records.has(sessionId);
  }

  /** A snapshot array of all current Session records. */
  listSessions(): SessionRecord[] {
    return [...this.records.values()];
  }

  /** Total number of Session records held (including terminal ones). */
  get size(): number {
    return this.records.size;
  }

  /** Configured per-user non-terminal Session cap (Req 1.8). */
  get userSessionCap(): number {
    return this.perUserSessionCap;
  }

  /** Configured global non-terminal Session capacity (Req 9.3); `+∞` when uncapped. */
  get capacity(): number {
    return this.globalCapacity;
  }

  /**
   * Count of non-terminal Sessions across all users — what the global capacity
   * cap (Req 9.3) is measured against. Terminated/failed Sessions are excluded,
   * so they release capacity.
   */
  activeSessionCount(): number {
    let count = 0;
    for (const record of this.records.values()) {
      if (isNonTerminalStatus(record.status)) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * Count of non-terminal Sessions owned by `userId` — what the per-user cap
   * (Req 1.8) is measured against.
   */
  activeSessionCountForUser(userId: string): number {
    let count = 0;
    for (const record of this.records.values()) {
      if (record.userId === userId && isNonTerminalStatus(record.status)) {
        count += 1;
      }
    }
    return count;
  }

  /** True if `microVmId` has ever been bound to a Session (reuse would be refused). */
  isMicroVmReserved(microVmId: string): boolean {
    return this.reservedMicroVmIds.has(microVmId);
  }

  /** True if `storageId` has ever been bound to a Session (reuse would be refused). */
  isStorageReserved(storageId: string): boolean {
    return this.reservedStorageIds.has(storageId);
  }

  /**
   * Generate an id that is not already in use, retrying to absorb the
   * (astronomically unlikely) UUID collision or a misbehaving custom generator.
   */
  private generateUniqueId(): string {
    for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt += 1) {
      const candidate = this.idGenerator();
      if (!this.records.has(candidate)) {
        return candidate;
      }
    }
    throw new SessionAllocationError(
      "SESSION_ID_COLLISION",
      `Failed to generate a unique sessionId after ${MAX_ID_ATTEMPTS} attempts`,
    );
  }
}
