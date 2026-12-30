// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Offline cdk-nag (AwsSolutions) check of the SafeBrowse stack.
 * Usage: npx tsx bin/cdk-nag-check.ts [dev|prod]
 * Exits 1 when any unsuppressed AwsSolutions error remains.
 */
import { App, Validations } from "aws-cdk-lib";
import { AwsSolutionsChecks } from "cdk-nag";

import { resolveEnvConfig, type DeploymentEnvironment } from "../config/env.js";
import { applyNagSuppressions } from "../lib/nag-suppressions.js";
import { SafeBrowseInfraStack } from "../lib/safebrowse-infra-stack.js";
import { TEST_AMPLIFY_APP_DOMAIN, TEST_MICROVM_IMAGE_REF } from "../lib/test-support.js";

const env = (process.argv[2] ?? "dev") as DeploymentEnvironment;
const app = new App({
  context: { microvmImageRef: TEST_MICROVM_IMAGE_REF, amplifyAppDomain: TEST_AMPLIFY_APP_DOMAIN },
});
const stack = new SafeBrowseInfraStack(app, `SafeBrowse-${env}`, {
  stackName: `safebrowse-${env}`,
  env: { account: "111122223333", region: "us-east-1" },
  config: resolveEnvConfig(env),
});
applyNagSuppressions(stack);
Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));

try {
  app.synth();
  console.log(`cdk-nag AwsSolutions (${env}): no unacknowledged errors`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
