// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { describe, expect, it } from "vitest";
import {
  LAUNCH_GRACE_MS,
  canViewSession,
  getDisplayStatus,
  isInLaunchGracePeriod,
} from "./session-display-status.js";

const session = {
  sessionId: "sess-1",
  status: "ACTIVE" as const,
  createdAt: "2026-01-01T00:00:00.000Z",
  terminatedAt: null,
};

describe("session display status", () => {
  it("shows STARTING during the launch grace window", () => {
    const now = Date.parse(session.createdAt) + 5_000;
    expect(isInLaunchGracePeriod(session, now)).toBe(true);
    expect(getDisplayStatus(session, now)).toBe("STARTING");
    expect(canViewSession(session, now)).toBe(false);
  });

  it("shows ACTIVE after the grace window elapses", () => {
    const now = Date.parse(session.createdAt) + LAUNCH_GRACE_MS;
    expect(isInLaunchGracePeriod(session, now)).toBe(false);
    expect(getDisplayStatus(session, now)).toBe("ACTIVE");
    expect(canViewSession(session, now)).toBe(true);
  });

  it("does not apply grace to non-ACTIVE sessions", () => {
    const provisioning = { ...session, status: "PROVISIONING" as const };
    expect(getDisplayStatus(provisioning)).toBe("PROVISIONING");
    expect(canViewSession(provisioning)).toBe(false);
  });
});
