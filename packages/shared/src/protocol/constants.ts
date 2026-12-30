// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Shared lifecycle, capacity, and validation constants for the SafeBrowse
 * MicroVM MVP. These values are referenced by the Control_Plane (session
 * lifecycle timers + capacity caps), the Session Gateway (connection limit),
 * and the Browser_Runtime (viewport / URL validation).
 *
 * Sources: design.md ("Data Models" → Constants) and requirements 4.4, 5.4, 5.8.
 *
 * NOTE: The brute-force lockout constants `AUTH_MAX_FAILED_ATTEMPTS`,
 * `AUTH_FAILURE_WINDOW_SEC`, and `AUTH_LOCKOUT_SEC` are intentionally NOT defined
 * here — they are deferred with Requirement 14 (full end-user authentication).
 */

/**
 * Idle timeout of the in-process session state machine model, in seconds
 * (Req 7.1). The deployed control plane does not receive user input events and
 * does not enforce it; idle MicroVMs are handled by the MicroVM idle policy in
 * `packages/infra/lambda/microvm-operations.ts` (suspend after 900 s without
 * inbound requests, terminate after 300 s suspended).
 */
export const IDLE_TIMEOUT_SEC = 300;

/** Absolute Session time-to-live before TTL-expiry termination, in seconds (Req 7.2). */
export const SESSION_TTL_SEC = 3600;

/**
 * Minimum grace period the Browser_Runtime holds the Streaming_Channel open
 * after transmitting a `SESSION_ENDING` notice on idle termination, before
 * closing the channel, in seconds (Req 7.5; design → "Session-ending
 * notifications", WS protocol `notice` `graceSec: 5`).
 */
export const SESSION_ENDING_GRACE_SEC = 5;

/** Maximum concurrent non-terminal Sessions per authenticated user (Req 1.8). */
export const PER_USER_SESSION_CAP = 5;

/** Budget to allocate a MicroVM before failing provisioning, in seconds (Req 1.6). */
export const PROVISION_TIMEOUT_SEC = 25;

/** Budget for the Browser_Runtime to report ready before failing, in seconds (Req 1.7). */
export const BROWSER_READY_TIMEOUT_SEC = 20;

/**
 * Budget after a termination trigger for teardown to complete before the
 * Session_Manager force-releases the MicroVM and marks the Session terminated,
 * in seconds (Req 7.6; design → "Session Lifecycle State Machine" `forceReleaseTimer`).
 */
export const FORCE_RELEASE_TIMEOUT_SEC = 10;

/** Concurrent client connections allowed per Session; fixed at 1 for the MVP (Req 3.6). */
export const CONNECTION_LIMIT = 1;
