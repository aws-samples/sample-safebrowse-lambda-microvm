// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { describe, expect, it } from "vitest";
import { ControllableClock } from "@safebrowse/shared/testing";
import { SessionTokenService } from "@safebrowse/control-plane";

describe("SessionTokenService", () => {
  const clock = new ControllableClock(1_000_000);

  it("issues a session-bound token without building a proxy URL", () => {
    const service = new SessionTokenService({ secret: "test-secret" });
    const issued = service.issue("sess-123", { now: () => clock.now() });

    expect(issued.token.length).toBeGreaterThan(0);
    expect(issued.tokenHash).not.toBe(issued.token);
    expect(
      service.validate(issued.token, "sess-123", {
        now: () => clock.now(),
        expectedTokenHash: issued.tokenHash,
      }).ok,
    ).toBe(true);
  });

  it("rejects cross-session tokens", () => {
    const service = new SessionTokenService({ secret: "test-secret" });
    const issued = service.issue("sess-123", { now: () => clock.now() });

    const result = service.validate(issued.token, "sess-456", {
      now: () => clock.now(),
    });

    expect(result.ok).toBe(false);
  });
});
