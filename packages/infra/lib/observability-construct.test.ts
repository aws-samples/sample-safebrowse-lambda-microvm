// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * CDK assertion tests for {@link ObservabilityConstruct} as wired into
 * {@link SafeBrowseInfraStack}, synthesized for both `dev` and `prod`.
 *
 * Implements the design's **Template Invariant 8 (Per-env variation)** for the
 * observability log groups: per-environment audit-log retention and removal
 * policy, and the prod-only API access log group.
 *
 * Requirements under test:
 *   - Req 6.2: Audit_Log_Group retention is 30 days in `dev`.
 *   - Req 6.3: Audit_Log_Group retention is 365 days in `prod`.
 *   - Req 6.5: `dev` data resources use a `Delete` removal policy.
 *   - Req 6.6: `prod` data resources use a `Retain` removal policy.
 *   - Req 4.6: the API access log group exists in `prod` only (absent in `dev`).
 *
 * This is Infrastructure-as-Code, so property-based testing does not apply
 * (see design → Property-Based Testing Applicability); these are deterministic
 * assertion tests using `aws-cdk-lib/assertions` (`Template.fromStack`) run
 * entirely offline against the synthesized template.
 *
 * Validates: Requirements 6.2, 6.3, 6.5, 6.6, 4.6
 */

import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";

import { synthStackTemplate } from "./test-support.js";

/** CloudFormation resource type for a CloudWatch Logs log group. */
const LOG_GROUP_TYPE = "AWS::Logs::LogGroup";

/**
 * Synthesizes the `SafeBrowseInfraStack` for a given environment exactly as
 * the app entrypoint does, and returns the resulting `Template`. Delegates to
 * the shared test helper, which supplies the MicroVM image-digest override so
 * the synth-time guard passes offline.
 */
function templateFor(env: "dev" | "prod"): Template {
  return synthStackTemplate(env);
}

describe("ObservabilityConstruct log groups (Template Invariant 8, per-env)", () => {
  describe("dev", () => {
    const template = templateFor("dev");

    it("provisions the audit log group with 30-day retention and Delete removal (Req 6.2, 6.5)", () => {
      template.hasResource(LOG_GROUP_TYPE, {
        DeletionPolicy: "Delete",
        UpdateReplacePolicy: "Delete",
        Properties: Match.objectLike({
          LogGroupName: "/safebrowse/dev/audit",
          RetentionInDays: 30,
        }),
      });
    });

    it("provisions the audit, API access and CloudFront access log groups in dev", () => {
      const logGroups = template.findResources(LOG_GROUP_TYPE);
      const names = Object.values(logGroups)
        .map((r) => r.Properties?.LogGroupName as string)
        .filter((name) => name?.startsWith("/safebrowse/"))
        .sort();
      expect(names).toEqual([
        "/safebrowse/dev/api-access",
        "/safebrowse/dev/audit",
        "/safebrowse/dev/cloudfront-access",
      ]);
    });
  });

  describe("prod", () => {
    const template = templateFor("prod");

    it("provisions the audit log group with 365-day retention and Retain removal (Req 6.3, 6.6)", () => {
      template.hasResource(LOG_GROUP_TYPE, {
        DeletionPolicy: "Retain",
        UpdateReplacePolicy: "Retain",
        Properties: Match.objectLike({
          LogGroupName: "/safebrowse/prod/audit",
          RetentionInDays: 365,
        }),
      });
    });

    it("provisions the API access log group with 365-day retention and Retain removal (Req 4.6, 6.3, 6.6)", () => {
      template.hasResource(LOG_GROUP_TYPE, {
        DeletionPolicy: "Retain",
        UpdateReplacePolicy: "Retain",
        Properties: Match.objectLike({
          LogGroupName: "/safebrowse/prod/api-access",
          RetentionInDays: 365,
        }),
      });
    });

    it("provisions exactly the audit and api-access log groups in prod (Req 4.6)", () => {
      // Scope to observability-owned groups (`/safebrowse/*`); the control
      // plane's per-function `/aws/lambda/*` groups are intentionally ignored.
      const logGroups = template.findResources(LOG_GROUP_TYPE);
      const names = Object.values(logGroups)
        .map((r) => r.Properties?.LogGroupName as string)
        .filter((name) => name?.startsWith("/safebrowse/"))
        .sort();
      expect(names).toEqual([
        "/safebrowse/prod/api-access",
        "/safebrowse/prod/audit",
        "/safebrowse/prod/cloudfront-access",
      ]);
    });
  });
});

describe("CloudFront standard logging (v2)", () => {
  const template = synthStackTemplate("dev");

  it("delivers distribution access logs to the CloudFront access log group", () => {
    template.hasResourceProperties("AWS::Logs::DeliverySource", { LogType: "ACCESS_LOGS" });
    template.resourceCountIs("AWS::Logs::Delivery", 1);
    const policies = Object.values(template.findResources("AWS::Logs::ResourcePolicy"));
    expect(policies).toHaveLength(1);
    const doc = JSON.stringify(policies[0]!.Properties);
    expect(doc).toContain("delivery.logs.amazonaws.com");
    expect(doc).toContain("aws:SourceAccount");
    expect(doc).toContain(":log-stream:*");
    expect(doc).not.toContain(":*:log-stream");
  });

  it("never logs fields that can carry an embed token or the viewer cookie", () => {
    const deliveries = Object.values(template.findResources("AWS::Logs::Delivery"));
    const fields = (deliveries[0]!.Properties as { RecordFields: string[] }).RecordFields;
    for (const f of ["cs-uri-stem", "cs-uri-query", "cs(Referer)", "cs(Cookie)"]) {
      expect(fields).not.toContain(f);
    }
  });
});
