// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Unit tests for `resolveEnvConfig` (config/env.ts).
 *
 * Verifies that resolving the `dev` and `prod` environments produces the
 * exact per-environment field values from the design's EnvConfig data model,
 * and that resolving an unsupported environment throws.
 *
 * Requirements: 10.2 (EnvConfig is the single source of per-environment
 * variation). This is Infrastructure-as-Code; per the design doc,
 * property-based testing does not apply — these are deterministic unit tests.
 */

import { describe, it, expect } from "vitest";
import { RemovalPolicy } from "aws-cdk-lib";
import { RetentionDays } from "aws-cdk-lib/aws-logs";

import { resolveEnvConfig } from "./env.js";

describe("resolveEnvConfig", () => {
  it("returns the exact dev field values", () => {
    const config = resolveEnvConfig("dev");

    expect(config.env).toBe("dev");
    expect(config.tablePitr).toBe(false);
    expect(config.dataRemovalPolicy).toBe(RemovalPolicy.DESTROY);
    expect(config.auditRetention).toBe(RetentionDays.ONE_MONTH); // 30 days
    expect(config.apiAccessLogging).toBe(true);
    expect(config.edgeAccessLogging).toBe(true);
  });

  it("returns the exact prod field values", () => {
    const config = resolveEnvConfig("prod");

    expect(config.env).toBe("prod");
    expect(config.tablePitr).toBe(true);
    expect(config.dataRemovalPolicy).toBe(RemovalPolicy.RETAIN);
    expect(config.auditRetention).toBe(RetentionDays.ONE_YEAR); // 365 days
    expect(config.apiAccessLogging).toBe(true);
  });

  it("throws on an unsupported environment value", () => {
    expect(() => resolveEnvConfig("staging")).toThrow();
    expect(() => resolveEnvConfig("")).toThrow();
  });
});
