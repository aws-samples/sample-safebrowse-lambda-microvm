// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/** Separate signing keys, least-privilege reads, no ARN wildcards. */
import { describe, expect, it } from "vitest";

import { synthStackTemplate } from "./test-support.js";

type Statement = { Action: unknown; Resource: unknown };

describe("signing key scoping", () => {
  const template = synthStackTemplate("dev");
  const roles = template.findResources("AWS::IAM::Role");
  const policies = template.findResources("AWS::IAM::Policy");

  /** Role logical id → function name suffix via RoleName `safebrowse-dev-<fn>-role`. */
  function statementsForFunction(fn: string): Statement[] {
    const roleId = Object.entries(roles).find(
      ([, r]) => (r as { Properties: { RoleName?: string } }).Properties.RoleName === `safebrowse-dev-${fn}-role`,
    )?.[0];
    expect(roleId, fn).toBeDefined();
    return Object.values(policies)
      .filter((p) =>
        JSON.stringify((p as { Properties: { Roles: unknown } }).Properties.Roles).includes(roleId!),
      )
      .flatMap((p) => (p as { Properties: { PolicyDocument: { Statement: Statement[] } } }).Properties.PolicyDocument.Statement);
  }

  function readsParam(fn: string, key: string): boolean {
    return statementsForFunction(fn).some(
      (st) =>
        [st.Action].flat().some((a) => String(a).startsWith("ssm:GetParameter")) &&
        JSON.stringify(st.Resource).includes(key),
    );
  }

  it("provisions a separate embed-token key", () => {
    template.hasResourceProperties("AWS::CloudFormation::CustomResource", {
      ParameterName: "/safebrowse/dev/embed-token-signing-key",
    });
  });

  it.each([
    ["create-session", true, false],
    ["create-embed-token", false, true],
    ["resolve-embed-token", false, true],
    ["get-session", false, false],
    ["delete-session", false, false],
    ["list-sessions", false, false],
  ])("%s: session key=%s embed key=%s", (fn, session, embed) => {
    expect(readsParam(fn, "session-token-signing-key")).toBe(session);
    expect(readsParam(fn, "embed-token-signing-key")).toBe(embed);
  });

  it("custom-resource SSM permissions name this stack's region and account", () => {
    const ssmWrite = Object.values(policies)
      .flatMap((p) => (p as { Properties: { PolicyDocument: { Statement: Statement[] } } }).Properties.PolicyDocument.Statement)
      .filter((st) => [st.Action].flat().includes("ssm:PutParameter"));
    expect(ssmWrite).toHaveLength(2);
    for (const st of ssmWrite) {
      const resource = JSON.stringify(st.Resource);
      expect(resource).not.toContain("ssm:*:*");
      expect(resource).toContain("us-east-1");
    }
  });
});
