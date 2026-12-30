// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Observability resources for one SafeBrowse deployment environment
 * (design.md "Components and Interfaces > ObservabilityConstruct").
 *
 * This construct owns the CloudWatch Log Groups that make up the SafeBrowse
 * observability surface:
 *
 *   - The **Audit_Log_Group** — the sink for the Control_Plane's
 *     structured-JSON audit entries (Req 6.1). Its env-qualified name
 *     (`/safebrowse/${env}/audit`, Req 10.3) is injected into every
 *     Control_Plane function via `auditLogGroup.logGroupName` (Req 6.4),
 *     which is why the log group is exposed as a public readonly field for
 *     later constructs to wire against (reference-derived, never a hardcoded
 *     literal — Req 9.3).
 *
 *   - The **API access log group** — created in `prod` only, it is the
 *     destination for the Session_API stage's access logging (Req 4.6). It
 *     is exposed as an *optional* field (`undefined` in `dev`) so the
 *     `ApiConstruct` can conditionally wire access logging without branching
 *     on the environment name itself.
 *
 * Per-environment variation (retention, removal policy, whether the API
 * access log group exists) is read entirely from the injected `EnvConfig`
 * (Req 10.2) rather than from the environment name.
 *
 * The Audit_Log_Group is provisioned **without** any 90-day immutable
 * append-only control: that data-protection hardening is explicitly deferred
 * (Req 6.7 / MicroVM Req 15), so this construct simply does not configure
 * such a control.
 */

import { Stack } from "aws-cdk-lib";
import { PolicyStatement, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { LogGroup } from "aws-cdk-lib/aws-logs";
import { Construct } from "constructs";

import type { EnvConfig } from "../config/env.js";

/** Props for {@link ObservabilityConstruct}. */
export interface ObservabilityConstructProps {
  /** Resolved per-environment configuration (design.md Data Models → EnvConfig). */
  readonly config: EnvConfig;
}

/**
 * Provisions the SafeBrowse observability log groups for one environment.
 */
export class ObservabilityConstruct extends Construct {
  /**
   * The Audit_Log_Group — sink for Control_Plane structured-JSON audit
   * entries (Req 6.1). Its name is injected into every Control_Plane
   * function (Req 6.4). Always present in both environments.
   */
  readonly auditLogGroup: LogGroup;

  /**
   * The API Gateway access log group. Created in `prod` only (Req 4.6);
   * `undefined` in `dev`, where API access logging is disabled
   * (`EnvConfig.apiAccessLogging === false`).
   */
  readonly apiAccessLogGroup?: LogGroup;

  /**
   * Destination for the embed proxy's CloudFront standard (v2) access logs,
   * when `EnvConfig.edgeAccessLogging` is on. CloudFront delivers through
   * CloudWatch Logs vended-log delivery, so the group grants
   * `delivery.logs.amazonaws.com` write access scoped to this account.
   */
  readonly edgeAccessLogGroup?: LogGroup;

  constructor(scope: Construct, id: string, props: ObservabilityConstructProps) {
    super(scope, id);

    const { config } = props;

    // Audit_Log_Group — env-qualified name (Req 10.3, 6.1), per-env retention
    // (dev 30d / prod 365d, Req 6.2/6.3) and removal policy (dev DESTROY /
    // prod RETAIN, Req 6.5/6.6). Deliberately NO 90-day immutable
    // append-only control here — that hardening is deferred (Req 6.7).
    this.auditLogGroup = new LogGroup(this, "AuditLogGroup", {
      logGroupName: `/safebrowse/${config.env}/audit`,
      retention: config.auditRetention,
      removalPolicy: config.dataRemovalPolicy,
    });

    // API access log group — provisioned only where API access logging is
    // enabled (prod; `EnvConfig.apiAccessLogging === true`, Req 4.6). Reads
    // the per-env flag rather than branching on the environment name, and
    // shares the audit log group's per-env retention/removal policy.
    if (config.apiAccessLogging) {
      this.apiAccessLogGroup = new LogGroup(this, "ApiAccessLogGroup", {
        logGroupName: `/safebrowse/${config.env}/api-access`,
        retention: config.auditRetention,
        removalPolicy: config.dataRemovalPolicy,
      });
    }

    if (config.edgeAccessLogging) {
      const stack = Stack.of(this);
      this.edgeAccessLogGroup = new LogGroup(this, "EdgeAccessLogGroup", {
        logGroupName: `/safebrowse/${config.env}/cloudfront-access`,
        retention: config.auditRetention,
        removalPolicy: config.dataRemovalPolicy,
      });
      this.edgeAccessLogGroup.addToResourcePolicy(
        new PolicyStatement({
          principals: [new ServicePrincipal("delivery.logs.amazonaws.com")],
          actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
          // `logGroupArn` already ends in `:*`, so build the stream ARN from the name.
          resources: [
            `arn:${stack.partition}:logs:${stack.region}:${stack.account}:log-group:${this.edgeAccessLogGroup.logGroupName}:log-stream:*`,
          ],
          conditions: {
            StringEquals: { "aws:SourceAccount": stack.account },
            ArnLike: { "aws:SourceArn": `arn:${stack.partition}:logs:${stack.region}:${stack.account}:*` },
          },
        }),
      );
    }
  }
}
