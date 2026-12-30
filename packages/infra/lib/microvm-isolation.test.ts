// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * CDK assertion tests for MicroVM isolation (Template Invariant 10).
 */

import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";

import { type DeploymentEnvironment } from "../config/env.js";
import { synthStackTemplate } from "./test-support.js";

const IAM_POLICY_TYPE = "AWS::IAM::Policy";
const IAM_ROLE_TYPE = "AWS::IAM::Role";
const LAMBDA_TYPE = "AWS::Lambda::Function";

const MICROVM_RUN = "lambda:RunMicrovm";
const MICROVM_CREATE_AUTH_TOKEN = "lambda:CreateMicrovmAuthToken";
const MICROVM_TERMINATE = "lambda:TerminateMicrovm";

const ENVIRONMENTS = ["dev", "prod"] as const;

function toActionArray(action: unknown): string[] {
  if (typeof action === "string") return [action];
  if (Array.isArray(action)) return action.filter((a): a is string => typeof a === "string");
  return [];
}

function roleIdentifierByLogicalId(template: Template): Map<string, string> {
  const roles = template.findResources(IAM_ROLE_TYPE);
  const map = new Map<string, string>();
  for (const [logicalId, res] of Object.entries(roles)) {
    const roleName = res.Properties?.RoleName;
    map.set(logicalId, typeof roleName === "string" ? roleName : logicalId);
  }
  return map;
}

function policyRoleIdentifiers(
  policyProps: Record<string, unknown> | undefined,
  roleIdentifiers: Map<string, string>,
): string[] {
  const roles = (policyProps?.Roles as Array<{ Ref?: string }> | undefined) ?? [];
  return roles.map((r) => {
    const ref = r?.Ref;
    if (typeof ref === "string" && roleIdentifiers.has(ref)) return roleIdentifiers.get(ref)!;
    return JSON.stringify(r);
  });
}

function microvmActionsByRole(template: Template): Map<string, Set<string>> {
  const roleIdentifiers = roleIdentifierByLogicalId(template);
  const policies = template.findResources(IAM_POLICY_TYPE);
  const byRole = new Map<string, Set<string>>();

  for (const res of Object.values(policies)) {
    const props = res.Properties as Record<string, unknown> | undefined;
    const statements =
      (props?.PolicyDocument as { Statement?: Array<Record<string, unknown>> } | undefined)
        ?.Statement ?? [];

    const microvmActions = statements
      .flatMap((stmt) => toActionArray(stmt.Action))
      .filter((action) => action.startsWith("lambda:") && action.toLowerCase().includes("microvm"));

    if (microvmActions.length === 0) continue;

    for (const roleId of policyRoleIdentifiers(props, roleIdentifiers)) {
      const set = byRole.get(roleId) ?? new Set<string>();
      for (const action of microvmActions) set.add(action);
      byRole.set(roleId, set);
    }
  }

  return byRole;
}

describe("MicroVmAccessConstruct — Template Invariant 10 (MicroVM isolation)", () => {
  describe("Part A — launch/terminate action placement", () => {
    it.each(ENVIRONMENTS)(
      "env=%s: MicroVM actions land only on create/delete-session and resolve-embed-token roles",
      (env: DeploymentEnvironment) => {
        const template = synthStackTemplate(env);
        const byRole = microvmActionsByRole(template);

        const createRole = `safebrowse-${env}-create-session-role`;
        const deleteRole = `safebrowse-${env}-delete-session-role`;

        expect(byRole.get(createRole)?.has(MICROVM_RUN)).toBe(true);
        const resolveRole = `safebrowse-${env}-resolve-embed-token-role`;
        // Create-session no longer mints the JWE; resolve-embed-token
        // mints it on demand and holds no launch/terminate action.
        expect(byRole.get(createRole)?.has(MICROVM_CREATE_AUTH_TOKEN)).toBe(false);
        expect(byRole.get(resolveRole)?.has(MICROVM_CREATE_AUTH_TOKEN)).toBe(true);
        expect(byRole.get(resolveRole)?.has(MICROVM_RUN)).toBe(false);
        expect(byRole.get(resolveRole)?.has(MICROVM_TERMINATE)).toBe(false);
        expect(byRole.get(deleteRole)?.has(MICROVM_TERMINATE)).toBe(true);
        expect(byRole.get(createRole)?.has(MICROVM_TERMINATE)).toBe(false);
        expect([...byRole.keys()].sort()).toEqual([createRole, deleteRole, resolveRole].sort());
      },
    );
  });

  describe("Part B — isolation / removability", () => {
    it.each(ENVIRONMENTS)(
      "env=%s: core non-MicroVM resources are present",
      (env: DeploymentEnvironment) => {
        const template = synthStackTemplate(env);

        template.resourceCountIs("AWS::DynamoDB::Table", 1);
        template.hasResourceProperties("AWS::ApiGatewayV2::Api", {
          ProtocolType: "HTTP",
        });
        template.hasResourceProperties("AWS::Logs::LogGroup", {
          LogGroupName: `/safebrowse/${env}/audit`,
        });
        template.resourceCountIs("AWS::ECS::Service", 0);
        template.hasResourceProperties(LAMBDA_TYPE, {
          FunctionName: `safebrowse-${env}-get-session`,
        });
        template.hasResourceProperties(LAMBDA_TYPE, {
          FunctionName: `safebrowse-${env}-delete-session`,
        });
      },
    );

    it.each(ENVIRONMENTS)(
      "env=%s: MICROVM_* env vars are confined to create-session only",
      (env: DeploymentEnvironment) => {
        const template = synthStackTemplate(env);
        const functions = template.findResources(LAMBDA_TYPE);

        const createFnName = `safebrowse-${env}-create-session`;
        const fnsWithMicrovmEnv: string[] = [];

        for (const res of Object.values(functions)) {
          const fnName = res.Properties?.FunctionName as string | undefined;
          const variables =
            (res.Properties?.Environment as { Variables?: Record<string, unknown> } | undefined)
              ?.Variables ?? {};
          const hasMicrovmVar = Object.keys(variables).some((k) => k.startsWith("MICROVM_"));
          if (hasMicrovmVar && fnName) fnsWithMicrovmEnv.push(fnName);
        }

        expect(fnsWithMicrovmEnv).toEqual([createFnName]);
        template.hasResourceProperties(LAMBDA_TYPE, {
          FunctionName: createFnName,
          Environment: {
            Variables: Match.objectLike({
              MICROVM_IMAGE_REF: Match.anyValue(),
              MICROVM_PORT: "3000",
            }),
          },
        });
      },
    );
  });
});
