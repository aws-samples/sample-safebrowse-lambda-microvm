// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Abuse-protection thresholds (WAF rate limits, resolver reserved
 * concurrency, alarm thresholds). Defaults per environment; every value can be
 * overridden with CDK context, e.g. `-c wafPerIpRateLimit=1500`.
 *
 * Limits enforced here come from the AWS docs:
 * - WAF rate-based rule: limit >= 10; evaluation window 60, 120, 300 or 600 s.
 * - Lambda reserved concurrency must leave >= 100 unreserved in the account;
 *   that depends on the account quota, so it is checked at deploy time by
 *   Lambda, not here (see the fix report).
 */
import type { DeploymentEnvironment } from "./env.js";

export interface AbuseLimits {
  /** Max requests per client IP per evaluation window on the embed proxy. */
  readonly wafPerIpRateLimit: number;
  /**
   * Max requests across all clients per evaluation window that are
   * neither a one-time `/embed/` exchange nor carry a well-formed viewer
   * cookie. The edge rejects all of these anyway, so blocking them globally
   * cannot stop a legitimate user. Action Block.
   */
  readonly wafGlobalRateLimit: number;
  /** Per-IP limit on `/embed/` exchanges (one per session open + retries). Block. */
  readonly wafEmbedPerIpRateLimit: number;
  /** Global threshold on `/embed/` exchanges. Count + alarm only. */
  readonly wafEmbedGlobalCountRateLimit: number;
  /**
   * Threshold of the all-requests global rule. Action Count (alarm only),
   * so it can never block established sessions.
   */
  readonly wafGlobalCountRateLimit: number;
  /** WAF evaluation window in seconds. */
  readonly wafEvaluationWindowSec: 60 | 120 | 300 | 600;
  /** Reserved (and maximum) concurrency of the resolve-embed-token Lambda. */
  readonly resolverReservedConcurrency: number;
  /** Alarm when the HTTP API returns at least this many 4xx (incl. 429) per minute. */
  readonly api4xxAlarmPerMinute: number;
  /** Alarm when the HTTP API returns at least this many 5xx per minute. */
  readonly api5xxAlarmPerMinute: number;
  /** Alarm when the resolver is throttled at least this many times per minute. */
  readonly resolverThrottleAlarmPerMinute: number;
  /** Alarm when resolver concurrency reaches this fraction of its reservation. */
  readonly resolverConcurrencyAlarmRatio: number;
}

export const ABUSE_LIMIT_DEFAULTS: Record<DeploymentEnvironment, AbuseLimits> = {
  dev: {
    wafPerIpRateLimit: 1000,
    wafGlobalRateLimit: 5_000,
    wafGlobalCountRateLimit: 10_000,
    wafEmbedPerIpRateLimit: 100,
    wafEmbedGlobalCountRateLimit: 2_000,
    wafEvaluationWindowSec: 300,
    resolverReservedConcurrency: 10,
    api4xxAlarmPerMinute: 100,
    api5xxAlarmPerMinute: 10,
    resolverThrottleAlarmPerMinute: 1,
    resolverConcurrencyAlarmRatio: 0.8,
  },
  prod: {
    wafPerIpRateLimit: 2000,
    wafGlobalRateLimit: 20_000,
    wafGlobalCountRateLimit: 50_000,
    wafEmbedPerIpRateLimit: 100,
    wafEmbedGlobalCountRateLimit: 10_000,
    wafEvaluationWindowSec: 300,
    resolverReservedConcurrency: 50,
    api4xxAlarmPerMinute: 500,
    api5xxAlarmPerMinute: 20,
    resolverThrottleAlarmPerMinute: 1,
    resolverConcurrencyAlarmRatio: 0.8,
  },
};

const WAF_WINDOWS = [60, 120, 300, 600] as const;
const WAF_MIN_LIMIT = 10;

type ContextReader = (key: string) => unknown;

function intFrom(read: ContextReader, key: string, fallback: number, min: number): number {
  const raw = read(key);
  if (raw === undefined || raw === null || raw === "") return fallback;
  const value = typeof raw === "number" ? raw : Number(String(raw));
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`CDK context "${key}" must be an integer >= ${min}, got "${String(raw)}"`);
  }
  return value;
}

/** Resolve the limits for an environment, applying validated context overrides. */
export function resolveAbuseLimits(env: DeploymentEnvironment, read: ContextReader = () => undefined): AbuseLimits {
  const d = ABUSE_LIMIT_DEFAULTS[env];
  const window = intFrom(read, "wafEvaluationWindowSec", d.wafEvaluationWindowSec, 60);
  if (!(WAF_WINDOWS as readonly number[]).includes(window)) {
    throw new Error(`CDK context "wafEvaluationWindowSec" must be one of ${WAF_WINDOWS.join(", ")}, got "${window}"`);
  }
  const ratioRaw = read("resolverConcurrencyAlarmRatio");
  const ratio = ratioRaw === undefined || ratioRaw === "" ? d.resolverConcurrencyAlarmRatio : Number(ratioRaw);
  if (!(ratio > 0 && ratio <= 1)) {
    throw new Error(`CDK context "resolverConcurrencyAlarmRatio" must be in (0, 1], got "${String(ratioRaw)}"`);
  }
  return {
    wafPerIpRateLimit: intFrom(read, "wafPerIpRateLimit", d.wafPerIpRateLimit, WAF_MIN_LIMIT),
    wafGlobalRateLimit: intFrom(read, "wafGlobalRateLimit", d.wafGlobalRateLimit, WAF_MIN_LIMIT),
    wafGlobalCountRateLimit: intFrom(read, "wafGlobalCountRateLimit", d.wafGlobalCountRateLimit, WAF_MIN_LIMIT),
    wafEmbedPerIpRateLimit: intFrom(read, "wafEmbedPerIpRateLimit", d.wafEmbedPerIpRateLimit, WAF_MIN_LIMIT),
    wafEmbedGlobalCountRateLimit: intFrom(read, "wafEmbedGlobalCountRateLimit", d.wafEmbedGlobalCountRateLimit, WAF_MIN_LIMIT),
    wafEvaluationWindowSec: window as AbuseLimits["wafEvaluationWindowSec"],
    resolverReservedConcurrency: intFrom(read, "resolverReservedConcurrency", d.resolverReservedConcurrency, 1),
    api4xxAlarmPerMinute: intFrom(read, "api4xxAlarmPerMinute", d.api4xxAlarmPerMinute, 1),
    api5xxAlarmPerMinute: intFrom(read, "api5xxAlarmPerMinute", d.api5xxAlarmPerMinute, 1),
    resolverThrottleAlarmPerMinute: intFrom(read, "resolverThrottleAlarmPerMinute", d.resolverThrottleAlarmPerMinute, 1),
    resolverConcurrencyAlarmRatio: ratio,
  };
}
