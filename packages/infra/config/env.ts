// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Per-environment configuration for the SafeBrowse infrastructure stack.
 *
 * `EnvConfig` is the single source of per-environment variation (design.md
 * "Data Models > EnvConfig", Req 10.2). It is resolved once in the app
 * entrypoint (`bin/safebrowse-infra.ts`, a later task) from the validated
 * `dev`/`prod` context selector, and threaded through `SafeBrowseInfraStack`
 * as props. Every construct that varies by environment (Session_Table,
 * Audit_Log_Group, and the Session_API access logging) reads its per-env
 * values from this object rather than branching on the environment name
 * itself.
 */

import { RemovalPolicy } from "aws-cdk-lib";
import { RetentionDays } from "aws-cdk-lib/aws-logs";

/** The only two supported deployment environments (Req 1.4, 10.1). */
export type DeploymentEnvironment = "dev" | "prod";

/**
 * Per-environment configuration object.
 */
export interface EnvConfig {
  /** Naming qualifier applied to every resource (Req 10.3). */
  readonly env: DeploymentEnvironment;
  /** DynamoDB point-in-time recovery for the Session_Table (Req 2.5, 2.6). */
  readonly tablePitr: boolean;
  /**
   * Removal policy applied to the Session_Table, the Audit_Log_Group, and
   * the Signing_Secret (Req 2.5, 2.6, 6.5, 6.6).
   */
  readonly dataRemovalPolicy: RemovalPolicy;
  /** Audit_Log_Group retention period (Req 6.2, 6.3). */
  readonly auditRetention: RetentionDays;
  /** Whether the Session_API stage has access logging enabled (Req 4.6). */
  readonly apiAccessLogging: boolean;
  /** Whether the embed proxy CloudFront distribution sends standard (v2) access logs. */
  readonly edgeAccessLogging: boolean;
}

/**
 * Per-env field values, encoded from the design's EnvConfig data model
 * table (design.md "Data Models > EnvConfig"):
 *
 * | Field                | dev       | prod      |
 * | -------------------- | --------- | --------- |
 * | tablePitr            | false     | true      |
 * | dataRemovalPolicy    | DESTROY   | RETAIN    |
 * | auditRetention       | 30 days   | 365 days  |
 * | apiAccessLogging     | true      | true      |
 * | edgeAccessLogging    | true      | true      |
 */
const ENV_FIELDS: Record<
  DeploymentEnvironment,
  Omit<EnvConfig, "env">
> = {
  dev: {
    tablePitr: false,
    dataRemovalPolicy: RemovalPolicy.DESTROY,
    auditRetention: RetentionDays.ONE_MONTH, // 30 days (Req 6.2)
    apiAccessLogging: true,
    edgeAccessLogging: true,
  },
  prod: {
    tablePitr: true,
    dataRemovalPolicy: RemovalPolicy.RETAIN,
    auditRetention: RetentionDays.ONE_YEAR, // 365 days (Req 6.3)
    apiAccessLogging: true,
    edgeAccessLogging: true,
  },
};

/**
 * Resolves the full `EnvConfig` for a given `Deployment_Environment`.
 *
 * @param env the deployment environment selector. Accepts `string` (rather
 *   than only `DeploymentEnvironment`) so callers that read an unvalidated
 *   value (e.g. CDK context) can pass it directly; an invalid value throws
 *   before any config is produced.
 * @throws if `env` is not exactly `"dev"` or `"prod"` (Req 1.6, 10.5).
 */
export function resolveEnvConfig(env: string): EnvConfig {
  if (env !== "dev" && env !== "prod") {
    throw new Error(
      `Invalid Deployment_Environment "${env}": expected "dev" or "prod".`,
    );
  }

  return {
    env,
    ...ENV_FIELDS[env],
  };
}
