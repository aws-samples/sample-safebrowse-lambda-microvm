// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * CDK assertion tests for the SafeBrowse `Session_Table`
 * ({@link SessionTableConstruct}, wired via {@link SafeBrowseInfraStack}).
 *
 * Two template invariants are asserted against the offline-synthesized
 * CloudFormation template (no deploy, no AWS credentials):
 *
 *   - Template Invariant 1 (Schema): the `AWS::DynamoDB::Table` uses `pk` as
 *     its single HASH partition key of type `S`, has no range/sort key, and
 *     declares `TimeToLiveSpecification { AttributeName: 'ttl', Enabled: true }`.
 *     This shape is identical across both environments (Req 2.1, 2.2).
 *
 *   - Template Invariant 8 (Per-env): point-in-time recovery and the
 *     table's removal disposition vary by environment — `prod` has PITR
 *     enabled and a `Retain` DeletionPolicy/UpdateReplacePolicy, while `dev`
 *     has PITR disabled and a `Delete` DeletionPolicy/UpdateReplacePolicy
 *     (Req 2.5, 2.6, 11.4).
 *
 * `DeletionPolicy` / `UpdateReplacePolicy` are resource-level attributes
 * (siblings of `Properties`), so they are asserted via
 * `template.hasResource(...)` rather than `hasResourceProperties(...)`.
 *
 * This is Infrastructure-as-Code, so property-based testing does not apply
 * (see design → Property-Based Testing Applicability); these are
 * deterministic assertion tests using `aws-cdk-lib/assertions`.
 *
 * Validates: Requirements 2.1, 2.2, 2.5, 2.6, 11.4
 */

import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, it } from "vitest";

import { type DeploymentEnvironment } from "../config/env.js";
import { synthStackTemplate } from "./test-support.js";

/**
 * Synthesizes the `SafeBrowseInfraStack` for one environment offline and
 * returns the assertable `Template`. Delegates to the shared test helper,
 * which mirrors how the app entrypoint constructs the stack (resolved
 * `EnvConfig`, env-qualified stack name) and supplies the MicroVM image-digest
 * override so the synth-time guard passes offline.
 */
function templateFor(env: DeploymentEnvironment): Template {
  return synthStackTemplate(env);
}

describe("SessionTableConstruct — Session_Table template invariants", () => {
  describe("Invariant 1 (Schema): shape is identical across environments", () => {
    it.each(["dev", "prod"] as const)(
      "env=%s: pk HASH key of type S, no range key, and ttl TTL",
      (env) => {
        const template = templateFor(env);

        // Exactly one Session_Table is provisioned per environment.
        template.resourceCountIs("AWS::DynamoDB::Table", 1);

        template.hasResourceProperties("AWS::DynamoDB::Table", {
          // `pk` (STRING) is the partition key (Req 2.1). Additional
          // attributes (userId, createdAt) are defined for the GSI (Req 11.2).
          AttributeDefinitions: Match.arrayWith([
            { AttributeName: "pk", AttributeType: "S" },
          ]),
          // `pk` is the sole HASH key; the exact single-element array means
          // no RANGE/sort key is present (Req 2.1).
          KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }],
          // Epoch-seconds TTL for automatic session expiry (Req 2.2).
          TimeToLiveSpecification: {
            AttributeName: "ttl",
            Enabled: true,
          },
        });
      },
    );
  });

  describe("Invariant 8 (Per-env): PITR + removal disposition vary by env", () => {
    it("prod: PITR enabled and Retain deletion/replace policy", () => {
      const template = templateFor("prod");

      template.hasResource("AWS::DynamoDB::Table", {
        DeletionPolicy: "Retain",
        UpdateReplacePolicy: "Retain",
        Properties: Match.objectLike({
          PointInTimeRecoverySpecification: {
            PointInTimeRecoveryEnabled: true,
          },
        }),
      });
    });

    it("dev: PITR disabled and Delete deletion/replace policy", () => {
      const template = templateFor("dev");

      template.hasResource("AWS::DynamoDB::Table", {
        DeletionPolicy: "Delete",
        UpdateReplacePolicy: "Delete",
        Properties: Match.objectLike({
          // `dev` synthesizes an explicit `false` (not an omitted spec).
          PointInTimeRecoverySpecification: {
            PointInTimeRecoveryEnabled: false,
          },
        }),
      });
    });
  });
});
