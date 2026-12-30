#!/usr/bin/env node
// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
/**
 * CDK app entrypoint for the SafeBrowse infrastructure (design.md
 * "Stack structure > App entrypoint").
 *
 * Algorithm:
 *   1. Read the environment selector from CDK context (`-c env=<value>`).
 *   2. Validate it is exactly `dev` or `prod`; otherwise `throw` a
 *      descriptive error naming the offending value BEFORE constructing any
 *      stack. This halts synth and emits no template (Req 1.6, 10.5).
 *   3. Resolve the `EnvConfig` for the selected environment.
 *   4. Instantiate exactly one `SafeBrowseInfraStack` for that environment,
 *      with an env-qualified id `SafeBrowse-${env}` and `stackName`
 *      `safebrowse-${env}`, passing the `EnvConfig` as props (Req 1.2, 1.3,
 *      1.4, 10.1, 10.3).
 */

import { App } from "aws-cdk-lib";

import { resolveEnvConfig } from "../config/env.js";
import { SafeBrowseInfraStack } from "../lib/safebrowse-infra-stack.js";

const app = new App();

// Step 1: read the unvalidated environment selector from CDK context.
const env: unknown = app.node.tryGetContext("env");

// Step 2: validate BEFORE constructing any stack. `resolveEnvConfig` throws a
// descriptive error naming the offending value when `env` is not exactly
// "dev" or "prod" (Req 1.6, 10.5). Because this runs before any `new
// SafeBrowseInfraStack(...)`, an invalid selector emits no template.
//
// `tryGetContext` returns `any`/`unknown` (missing context is `undefined`);
// coerce to string so the thrown message names the offending value clearly
// (e.g. `undefined` for an absent selector).
const config = resolveEnvConfig(env === undefined ? "undefined" : String(env));

// No hardcoded account. Use `-c account=<id>` or the account of the
// current CLI credentials (CDK_DEFAULT_ACCOUNT). Fail closed if neither is
// known so the stack is never synthesized environment-agnostic by accident.
// Region stays us-east-1: Lambda@Edge functions must be created there.
const account =
  (app.node.tryGetContext("account") as string | undefined) ?? process.env["CDK_DEFAULT_ACCOUNT"];
if (account === undefined || !/^\d{12}$/.test(account)) {
  throw new Error(
    'Target AWS account is unknown: pass "-c account=<12-digit id>" or run with AWS credentials.',
  );
}

// Steps 3 & 4: exactly one stack per environment, env-qualified id and name.
new SafeBrowseInfraStack(app, `SafeBrowse-${config.env}`, {
  stackName: `safebrowse-${config.env}`,
  env: { account, region: "us-east-1" },
  config,
});

app.synth();
