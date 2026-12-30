// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * CDK assertion tests for the `SigningSecretConstruct` — now uses an SSM
 * Parameter Store SecureString (via Custom Resource) instead of Secrets Manager.
 *
 * These tests synthesize the full `SafeBrowseInfraStack` and assert:
 *   - A Custom Resource exists that manages the SSM SecureString parameter
 *   - A Lambda function exists for the Custom Resource handler
 *   - The handler Lambda has SSM permissions to manage the parameter
 *
 * This is Infrastructure-as-Code; per the design doc property-based testing
 * does not apply — these are deterministic assertion tests.
 */

import { Match, Template } from "aws-cdk-lib/assertions";
import * as nodeCrypto from "node:crypto";
import { describe, expect, it } from "vitest";

import { type DeploymentEnvironment } from "../config/env.js";
import { synthStackTemplate } from "./test-support.js";

/**
 * Synthesizes the `SafeBrowseInfraStack` for a given environment and returns
 * the CloudFormation `Template`.
 */
function synthTemplate(env: DeploymentEnvironment): Template {
  return synthStackTemplate(env);
}

describe("SigningSecretConstruct — SSM Parameter Store SecureString", () => {
  describe.each(["dev", "prod"] as const)("env=%s", (env) => {
    const template = synthTemplate(env);

    it("provisions a Custom Resource for secret generation", () => {
      template.hasResourceProperties("AWS::CloudFormation::CustomResource", {
        ParameterName: `/safebrowse/${env}/session-token-signing-key`,
      });
    });

    it("provisions a Lambda function for the Custom Resource handler", () => {
      // The Custom Resource provider creates a Lambda — verify at least one
      // Lambda function exists with the secret-gen naming pattern
      template.hasResourceProperties("AWS::Lambda::Function", {
        FunctionName: `safebrowse-${env}-secret-gen`,
      });
    });

    it("grants SSM permissions to the secret generation Lambda", () => {
      // The handler role should have an IAM policy with SSM actions
      template.hasResourceProperties("AWS::IAM::Policy", {
        PolicyDocument: Match.objectLike({
          Statement: Match.arrayWith([
            Match.objectLike({
              Action: Match.arrayWith(["ssm:PutParameter"]),
              Effect: "Allow",
            }),
          ]),
        }),
      });
    });
  });

  it("does not provision any Secrets Manager secrets", () => {
    const template = synthTemplate("dev");
    template.resourceCountIs("AWS::SecretsManager::Secret", 0);
  });
});

describe("SigningSecretConstruct — an existing signing key parameter is reused, not overwritten", () => {
  const code = (() => {
    const fns = synthTemplate("dev").findResources("AWS::Lambda::Function", {
      Properties: { FunctionName: "safebrowse-dev-secret-gen" },
    });
    const [fn] = Object.values(fns) as { Properties: { Code: { ZipFile: unknown } } }[];
    const zip = fn!.Properties.Code.ZipFile;
    if (typeof zip !== "string") throw new Error("expected an inline handler string");
    return zip;
  })();

  async function runCreate(existing: { Type: string; Value: string } | undefined) {
    const sent: string[] = [];
    class Command {
      constructor(readonly input: unknown) {}
    }
    class GetParameterCommand extends Command {}
    class PutParameterCommand extends Command {}
    class DeleteParameterCommand extends Command {}
    class SSMClient {
      async send(cmd: Command) {
        sent.push(cmd.constructor.name);
        if (cmd instanceof GetParameterCommand) {
          if (existing === undefined) throw Object.assign(new Error("nf"), { name: "ParameterNotFound" });
          return { Parameter: existing };
        }
        return {};
      }
    }
    const fakeRequire = (name: string) =>
      name === "crypto"
        ? nodeCrypto
        : { SSMClient, GetParameterCommand, PutParameterCommand, DeleteParameterCommand };
    const mod = { exports: {} as { handler?: (e: unknown) => Promise<unknown> } };
    new Function("require", "exports", "module", code)(fakeRequire, mod.exports, mod);
    const result = await mod.exports.handler!({
      RequestType: "Create",
      ResourceProperties: { ParameterName: "/safebrowse/dev/session-token-signing-key" },
    });
    return { result, sent };
  }

  it("reuses an existing 64-hex SecureString", async () => {
    const { sent } = await runCreate({ Type: "SecureString", Value: "a".repeat(64) });
    expect(sent).toEqual(["GetParameterCommand"]);
  });

  it("refuses a weak existing value", async () => {
    await expect(runCreate({ Type: "SecureString", Value: "weak" })).rejects.toThrow(/refusing to reuse/);
  });

  it("refuses an existing plaintext String parameter", async () => {
    await expect(runCreate({ Type: "String", Value: "b".repeat(64) })).rejects.toThrow(/refusing to reuse/);
  });

  it("generates a new key when none exists", async () => {
    const { sent } = await runCreate(undefined);
    expect(sent).toEqual(["GetParameterCommand", "PutParameterCommand"]);
  });
});
