// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Shared offline test helpers for synthesizing {@link SafeBrowseInfraStack}.
 *
 * The stack's last construct — {@link MicroVmAccessConstruct} — applies a
 * synth-time image-digest guard that reads
 * `microvm-image/run-microvm.launch.json` and **throws** on the committed
 * placeholder digest (`REPLACE_WITH_PUSHED_DIGEST`) unless a concrete
 * `<name>@sha256:<64 hex>` reference is supplied via the `microvmImageRef` CDK
 * context override (see `microvm-access-construct.ts`, Req 8.1/8.6).
 *
 * That guard is correct production behavior: `cdk synth` without a pinned
 * digest halts before any template is emitted. For offline synth/assertion
 * tests we don't want to mutate the committed placeholder, so these helpers
 * build the `App` with a well-formed override digest (all-zero 64-hex) in
 * context. This lets full-stack tests synthesize a template without weakening
 * any assertion or touching the construct source.
 *
 * This is Infrastructure-as-Code; per the design doc property-based testing
 * does not apply — the callers are deterministic assertion/unit tests.
 */

import { EmbedTokenService } from "@safebrowse/control-plane";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";

import { resolveEnvConfig, type DeploymentEnvironment } from "../config/env.js";
import { SafeBrowseInfraStack } from "./safebrowse-infra-stack.js";

/**
 * A well-formed placeholder MicroVM image digest used ONLY by offline tests to
 * satisfy the {@link MicroVmAccessConstruct} synth-time digest guard. It is a
 * concrete `<name>@sha256:<64 lowercase hex>` reference (64 zeros), so it
 * passes the guard's `IMAGE_DIGEST_PATTERN` without being a real published
 * image. The committed `run-microvm.launch.json` placeholder is left untouched.
 */
/** Amplify host name used only by offline tests and the cdk-nag check. */
export const TEST_AMPLIFY_APP_DOMAIN = "main.d111111111111.amplifyapp.com";

export const TEST_MICROVM_IMAGE_REF =
  "safebrowse-browser-runtime@sha256:0000000000000000000000000000000000000000000000000000000000000000";

/**
 * Builds a fresh CDK `App` with the `microvmImageRef` override in context so
 * the MicroVM digest guard passes during offline synth. Any `extraContext`
 * entries (e.g. the entrypoint `env` selector) are merged in and take
 * precedence over nothing but the override key is always present unless
 * explicitly overridden by the caller.
 */
export function makeTestApp(extraContext: Record<string, unknown> = {}): App {
  return new App({
    context: {
      microvmImageRef: TEST_MICROVM_IMAGE_REF,
      amplifyAppDomain: TEST_AMPLIFY_APP_DOMAIN,
      ...extraContext,
    },
  });
}

/**
 * Synthesizes the full {@link SafeBrowseInfraStack} for one environment offline
 * (with the MicroVM digest override applied) and returns the assertable
 * `Template`. Mirrors how the app entrypoint constructs the stack: the resolved
 * `EnvConfig`, an env-qualified id, and an env-qualified `stackName`.
 */
export function synthStackTemplate(env: DeploymentEnvironment): Template {
  const app = makeTestApp();
  const stack = new SafeBrowseInfraStack(app, `SafeBrowse-${env}`, {
    stackName: `safebrowse-${env}`,
    env: { account: "111122223333", region: "us-east-1" },
    config: resolveEnvConfig(env),
  });
  return Template.fromStack(stack);
}

/**
 * A real, currently valid embed token (HMAC with a test key) so edge
 * tests pass the format pre-check exactly as production tokens would.
 */
export function plausibleEmbedToken(nowMs: number = Date.now()): string {
  return new EmbedTokenService({ secret: "edge-test-secret" }).issue({
    sessionId: "sess-1",
    userId: "user-1",
    now: () => nowMs,
  }).token;
}

/**
 * Deterministic JSON serialization for template assertions: object keys are
 * emitted in sorted order, so string matching does not depend on key order.
 */
export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "string") return `"${value.replace(/["\\]/g, "\\$&")}"`;
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((k) => `${stableStringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`);
  return `{${entries.join(",")}}`;
}
