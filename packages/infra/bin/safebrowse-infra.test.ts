// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Unit tests for the CDK app entrypoint's environment selection and
 * fail-fast validation (`bin/safebrowse-infra.ts`).
 *
 * Requirements under test:
 *   - Req 1.6: an absent or invalid Deployment_Environment selector halts
 *     synthesis, produces no CloudFormation template, and returns an error
 *     identifying the missing/invalid value.
 *   - Req 10.5: only `dev` and `prod` are permitted; any other selector is
 *     rejected before any stack is constructed.
 *
 * `bin/safebrowse-infra.ts` is a side-effecting script (it constructs an
 * `App`, resolves the selector, instantiates one stack, and calls
 * `app.synth()` on import). To test the selection + fail-fast behavior
 * deterministically and offline, these tests reproduce the entrypoint's
 * exact selection expression against a freshly-constructed `App` per case:
 *
 *   const env = app.node.tryGetContext("env");
 *   const config = resolveEnvConfig(env === undefined ? "undefined" : String(env));
 *   new SafeBrowseInfraStack(app, `SafeBrowse-${config.env}`, { ... });
 *
 * `resolveEnvConfig` is the actual validation gate the entrypoint uses, so
 * asserting against it (plus confirming no stack/template is produced on the
 * app when it throws) faithfully covers the entrypoint's fail-fast contract.
 *
 * This is Infrastructure-as-Code, so property-based testing does not apply
 * (see design → Property-Based Testing Applicability); these are
 * deterministic unit tests using `aws-cdk-lib/assertions`.
 *
 * Validates: Requirements 1.6, 10.5
 */

import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";

import { resolveEnvConfig } from "../config/env.js";
import { SafeBrowseInfraStack } from "../lib/safebrowse-infra-stack.js";
import { makeTestApp } from "../lib/test-support.js";

/** Sentinel for the "no selector supplied at all" case (absent context). */
const ABSENT = Symbol("absent");

/**
 * Reproduces the entrypoint's selection + stack-construction logic for a
 * given raw context selector, returning the constructed `App` and the
 * synthesized `Template` for the single stack.
 *
 * Mirrors `bin/safebrowse-infra.ts` exactly:
 *   - absent context selector coerces to the string `"undefined"`;
 *   - any present value is stringified;
 *   - `resolveEnvConfig` validates before any stack is constructed.
 *
 * Throws (from `resolveEnvConfig`) for any selector other than `dev`/`prod`,
 * before a `SafeBrowseInfraStack` is added to the app.
 */
function synthForSelector(rawEnv: unknown): {
  app: App;
  template: Template;
} {
  // Build the App exactly as the entrypoint would, plus the MicroVM
  // image-digest override in context so the last construct's synth-time guard
  // passes offline (the committed launch.json ships a placeholder digest).
  const app =
    rawEnv === ABSENT ? makeTestApp() : makeTestApp({ env: rawEnv });

  // Exact entrypoint selection expression.
  const env: unknown = app.node.tryGetContext("env");
  const config = resolveEnvConfig(env === undefined ? "undefined" : String(env));

  const stack = new SafeBrowseInfraStack(app, `SafeBrowse-${config.env}`, {
    stackName: `safebrowse-${config.env}`,
    env: { account: "111122223333", region: "us-east-1" },
    config,
  });

  return { app, template: Template.fromStack(stack) };
}

/**
 * Attempts the entrypoint's selection for a selector expected to be
 * rejected, capturing the thrown error and confirming no stack was added to
 * the app (i.e. no template is produced).
 */
function attemptRejectedSelector(rawEnv: unknown): {
  error: Error | undefined;
  stackCount: number;
} {
  // Rejected selectors throw in `resolveEnvConfig` before any stack is
  // constructed, so the MicroVM override is irrelevant here — but we build the
  // App the same way for parity with `synthForSelector`.
  const app =
    rawEnv === ABSENT ? makeTestApp() : makeTestApp({ env: rawEnv });

  let error: Error | undefined;
  try {
    const env: unknown = app.node.tryGetContext("env");
    const config = resolveEnvConfig(
      env === undefined ? "undefined" : String(env),
    );
    // Should be unreachable for rejected selectors.
    new SafeBrowseInfraStack(app, `SafeBrowse-${config.env}`, {
      stackName: `safebrowse-${config.env}`,
      env: { account: "111122223333", region: "us-east-1" },
      config,
    });
  } catch (err) {
    error = err as Error;
  }

  // No SafeBrowseInfraStack should have been constructed on the app.
  const stackCount = app.node
    .findAll()
    .filter((c) => c instanceof SafeBrowseInfraStack).length;

  return { error, stackCount };
}

describe("app entrypoint env selection (bin/safebrowse-infra.ts)", () => {
  describe("valid selectors synthesize a template", () => {
    it.each(["dev", "prod"] as const)(
      "synthesizes exactly one stack for env=%s",
      (envName) => {
        const { app, template } = synthForSelector(envName);

        // A template object is produced (synth succeeded, no throw).
        expect(template).toBeDefined();

        // Exactly one SafeBrowseInfraStack exists, named per the entrypoint.
        const stacks = app.node
          .findAll()
          .filter(
            (c): c is SafeBrowseInfraStack =>
              c instanceof SafeBrowseInfraStack,
          );
        expect(stacks).toHaveLength(1);
        expect(stacks[0].stackName).toBe(`safebrowse-${envName}`);
        expect(stacks[0].config.env).toBe(envName);

        // The synthesized template is a well-formed (possibly resource-free)
        // CloudFormation document, confirming synth completed offline.
        const json = template.toJSON();
        expect(json).toHaveProperty("Resources");
      },
    );
  });

  describe("invalid or absent selectors fail fast with no template", () => {
    const cases: Array<{
      name: string;
      raw: unknown;
      /** The offending value the error message must name. */
      offending: string;
    }> = [
      { name: "absent selector", raw: ABSENT, offending: "undefined" },
      { name: "empty-string selector", raw: "", offending: '""' },
      { name: "staging selector", raw: "staging", offending: "staging" },
    ];

    it.each(cases)(
      "$name throws an error naming the value and produces no stack",
      ({ raw, offending }) => {
        const { error, stackCount } = attemptRejectedSelector(raw);

        // An error was thrown (synthesis halted).
        expect(error).toBeInstanceOf(Error);
        // The error names the offending value.
        expect(error?.message).toContain(offending);
        // No stack (and therefore no template) was produced.
        expect(stackCount).toBe(0);
      },
    );
  });
});
