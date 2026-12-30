// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import type { SessionSummary, SessionStatus } from "../api/sessions.js";

/** ponytail: UI-only grace window; backend may already report ACTIVE. */
export const LAUNCH_GRACE_MS = 12_000;

export function isInLaunchGracePeriod(
  session: Pick<SessionSummary, "status" | "createdAt">,
  now = Date.now(),
): boolean {
  if (session.status !== "ACTIVE") {
    return false;
  }
  const createdAtMs = Date.parse(session.createdAt);
  if (Number.isNaN(createdAtMs)) {
    return false;
  }
  return now - createdAtMs < LAUNCH_GRACE_MS;
}

export function getDisplayStatus(
  session: Pick<SessionSummary, "status" | "createdAt">,
  now = Date.now(),
): SessionStatus | "STARTING" {
  if (isInLaunchGracePeriod(session, now)) {
    return "STARTING";
  }
  return session.status;
}

export function canViewSession(
  session: Pick<SessionSummary, "status" | "createdAt">,
  now = Date.now(),
): boolean {
  return session.status === "ACTIVE" && !isInLaunchGracePeriod(session, now);
}
