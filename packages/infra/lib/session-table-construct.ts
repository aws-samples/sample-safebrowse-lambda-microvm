// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Provisions the SafeBrowse `Session_Table` — the DynamoDB table that backs
 * session records for one deployment environment (design.md
 * "SessionTableConstruct", Req 2.x).
 *
 * Single responsibility: own the `Session_Table` and expose it as a
 * reference so downstream constructs wire to it by resource attribute
 * (`table.tableName`) and scope IAM via `table.grantReadWriteData` /
 * `grantReadData` rather than hardcoding a name or ARN (Req 2.7, 9.3).
 *
 * Per-environment variation is read from the resolved {@link EnvConfig}
 * (Req 10.2): point-in-time recovery is enabled in `prod` and disabled in
 * `dev` (Req 2.5/2.6), and the removal policy is `RETAIN` in `prod` /
 * `DESTROY` in `dev` (Req 2.5/2.6). The table name is env-qualified
 * (Req 10.3) so the two environments never collide.
 */

import {
  AttributeType,
  BillingMode,
  ProjectionType,
  Table,
} from "aws-cdk-lib/aws-dynamodb";
import { Construct } from "constructs";

import type { EnvConfig } from "../config/env.js";

/** Props for {@link SessionTableConstruct}. */
export interface SessionTableConstructProps {
  /** Resolved per-environment configuration (design.md Data Models → EnvConfig). */
  readonly config: EnvConfig;
}

/**
 * Owns the DynamoDB `Session_Table` for a single deployment environment.
 */
export class SessionTableConstruct extends Construct {
  /**
   * The provisioned `Session_Table`. Exposed for reference-based wiring
   * (`table.tableName` injected into Lambda/Fargate env) and least-privilege
   * IAM grants (`grantReadWriteData` / `grantReadData`) (Req 2.7, 9.3).
   */
  readonly table: Table;

  constructor(scope: Construct, id: string, props: SessionTableConstructProps) {
    super(scope, id);

    const { config } = props;

    this.table = new Table(this, "SessionTable", {
      // Env-qualified so `dev` and `prod` tables never collide (Req 10.3).
      tableName: `safebrowse-sessions-${config.env}`,
      // Partition key `pk` (STRING), no sort key (Req 2.1).
      partitionKey: { name: "pk", type: AttributeType.STRING },
      // Epoch-seconds TTL attribute for automatic session expiry (Req 2.2).
      timeToLiveAttribute: "ttl",
      // On-demand billing for both environments (Req 2.3).
      billingMode: BillingMode.PAY_PER_REQUEST,
      // Point-in-time recovery: prod true / dev false (Req 2.5/2.6). Uses the
      // non-deprecated `pointInTimeRecoverySpecification` shape; behavior is
      // identical to the deprecated `pointInTimeRecovery` boolean.
      pointInTimeRecoverySpecification: {
        pointInTimeRecoveryEnabled: config.tablePitr,
      },
      // Removal policy: prod RETAIN / dev DESTROY (Req 2.5/2.6).
      removalPolicy: config.dataRemovalPolicy,
    });

    // GSI for querying sessions by userId (Req 11.2).
    // Enables the GET /sessions endpoint to list all sessions for a user.
    this.table.addGlobalSecondaryIndex({
      indexName: "userId-index",
      partitionKey: { name: "userId", type: AttributeType.STRING },
      sortKey: { name: "createdAt", type: AttributeType.STRING },
      projectionType: ProjectionType.ALL,
    });
  }
}
