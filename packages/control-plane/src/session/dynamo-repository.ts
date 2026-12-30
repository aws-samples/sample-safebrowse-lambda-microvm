// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * DynamoDB-backed {@link SessionRepository}.
 *
 * Persists the Session record (design.md → "Data Models" → "Session record
 * (DynamoDB)") and enforces the invariants the design says are "enforced by
 * conditional writes", using `ConditionExpression`s and transactions over the
 * dependency-free {@link DynamoDocumentClient} abstraction (so the package needs
 * no AWS SDK install at build time):
 *
 *   - **Unique `sessionId`** (Req 1.1): the session item is put with
 *     `attribute_not_exists(pk)`.
 *   - **Per-user cap** (Req 1.8): the create is a transaction that also
 *     conditionally increments a per-`userId` counter item with the guard
 *     `activeSessions < cap`; exceeding it cancels the transaction and is
 *     reported as `CONCURRENT_SESSION_LIMIT`.
 *   - **One MicroVM per Session** (Req 1.2 / 1.5 / 9.1): the bind update carries
 *     `attribute_exists(pk) AND #status = PROVISIONING AND attribute_not_exists(microVmId)`.
 *   - **No reuse across Sessions** (Req 6.2 / 6.6): the bind transaction also
 *     puts `MVM#<id>` / `STG#<id>` reservation items with
 *     `attribute_not_exists(pk)`, so a MicroVM / storage id can never be bound to
 *     a second Session — even after the first terminated (reservations persist).
 *   - **`activeConnections ≤ connectionLimit` (= 1)** (Req 3.5 / 3.6): opening a
 *     connection is a conditional increment guarded by
 *     `activeConnections < connectionLimit`; a second concurrent open is rejected
 *     with `CONNECTION_LIMIT`.
 *
 * and writes the `expiresAt` value into the configured TTL attribute (default
 * `ttl`) so DynamoDB TTL expires the record (Req 7.2).
 *
 * **Single-table layout** keyed by a `pk` partition attribute:
 *
 *   | Item            | `pk`                | Purpose                                  |
 *   | --------------- | ------------------- | ---------------------------------------- |
 *   | Session         | `SESSION#<id>`      | the Session record                       |
 *   | Per-user count  | `USER#<userId>`     | `activeSessions` counter for the cap     |
 *   | MicroVM reserve | `MVM#<microVmId>`   | no-reuse tombstone for the MicroVM id    |
 *   | Storage reserve | `STG#<storageId>`   | no-reuse tombstone for the storage id    |
 *
 * Null-valued record fields are omitted from the stored item (so
 * `attribute_not_exists(microVmId)` holds until a MicroVM is bound) and
 * reconstructed as `null` on read — the idiomatic DynamoDB "absent = null"
 * pattern.
 *
 * The per-user counter is decremented on termination / failure. Sessions that
 * expire without an explicit delete are released lazily: see
 * {@link DynamoDbSessionRepository.reclaimExpiredCapacity}.
 */
import { randomUUID } from "node:crypto";

import {
  DEFAULT_LAUNCH_REGION,
  ERROR_CODES,
  PER_USER_SESSION_CAP,
  SESSION_TTL_SEC,
  SafeBrowseError,
} from "@safebrowse/shared";

import { SessionAllocationError } from "./allocator.js";
import type { CreateSessionInput, MicroVmBinding } from "./allocator.js";
import type { SessionRecord, SessionStatus, TerminationReason } from "./record.js";
import type {
  ActivateSessionInput,
  SessionRepository,
  TerminateSessionInput,
} from "./repository.js";
import { isConditionalCheckFailed } from "./dynamo-client.js";
import type { DynamoDocumentClient, TransactWriteItem } from "./dynamo-client.js";

/** The default DynamoDB TTL attribute name (holds `expiresAt`, epoch seconds). */
const DEFAULT_TTL_ATTRIBUTE = "ttl";

/** The partition-key attribute name for the single-table layout. */
const PK = "pk";

/** Configuration for a {@link DynamoDbSessionRepository}. */
export interface DynamoSessionRepositoryConfig {
  /** The document-client adapter (real SDK adapter in prod, fake in tests). */
  readonly client: DynamoDocumentClient;
  /** The DynamoDB table name holding all Session-domain items. */
  readonly tableName: string;
  /** Per-user non-terminal Session cap (Req 1.8). Defaults to `PER_USER_SESSION_CAP` (5). */
  readonly perUserSessionCap?: number;
  /** Name of the TTL attribute that carries `expiresAt` (Req 7.2). Defaults to `ttl`. */
  readonly ttlAttributeName?: string;
  /** Session-id generator; defaults to `crypto.randomUUID`. */
  readonly idGenerator?: () => string;
  /** Clock for `createdAt` / `expiresAt`; defaults to `() => new Date()`. */
  readonly now?: () => Date;
  /** Fixed per-session connection limit written on each record. Defaults to 1 (MVP). */
  readonly connectionLimit?: number;
  /**
   * Name of the `userId` GSI. When set, a create that hits the per-user cap
   * first marks the caller's expired-but-never-deleted Sessions as TERMINATED
   * (reason `session-TTL-expiry`) and releases their slots, then retries once.
   */
  readonly userIdIndexName?: string;
  /** Called for each Session released by the expiry cleanup (for audit). */
  readonly onSessionExpired?: (record: SessionRecord) => void;
}

/** Key prefixes for the single-table item kinds. */
const KEY = {
  session: (sessionId: string): string => `SESSION#${sessionId}`,
  userCount: (userId: string): string => `USER#${userId}`,
  microVm: (microVmId: string): string => `MVM#${microVmId}`,
  storage: (storageId: string): string => `STG#${storageId}`,
} as const;

/**
 * DynamoDB-backed Session repository. Construct with a {@link DynamoDocumentClient}
 * adapter and the table name.
 */
export class DynamoDbSessionRepository implements SessionRepository {
  private readonly client: DynamoDocumentClient;
  private readonly tableName: string;
  private readonly perUserSessionCap: number;
  private readonly ttlAttribute: string;
  private readonly idGenerator: () => string;
  private readonly now: () => Date;
  private readonly connectionLimit: number;
  private readonly userIdIndexName: string | undefined;
  private readonly onSessionExpired: ((record: SessionRecord) => void) | undefined;

  constructor(config: DynamoSessionRepositoryConfig) {
    if (typeof config.tableName !== "string" || config.tableName.length === 0) {
      throw new Error("DynamoDbSessionRepository requires a non-empty tableName");
    }
    this.client = config.client;
    this.tableName = config.tableName;

    const cap = config.perUserSessionCap ?? PER_USER_SESSION_CAP;
    if (!Number.isInteger(cap) || cap < 1) {
      throw new RangeError(`perUserSessionCap must be a positive integer, received ${cap}`);
    }
    this.perUserSessionCap = cap;

    const limit = config.connectionLimit ?? 1;
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError(`connectionLimit must be a positive integer, received ${limit}`);
    }
    this.connectionLimit = limit;

    this.ttlAttribute = config.ttlAttributeName ?? DEFAULT_TTL_ATTRIBUTE;
    this.idGenerator = config.idGenerator ?? randomUUID;
    this.now = config.now ?? ((): Date => new Date());
    this.userIdIndexName = config.userIdIndexName;
    this.onSessionExpired = config.onSessionExpired;
  }

  // --- Create --------------------------------------------------------------

  async createSession(input: CreateSessionInput): Promise<SessionRecord> {
    const createdAtDate = this.now();
    const createdAt = createdAtDate.toISOString();
    const expiresAt = Math.floor(createdAtDate.getTime() / 1000) + SESSION_TTL_SEC;
    const sessionId = this.idGenerator();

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
      connectionLimit: this.connectionLimit,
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

    const transaction: TransactWriteItem[] = [
      {
        Put: {
          TableName: this.tableName,
          Item: this.toItem(record),
          // Unique sessionId (Req 1.1).
          ConditionExpression: "attribute_not_exists(#pk)",
          ExpressionAttributeNames: { "#pk": PK },
        },
      },
      {
        Update: {
          TableName: this.tableName,
          Key: { [PK]: KEY.userCount(input.userId) },
          // The counter carries the TTL of the newest counted Session. Every
          // Session has the same fixed lifetime, so once this TTL has passed
          // every Session it counts has expired, and the counter can be reset
          // (see reclaimExpiredCapacity) or deleted by DynamoDB TTL.
          UpdateExpression: "SET #cnt = if_not_exists(#cnt, :zero) + :one, #ttl = :exp",
          // Per-user cap (Req 1.8): only increment while below the cap.
          ConditionExpression: "attribute_not_exists(#cnt) OR #cnt < :cap",
          ExpressionAttributeNames: { "#cnt": "activeSessions", "#ttl": this.ttlAttribute },
          ExpressionAttributeValues: {
            ":zero": 0,
            ":one": 1,
            ":cap": this.perUserSessionCap,
            ":exp": expiresAt,
          },
        },
      },
    ];

    try {
      await this.client.transactWrite(transaction);
    } catch (error) {
      if (!isConditionalCheckFailed(error)) throw error;
      // At the cap: release slots held by expired Sessions, then retry once.
      if (!(await this.isAtCap(input.userId)) || !(await this.reclaimExpiredCapacity(input.userId))) {
        await this.throwCreateConflict(input.userId, sessionId);
      }
      try {
        await this.client.transactWrite(transaction);
      } catch (retryError) {
        if (isConditionalCheckFailed(retryError)) {
          await this.throwCreateConflict(input.userId, sessionId);
        }
        throw retryError;
      }
    }
    return record;
  }

  private async isAtCap(userId: string): Promise<boolean> {
    const counter = await this.client.get({
      TableName: this.tableName,
      Key: { [PK]: KEY.userCount(userId) },
    });
    return (this.readNumber(counter?.["activeSessions"]) ?? 0) >= this.perUserSessionCap;
  }

  /**
   * Release per-user capacity held by Sessions that reached `expiresAt`
   * without an explicit delete. Returns `true` if any slot was released.
   *
   *  1. With a `userId` GSI: every non-terminal Session past `expiresAt` is
   *     moved to TERMINATED (reason `session-TTL-expiry`) and its slot is
   *     decremented, in one transaction per Session.
   *  2. If the counter's own TTL (the newest counted Session's expiry) has
   *     passed, every Session it counts has expired — including records
   *     DynamoDB TTL already deleted — so it is reset to zero. The reset is
   *     conditional on the observed values, so a concurrent create wins.
   */
  async reclaimExpiredCapacity(userId: string): Promise<boolean> {
    const nowMs = this.now().getTime();
    const nowSec = Math.floor(nowMs / 1000);
    let released = false;

    if (this.userIdIndexName !== undefined) {
      const items = await this.client.query({
        TableName: this.tableName,
        IndexName: this.userIdIndexName,
        KeyConditionExpression: "#uid = :uid",
        ExpressionAttributeNames: { "#uid": "userId" },
        ExpressionAttributeValues: { ":uid": userId },
      });
      for (const item of items) {
        const pk = item[PK];
        if (typeof pk !== "string" || !pk.startsWith(KEY.session(""))) continue;
        const record = this.fromItem(item);
        if (record.userId !== userId) continue;
        if (record.status === "TERMINATED" || record.status === "FAILED") continue;
        if (nowSec < record.expiresAt) continue;
        if (await this.expireSession(record, nowSec)) {
          released = true;
        }
      }
    }

    const counter = await this.client.get({
      TableName: this.tableName,
      Key: { [PK]: KEY.userCount(userId) },
    });
    const count = this.readNumber(counter?.["activeSessions"]);
    const counterTtl = this.readNumber(counter?.[this.ttlAttribute]);
    if (count !== undefined && count > 0 && counterTtl !== undefined && nowSec >= counterTtl) {
      try {
        await this.client.update({
          TableName: this.tableName,
          Key: { [PK]: KEY.userCount(userId) },
          UpdateExpression: "SET activeSessions = :zero",
          ConditionExpression: "#ttl = :ttl AND activeSessions = :cnt",
          ExpressionAttributeNames: { "#ttl": this.ttlAttribute },
          ExpressionAttributeValues: { ":zero": 0, ":ttl": counterTtl, ":cnt": count },
        });
        released = true;
      } catch (error) {
        if (!isConditionalCheckFailed(error)) throw error;
      }
    }
    return released;
  }

  /** Move one expired, non-terminal Session to TERMINATED and release its slot. */
  private async expireSession(record: SessionRecord, nowSec: number): Promise<boolean> {
    const terminatedAt = this.now().toISOString();
    const reason: TerminationReason = "session-TTL-expiry";
    const set =
      record.terminationReason === null
        ? "SET #status = :terminated, terminatedAt = :ts, terminationReason = :reason"
        : "SET #status = :terminated, terminatedAt = :ts";
    try {
      await this.client.transactWrite([
        {
          Update: {
            TableName: this.tableName,
            Key: { [PK]: KEY.session(record.sessionId) },
            UpdateExpression: set,
            ConditionExpression:
              "attribute_exists(#pk) AND #status <> :terminated AND #status <> :failed AND #exp < :cutoff",
            ExpressionAttributeNames: { "#pk": PK, "#status": "status", "#exp": "expiresAt" },
            ExpressionAttributeValues: {
              ":terminated": "TERMINATED" satisfies SessionStatus,
              ":failed": "FAILED" satisfies SessionStatus,
              ":ts": terminatedAt,
              ":cutoff": nowSec + 1,
              ...(record.terminationReason === null ? { ":reason": reason } : {}),
            },
          },
        },
        {
          Update: {
            TableName: this.tableName,
            Key: { [PK]: KEY.userCount(record.userId) },
            UpdateExpression: "SET activeSessions = activeSessions - :one",
            ConditionExpression: "attribute_exists(#pk) AND activeSessions > :zero",
            ExpressionAttributeNames: { "#pk": PK },
            ExpressionAttributeValues: { ":one": 1, ":zero": 0 },
          },
        },
      ]);
    } catch (error) {
      if (!isConditionalCheckFailed(error)) throw error;
      return false;
    }
    this.onSessionExpired?.({
      ...record,
      status: "TERMINATED",
      terminatedAt,
      terminationReason: record.terminationReason ?? reason,
    });
    return true;
  }

  /**
   * Disambiguate a cancelled create transaction. The abstract client does not
   * surface per-item cancellation reasons, so re-read the counter: at/over the
   * cap ⇒ the per-user limit tripped (Req 1.8); otherwise the (astronomically
   * unlikely) sessionId collision tripped.
   */
  private async throwCreateConflict(userId: string, sessionId: string): Promise<never> {
    const counter = await this.client.get({
      TableName: this.tableName,
      Key: { [PK]: KEY.userCount(userId) },
    });
    const activeSessions = this.readNumber(counter?.["activeSessions"]) ?? 0;
    if (activeSessions >= this.perUserSessionCap) {
      throw new SafeBrowseError(
        ERROR_CODES.CONCURRENT_SESSION_LIMIT,
        `User already holds the maximum of ${this.perUserSessionCap} active sessions`,
        { userId, activeSessions, cap: this.perUserSessionCap },
      );
    }
    throw new SessionAllocationError(
      "SESSION_ID_COLLISION",
      `A Session record already exists for id ${sessionId}`,
    );
  }

  // --- Bind MicroVm --------------------------------------------------------

  async bindMicroVm(sessionId: string, binding: MicroVmBinding): Promise<SessionRecord> {
    // Precise pre-checks so callers get the same error kinds as the in-memory
    // model; the transaction below is the authoritative race-safe guard.
    const existing = await this.getSession(sessionId);
    this.assertBindable(sessionId, existing);
    const base = existing as SessionRecord;

    const storageId = binding.ephemeralStorageId ?? binding.microVmId;
    const updated: SessionRecord = {
      ...base,
      microVmId: binding.microVmId,
      microVmEndpoint: binding.microVmEndpoint,
      ephemeralStorageId: storageId,
      authTokenRef: binding.authTokenRef,
    };

    const transaction: TransactWriteItem[] = [
      {
        Put: {
          TableName: this.tableName,
          Item: { [PK]: KEY.microVm(binding.microVmId), microVmId: binding.microVmId, sessionId },
          // No-reuse of the MicroVM id (Req 6.2).
          ConditionExpression: "attribute_not_exists(#pk)",
          ExpressionAttributeNames: { "#pk": PK },
        },
      },
      {
        Put: {
          TableName: this.tableName,
          Item: { [PK]: KEY.storage(storageId), storageId, sessionId },
          // No-reuse of the ephemeral-storage id (Req 6.6).
          ConditionExpression: "attribute_not_exists(#pk)",
          ExpressionAttributeNames: { "#pk": PK },
        },
      },
      {
        Update: {
          TableName: this.tableName,
          Key: { [PK]: KEY.session(sessionId) },
          UpdateExpression:
            "SET microVmId = :mvm, microVmEndpoint = :ep, ephemeralStorageId = :stg, authTokenRef = :auth",
          // One MicroVM per Session, only while PROVISIONING (Req 1.2 / 1.5).
          ConditionExpression:
            "attribute_exists(#pk) AND #status = :provisioning AND attribute_not_exists(microVmId)",
          ExpressionAttributeNames: { "#pk": PK, "#status": "status" },
          ExpressionAttributeValues: {
            ":mvm": binding.microVmId,
            ":ep": binding.microVmEndpoint,
            ":stg": storageId,
            ":auth": binding.authTokenRef,
            ":provisioning": "PROVISIONING" satisfies SessionStatus,
          },
        },
      },
    ];

    try {
      await this.client.transactWrite(transaction);
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        await this.throwBindConflict(sessionId, binding.microVmId, storageId);
      }
      throw error;
    }
    return updated;
  }

  /** Pre-check guards that mirror the in-memory allocator's bind errors. */
  private assertBindable(sessionId: string, record: SessionRecord | undefined): void {
    if (record === undefined) {
      throw new SessionAllocationError(
        "SESSION_NOT_FOUND",
        `No Session record for id ${sessionId}`,
      );
    }
    if (record.status !== "PROVISIONING") {
      throw new SessionAllocationError(
        "INVALID_STATUS",
        `Cannot bind a MicroVM to a Session in status ${record.status}`,
      );
    }
    if (record.microVmId !== null) {
      throw new SessionAllocationError(
        "MICROVM_ALREADY_BOUND",
        `Session ${sessionId} is already bound to MicroVM ${record.microVmId}`,
      );
    }
  }

  /** Disambiguate a cancelled bind transaction into the precise guard failure. */
  private async throwBindConflict(
    sessionId: string,
    microVmId: string,
    storageId: string,
  ): Promise<never> {
    const [mvm, stg] = await Promise.all([
      this.client.get({ TableName: this.tableName, Key: { [PK]: KEY.microVm(microVmId) } }),
      this.client.get({ TableName: this.tableName, Key: { [PK]: KEY.storage(storageId) } }),
    ]);
    if (mvm !== undefined) {
      throw new SessionAllocationError(
        "MICROVM_REUSE",
        `MicroVM ${microVmId} has already been bound to another Session`,
      );
    }
    if (stg !== undefined) {
      throw new SessionAllocationError(
        "STORAGE_REUSE",
        `Ephemeral storage ${storageId} has already been bound to another Session`,
      );
    }
    // The session-item guard tripped (status changed / already bound / gone) —
    // re-derive the precise reason from a fresh read.
    const record = await this.getSession(sessionId);
    this.assertBindable(sessionId, record);
    // Bindable now but the transaction failed: report as an already-bound race.
    throw new SessionAllocationError(
      "MICROVM_ALREADY_BOUND",
      `Session ${sessionId} could not be bound (concurrent modification)`,
    );
  }

  // --- Read ----------------------------------------------------------------

  async getSession(sessionId: string): Promise<SessionRecord | undefined> {
    const item = await this.client.get({
      TableName: this.tableName,
      Key: { [PK]: KEY.session(sessionId) },
    });
    return item === undefined ? undefined : this.fromItem(item);
  }

  // --- Connections ---------------------------------------------------------

  async openConnection(sessionId: string): Promise<SessionRecord> {
    try {
      const item = await this.client.update({
        TableName: this.tableName,
        Key: { [PK]: KEY.session(sessionId) },
        UpdateExpression: "SET activeConnections = activeConnections + :one",
        // Single-connection limit (Req 3.5 / 3.6): only while below the limit.
        ConditionExpression: "attribute_exists(#pk) AND activeConnections < connectionLimit",
        ExpressionAttributeNames: { "#pk": PK },
        ExpressionAttributeValues: { ":one": 1 },
      });
      return await this.resolveUpdated(sessionId, item);
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        return await this.throwConnectionConflict(sessionId);
      }
      throw error;
    }
  }

  async closeConnection(sessionId: string): Promise<SessionRecord> {
    try {
      const item = await this.client.update({
        TableName: this.tableName,
        Key: { [PK]: KEY.session(sessionId) },
        UpdateExpression: "SET activeConnections = activeConnections - :one",
        // Guarded so the count never goes negative; already-zero is a no-op below.
        ConditionExpression: "attribute_exists(#pk) AND activeConnections > :zero",
        ExpressionAttributeNames: { "#pk": PK },
        ExpressionAttributeValues: { ":one": 1, ":zero": 0 },
      });
      return await this.resolveUpdated(sessionId, item);
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        // Either the Session is gone, or the count was already zero (idempotent).
        const record = await this.getSession(sessionId);
        if (record === undefined) {
          throw new SessionAllocationError(
            "SESSION_NOT_FOUND",
            `No Session record for id ${sessionId}`,
          );
        }
        return record;
      }
      throw error;
    }
  }

  // --- Provisioning outcome ------------------------------------------------

  async activateSession(
    sessionId: string,
    input: ActivateSessionInput,
  ): Promise<SessionRecord> {
    try {
      const item = await this.client.update({
        TableName: this.tableName,
        Key: { [PK]: KEY.session(sessionId) },
        UpdateExpression: "SET #status = :active, sessionTokenHash = :hash",
        // One-way PROVISIONING → ACTIVE guard (Req 1.4): only while provisioning.
        ConditionExpression: "attribute_exists(#pk) AND #status = :provisioning",
        ExpressionAttributeNames: { "#pk": PK, "#status": "status" },
        ExpressionAttributeValues: {
          ":active": "ACTIVE" satisfies SessionStatus,
          ":provisioning": "PROVISIONING" satisfies SessionStatus,
          ":hash": input.sessionTokenHash,
        },
      });
      return await this.resolveUpdated(sessionId, item);
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        const record = await this.getSession(sessionId);
        if (record === undefined) {
          throw new SessionAllocationError(
            "SESSION_NOT_FOUND",
            `No Session record for id ${sessionId}`,
          );
        }
        throw new SessionAllocationError(
          "INVALID_STATUS",
          `Cannot activate a Session in status ${record.status}`,
        );
      }
      throw error;
    }
  }

  async setSessionTokenHash(
    sessionId: string,
    sessionTokenHash: string,
  ): Promise<SessionRecord> {
    try {
      const item = await this.client.update({
        TableName: this.tableName,
        Key: { [PK]: KEY.session(sessionId) },
        UpdateExpression: "SET sessionTokenHash = :hash",
        ConditionExpression: "attribute_exists(#pk) AND #status = :provisioning",
        ExpressionAttributeNames: { "#pk": PK, "#status": "status" },
        ExpressionAttributeValues: {
          ":provisioning": "PROVISIONING" satisfies SessionStatus,
          ":hash": sessionTokenHash,
        },
      });
      return await this.resolveUpdated(sessionId, item);
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        const record = await this.getSession(sessionId);
        if (record === undefined) {
          throw new SessionAllocationError(
            "SESSION_NOT_FOUND",
            `No Session record for id ${sessionId}`,
          );
        }
        throw new SessionAllocationError(
          "INVALID_STATUS",
          `Cannot set token hash for Session in status ${record.status}`,
        );
      }
      throw error;
    }
  }

  async rotateSessionTokenHash(
    sessionId: string,
    sessionTokenHash: string,
  ): Promise<SessionRecord> {
    try {
      const item = await this.client.update({
        TableName: this.tableName,
        Key: { [PK]: KEY.session(sessionId) },
        UpdateExpression: "SET sessionTokenHash = :hash",
        ConditionExpression:
          "attribute_exists(#pk) AND (#status = :active OR #status = :idle)",
        ExpressionAttributeNames: { "#pk": PK, "#status": "status" },
        ExpressionAttributeValues: {
          ":active": "ACTIVE" satisfies SessionStatus,
          ":idle": "IDLE_SUSPENDED" satisfies SessionStatus,
          ":hash": sessionTokenHash,
        },
      });
      return await this.resolveUpdated(sessionId, item);
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        const record = await this.getSession(sessionId);
        if (record === undefined) {
          throw new SessionAllocationError(
            "SESSION_NOT_FOUND",
            `No Session record for id ${sessionId}`,
          );
        }
        throw new SessionAllocationError(
          "INVALID_STATUS",
          `Cannot rotate token hash for Session in status ${record.status}`,
        );
      }
      throw error;
    }
  }

  async setKvsChannel(
    sessionId: string,
    binding: { readonly channelArn: string; readonly channelName: string; readonly region: string },
  ): Promise<SessionRecord> {
    try {
      const item = await this.client.update({
        TableName: this.tableName,
        Key: { [PK]: KEY.session(sessionId) },
        UpdateExpression:
          "SET kvsChannelArn = :arn, kvsChannelName = :name, kvsRegion = :region",
        ConditionExpression: "attribute_exists(#pk)",
        ExpressionAttributeNames: { "#pk": PK },
        ExpressionAttributeValues: {
          ":arn": binding.channelArn,
          ":name": binding.channelName,
          ":region": binding.region,
        },
      });
      return await this.resolveUpdated(sessionId, item);
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        throw new SessionAllocationError(
          "SESSION_NOT_FOUND",
          `No Session record for id ${sessionId}`,
        );
      }
      throw error;
    }
  }

  async failSession(sessionId: string): Promise<SessionRecord> {
    const record = await this.getSession(sessionId);
    if (record === undefined) {
      throw new SessionAllocationError(
        "SESSION_NOT_FOUND",
        `No Session record for id ${sessionId}`,
      );
    }
    // Idempotent: terminal Sessions already released their capacity.
    if (record.status === "TERMINATED" || record.status === "FAILED") {
      return record;
    }

    const terminatedAt = this.now().toISOString();
    const transaction: TransactWriteItem[] = [
      {
        Update: {
          TableName: this.tableName,
          Key: { [PK]: KEY.session(sessionId) },
          UpdateExpression: "SET #status = :failed, terminatedAt = :ts",
          ConditionExpression:
            "attribute_exists(#pk) AND #status <> :terminated AND #status <> :failed",
          ExpressionAttributeNames: { "#pk": PK, "#status": "status" },
          ExpressionAttributeValues: {
            ":failed": "FAILED" satisfies SessionStatus,
            ":terminated": "TERMINATED" satisfies SessionStatus,
            ":ts": terminatedAt,
          },
        },
      },
      {
        Update: {
          TableName: this.tableName,
          Key: { [PK]: KEY.userCount(record.userId) },
          UpdateExpression: "SET activeSessions = activeSessions - :one",
          ConditionExpression: "attribute_exists(#pk) AND activeSessions > :zero",
          ExpressionAttributeNames: { "#pk": PK },
          ExpressionAttributeValues: { ":one": 1, ":zero": 0 },
        },
      },
    ];

    try {
      await this.client.transactWrite(transaction);
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        // Either the Session is gone, already terminal, or a concurrent terminal
        // write won the race. Re-read and return the current record.
        await this.terminalWithoutCounter(record.userId, transaction[0]!);
        const current = await this.getSession(sessionId);
        if (current === undefined) {
          throw new SessionAllocationError(
            "SESSION_NOT_FOUND",
            `No Session record for id ${sessionId}`,
          );
        }
        return current;
      }
      throw error;
    }
    const updated = await this.getSession(sessionId);
    if (updated === undefined) {
      throw new SessionAllocationError(
        "SESSION_NOT_FOUND",
        `No Session record for id ${sessionId}`,
      );
    }
    return updated;
  }

  async terminateSession(
    sessionId: string,
    input: TerminateSessionInput,
  ): Promise<SessionRecord> {
    try {
      const item = await this.client.update({
        TableName: this.tableName,
        Key: { [PK]: KEY.session(sessionId) },
        // Atomic invalidation (Req 7.4): TERMINATING + first-recorded reason +
        // tombstone the token hash so every subsequent connect fails the binding.
        UpdateExpression:
          "SET #status = :terminating, terminationReason = if_not_exists(terminationReason, :reason) REMOVE sessionTokenHash",
        // Only transition a still-live Session; terminal/terminating are left as-is.
        ConditionExpression:
          "attribute_exists(#pk) AND #status <> :terminated AND #status <> :failed AND #status <> :terminating",
        ExpressionAttributeNames: { "#pk": PK, "#status": "status" },
        ExpressionAttributeValues: {
          ":terminating": "TERMINATING" satisfies SessionStatus,
          ":terminated": "TERMINATED" satisfies SessionStatus,
          ":failed": "FAILED" satisfies SessionStatus,
          ":reason": input.reason,
        },
      });
      return await this.resolveUpdated(sessionId, item);
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        // Either the Session is gone, or it is already terminal/terminating
        // (idempotent — the first-recorded reason wins).
        const record = await this.getSession(sessionId);
        if (record === undefined) {
          throw new SessionAllocationError(
            "SESSION_NOT_FOUND",
            `No Session record for id ${sessionId}`,
          );
        }
        return record;
      }
      throw error;
    }
  }

  async completeTermination(sessionId: string): Promise<SessionRecord> {
    const record = await this.getSession(sessionId);
    if (record === undefined) {
      throw new SessionAllocationError(
        "SESSION_NOT_FOUND",
        `No Session record for id ${sessionId}`,
      );
    }
    // Idempotent: an already-terminal Session already released its capacity.
    if (record.status === "TERMINATED" || record.status === "FAILED") {
      return record;
    }

    const terminatedAt = this.now().toISOString();
    // Atomic terminal write + capacity release (Req 9.2 / 8.2): move the Session
    // to TERMINATED and decrement the per-user active-session counter so the
    // slot returns to the pool (Req 1.8). The session guard ensures the counter
    // is decremented exactly once — only while transitioning out of a
    // still-counted (non-terminal) state.
    const transaction: TransactWriteItem[] = [
      {
        Update: {
          TableName: this.tableName,
          Key: { [PK]: KEY.session(sessionId) },
          UpdateExpression: "SET #status = :terminated, terminatedAt = :ts",
          ConditionExpression:
            "attribute_exists(#pk) AND #status <> :terminated AND #status <> :failed",
          ExpressionAttributeNames: { "#pk": PK, "#status": "status" },
          ExpressionAttributeValues: {
            ":terminated": "TERMINATED" satisfies SessionStatus,
            ":failed": "FAILED" satisfies SessionStatus,
            ":ts": terminatedAt,
          },
        },
      },
      {
        Update: {
          TableName: this.tableName,
          Key: { [PK]: KEY.userCount(record.userId) },
          UpdateExpression: "SET activeSessions = activeSessions - :one",
          // Never drive the counter negative (defensive; also idempotent-safe).
          ConditionExpression: "attribute_exists(#pk) AND activeSessions > :zero",
          ExpressionAttributeNames: { "#pk": PK },
          ExpressionAttributeValues: { ":one": 1, ":zero": 0 },
        },
      },
    ];

    try {
      await this.client.transactWrite(transaction);
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        // Concurrent terminal write (already terminated / counter already at 0):
        // re-read and return the current record; capacity was released once.
        await this.terminalWithoutCounter(record.userId, transaction[0]!);
        const current = await this.getSession(sessionId);
        if (current === undefined) {
          throw new SessionAllocationError(
            "SESSION_NOT_FOUND",
            `No Session record for id ${sessionId}`,
          );
        }
        return current;
      }
      throw error;
    }

    const updated = await this.getSession(sessionId);
    if (updated === undefined) {
      throw new SessionAllocationError(
        "SESSION_NOT_FOUND",
        `No Session record for id ${sessionId}`,
      );
    }
    return updated;
  }

  /**
   * A terminal transaction is cancelled when the per-user counter is already
   * zero or gone (reset after expiry, or deleted by DynamoDB TTL). The slot is
   * then already released, so apply only the Session update; otherwise the
   * record would stay non-terminal forever.
   */
  private async terminalWithoutCounter(
    userId: string,
    sessionUpdate: TransactWriteItem,
  ): Promise<void> {
    if (!("Update" in sessionUpdate)) return;
    const counter = await this.client.get({
      TableName: this.tableName,
      Key: { [PK]: KEY.userCount(userId) },
    });
    if ((this.readNumber(counter?.["activeSessions"]) ?? 0) > 0) return;
    try {
      await this.client.update(sessionUpdate.Update);
    } catch (error) {
      if (!isConditionalCheckFailed(error)) throw error;
      // Already terminal or gone: nothing to do.
    }
  }

  /** Raise the precise connection-open failure (missing session vs. limit reached). */
  private async throwConnectionConflict(sessionId: string): Promise<never> {
    const record = await this.getSession(sessionId);
    if (record === undefined) {
      throw new SessionAllocationError(
        "SESSION_NOT_FOUND",
        `No Session record for id ${sessionId}`,
      );
    }
    throw new SafeBrowseError(
      ERROR_CODES.CONNECTION_LIMIT,
      `Session ${sessionId} already has an active connection (limit ${record.connectionLimit})`,
      {
        sessionId,
        activeConnections: record.activeConnections,
        connectionLimit: record.connectionLimit,
      },
    );
  }

  /** Map an `ALL_NEW` update image to a record, falling back to a read if absent. */
  private async resolveUpdated(
    sessionId: string,
    item: Record<string, unknown> | undefined,
  ): Promise<SessionRecord> {
    if (item !== undefined) {
      return this.fromItem(item);
    }
    const record = await this.getSession(sessionId);
    if (record === undefined) {
      throw new SessionAllocationError(
        "SESSION_NOT_FOUND",
        `No Session record for id ${sessionId}`,
      );
    }
    return record;
  }

  // --- Marshalling ---------------------------------------------------------

  /**
   * Convert a record to a stored item: add the `pk` and TTL attributes and omit
   * null-valued fields (so `attribute_not_exists` guards on them hold until set).
   */
  private toItem(record: SessionRecord): Record<string, unknown> {
    const item: Record<string, unknown> = {
      [PK]: KEY.session(record.sessionId),
      [this.ttlAttribute]: record.expiresAt,
    };
    for (const [key, value] of Object.entries(record)) {
      if (value !== null) {
        item[key] = value;
      }
    }
    return item;
  }

  /** Reconstruct a record from a stored item, restoring omitted fields as null. */
  private fromItem(item: Record<string, unknown>): SessionRecord {
    const sessionId = this.readString(item["sessionId"]);
    const userId = this.readString(item["userId"]);
    const launchRegion =
      this.readString(item["launchRegion"]) ?? DEFAULT_LAUNCH_REGION;
    const status = this.readString(item["status"]);
    const createdAt = this.readString(item["createdAt"]);
    const expiresAt = this.readNumber(item["expiresAt"]);
    const connectionLimit = this.readNumber(item["connectionLimit"]);
    const activeConnections = this.readNumber(item["activeConnections"]);

    if (
      sessionId === undefined ||
      userId === undefined ||
      status === undefined ||
      createdAt === undefined ||
      expiresAt === undefined ||
      connectionLimit === undefined ||
      activeConnections === undefined
    ) {
      throw new Error("Malformed Session item: missing required attribute(s)");
    }

    return {
      sessionId,
      userId,
      launchRegion: launchRegion as SessionRecord["launchRegion"],
      status: status as SessionStatus,
      microVmId: this.readString(item["microVmId"]) ?? null,
      microVmEndpoint: this.readString(item["microVmEndpoint"]) ?? null,
      ephemeralStorageId: this.readString(item["ephemeralStorageId"]) ?? null,
      authTokenRef: this.readString(item["authTokenRef"]) ?? null,
      sessionTokenHash: this.readString(item["sessionTokenHash"]) ?? null,
      connectionLimit,
      activeConnections,
      terminationReason: (this.readString(item["terminationReason"]) ?? null) as
        | TerminationReason
        | null,
      createdAt,
      lastInputAt: this.readString(item["lastInputAt"]) ?? null,
      expiresAt,
      terminatedAt: this.readString(item["terminatedAt"]) ?? null,
      quarantined: item["quarantined"] === true,
      kvsChannelArn: this.readString(item["kvsChannelArn"]) ?? null,
      kvsChannelName: this.readString(item["kvsChannelName"]) ?? null,
      kvsRegion: this.readString(item["kvsRegion"]) ?? null,
    };
  }

  private readString(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
  }

  private readNumber(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  }
}
