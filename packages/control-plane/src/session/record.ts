// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Session record model (in-memory shape mirroring the DynamoDB Session record).
 *
 * The field set and semantics come directly from design.md → "Data Models" →
 * "Session record (DynamoDB)". This module defines only the record shape and its
 * associated enums; the allocator (`./allocator.ts`) owns creation, the
 * one-MicroVM-per-session binding, and the no-reuse invariant. The lifecycle
 * state machine, token issuance, and capacity caps are implemented by later
 * tasks (2.5, 2.7, 3.x).
 *
 * Records are treated as immutable snapshots: mutations produce a new record
 * object rather than editing in place, which mirrors DynamoDB conditional-write
 * semantics and keeps returned values safe to hold.
 */

import type { SupportedRegion } from "@safebrowse/shared";

/**
 * Session lifecycle status enum (design.md → Session record → `status`).
 * The full transition table is enforced by the state machine (task 2.7); the
 * allocator only ever produces `PROVISIONING` records and binds a MicroVM while
 * a record is still `PROVISIONING`.
 */
export type SessionStatus =
  | "PROVISIONING"
  | "ACTIVE"
  | "IDLE_SUSPENDED"
  | "TERMINATING"
  | "TERMINATED"
  | "FAILED";

/** The non-terminal statuses — a Session in one of these still holds a MicroVM. */
export const NON_TERMINAL_STATUSES: readonly SessionStatus[] = [
  "PROVISIONING",
  "ACTIVE",
  "IDLE_SUSPENDED",
  "TERMINATING",
];

/** Terminal statuses — a Session in one of these no longer holds a live MicroVM. */
export const TERMINAL_STATUSES: readonly SessionStatus[] = ["TERMINATED", "FAILED"];

/** True when `status` is a non-terminal (still-live) Session status. */
export function isNonTerminalStatus(status: SessionStatus): boolean {
  return NON_TERMINAL_STATUSES.includes(status);
}

/**
 * Reason a Session was terminated (design.md → `terminationReason`,
 * Req 10.3). Null until a termination event is recorded.
 */
export type TerminationReason =
  | "idle-timeout"
  | "session-TTL-expiry"
  | "user-initiated"
  | "unexpected-termination";

/**
 * The in-memory Session record. Field names, types, and notes mirror the
 * DynamoDB record shape defined in design.md.
 *
 * `ephemeralStorageId` is tracked alongside `microVmId` so the allocator can
 * enforce the "ephemeral storage is never reused" invariant (Req 6.6) as a
 * first-class binding, independent of the MicroVM id.
 */
export interface SessionRecord {
  /** UUIDv4, unique across all records (Req 1.1). */
  readonly sessionId: string;
  /** Authenticated identity of the creating caller (Req 2.1); drives the per-user cap and audit. */
  readonly userId: string;
  /** AWS region where the session MicroVM was launched. */
  readonly launchRegion: SupportedRegion;
  /** Lifecycle status. */
  readonly status: SessionStatus;
  /** The single bound MicroVM id (Req 1.5 / 6.2); null until allocated. */
  readonly microVmId: string | null;
  /** Service-managed HTTPS endpoint for the bound MicroVM; null until allocated. */
  readonly microVmEndpoint: string | null;
  /** Identifier of the ephemeral storage bound with the MicroVM (Req 6.6); null until allocated. */
  readonly ephemeralStorageId: string | null;
  /**
   * Non-secret marker that the MicroVM is authorized on demand (the infra
   * adapter stores `"on-demand:v1"`; the JWE itself is never persisted). Null
   * until allocated.
   */
  readonly authTokenRef: string | null;
  /** Hash of the Session_Token (raw token never stored); null until issued (task 3.x). */
  readonly sessionTokenHash: string | null;
  /** Concurrent-connection limit; fixed at 1 for the MVP (Req 3.6). */
  readonly connectionLimit: number;
  /** Current relayed connections; capped at `connectionLimit` (Req 3.6). */
  readonly activeConnections: number;
  /** Termination reason (Req 10.3); null until terminated. */
  readonly terminationReason: TerminationReason | null;
  /** Session creation timestamp, UTC ISO-8601 (Req 10.1). */
  readonly createdAt: string;
  /** Last Input_Event timestamp, UTC ISO-8601; drives Idle_Timeout (Req 7.1); null until first input. */
  readonly lastInputAt: string | null;
  /** `createdAt + SESSION_TTL_SEC`, epoch seconds; also the DynamoDB TTL attribute (Req 7.2). */
  readonly expiresAt: number;
  /** Teardown timestamp, UTC ISO-8601 (Req 10.3); null until terminated. */
  readonly terminatedAt: string | null;
  /** Set when teardown/destruction fails after retries (Req 6.7 / 8.6). */
  readonly quarantined: boolean;
  /** KVS signaling channel ARN for WebRTC; null until provisioned. */
  readonly kvsChannelArn: string | null;
  /** KVS signaling channel name; null until provisioned. */
  readonly kvsChannelName: string | null;
  /** AWS region of the KVS signaling channel; null until provisioned. */
  readonly kvsRegion: string | null;
}
