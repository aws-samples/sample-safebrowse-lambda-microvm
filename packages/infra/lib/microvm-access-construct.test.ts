// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Unit tests for the isolated `MicroVmAccessConstruct` — the synth-time image
 * digest guard and the create-session sizing/config env-var injection
 * (design.md "MicroVM Access Design", Req 8.1, 8.4, 8.6).
 *
 * The construct is exercised THROUGH the full `SafeBrowseInfraStack` (its only
 * instantiation point), which mirrors real synth: the committed
 * `microvm-image/run-microvm.launch.json` ships the placeholder digest
 * `...@sha256:REPLACE_WITH_PUSHED_DIGEST`, and the construct reads a
 * `microvmImageRef` CDK context override when present.
 *
 * Three behaviors are asserted, all offline (no deploy, no AWS credentials):
 *
 *   - Placeholder throws (Req 8.6): building the stack WITHOUT the
 *     `microvmImageRef` override uses the committed placeholder, so the
 *     synth-time guard throws (naming the unresolved reference) during
 *     construction and NO template is produced.
 *   - Well-formed digest passes (Req 8.1): building the stack WITH a valid
 *     `<name>@sha256:<64 hex>` override does not throw and synthesizes.
 *   - Sizing/config env on create-session (Req 8.4): the create-session
 *     function's env carries MICROVM_PORT `8080`, baseline `2048`/`1`, peak
 *     `4096`/`2`, and the resolved MICROVM_IMAGE_REF; these MICROVM_* vars
 *     appear on NO other Control_Plane function.
 *
 * This is Infrastructure-as-Code; per the design doc property-based testing
 * does not apply — these are deterministic assertion/unit tests.
 *
 * Validates: Requirements 8.1, 8.4, 8.6
 */

import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";

import { resolveEnvConfig, type DeploymentEnvironment } from "../config/env.js";
import { SafeBrowseInfraStack } from "./safebrowse-infra-stack.js";
import {
  makeTestApp,
  synthStackTemplate,
  TEST_AMPLIFY_APP_DOMAIN,
  TEST_MICROVM_IMAGE_REF,
  stableStringify,
} from "./test-support.js";

const LAMBDA_RESOURCE_TYPE = "AWS::Lambda::Function";

/**
 * Returns the `Environment.Variables` object for the Lambda whose
 * `FunctionName` literal matches `functionName`, or `undefined` if that
 * function declares no environment. Throws if the function is not found so a
 * mistyped name fails loudly rather than silently passing.
 */
function envVarsFor(
  template: Template,
  functionName: string,
): Record<string, unknown> | undefined {
  const functions = template.findResources(LAMBDA_RESOURCE_TYPE);
  const match = Object.values(functions).find(
    (resource) => resource.Properties?.FunctionName === functionName,
  );
  if (!match) {
    throw new Error(`No Lambda function found with FunctionName "${functionName}".`);
  }
  return match.Properties?.Environment?.Variables as
    | Record<string, unknown>
    | undefined;
}

describe("MicroVmAccessConstruct — digest guard + sizing config", () => {
  describe("placeholder reference halts synth (Req 8.6)", () => {
    it("throws naming the unresolved placeholder when no override is supplied", () => {
      // A plain `App` has NO `microvmImageRef` context, so the construct falls
      // back to the committed launch.json ref (the placeholder). Construction
      // must throw before any template is emitted.
      expect(() => {
        // eslint-disable-next-line no-new
        new SafeBrowseInfraStack(new App({ context: { amplifyAppDomain: TEST_AMPLIFY_APP_DOMAIN } }), "SafeBrowse-dev", {
          stackName: "safebrowse-dev",
          env: { account: "111122223333", region: "us-east-1" },
          config: resolveEnvConfig("dev"),
        });
      }).toThrow(/REPLACE_WITH_PUSHED_DIGEST|unresolved placeholder/);
    });

    it("produces no synthesizable stack when the guard trips", () => {
      // Because the throw happens in the stack constructor, no stack object —
      // and therefore no CloudFormation template — is produced. Attempting to
      // build it surfaces the same guard error rather than a template.
      const app = new App({ context: { amplifyAppDomain: TEST_AMPLIFY_APP_DOMAIN } });
      expect(() =>
        Template.fromStack(
          new SafeBrowseInfraStack(app, "SafeBrowse-dev", {
            stackName: "safebrowse-dev",
            env: { account: "111122223333", region: "us-east-1" },
            config: resolveEnvConfig("dev"),
          }),
        ),
      ).toThrow(/REPLACE_WITH_PUSHED_DIGEST|unresolved placeholder/);
    });

    it("throws on a malformed override digest", () => {
      // A well-formed-looking but invalid ref must also be rejected by the
      // same guard (it is neither a concrete @sha256:<64 hex> nor the
      // placeholder string, but still fails IMAGE_DIGEST_PATTERN).
      const app = makeTestApp({ microvmImageRef: "not-a-digest" });
      expect(() => {
        // eslint-disable-next-line no-new
        new SafeBrowseInfraStack(app, "SafeBrowse-dev", {
          stackName: "safebrowse-dev",
          env: { account: "111122223333", region: "us-east-1" },
          config: resolveEnvConfig("dev"),
        });
      }).toThrow(/unresolved placeholder|not-a-digest/);
    });
  });

  describe("well-formed digest passes the guard (Req 8.1)", () => {
    it.each(["dev", "prod"] as const)(
      "env=%s: synthesizes without throwing when a valid @sha256 override is supplied",
      (env: DeploymentEnvironment) => {
        expect(() => synthStackTemplate(env)).not.toThrow();

        const template = synthStackTemplate(env);
        // Sanity: the five Control_Plane Lambdas are present; old WS gateway
        // handlers and stream-token are gone.
        for (const suffix of [
          "create-session",
          "get-session",
          "delete-session",
          "list-sessions",
        ]) {
          template.hasResourceProperties(LAMBDA_RESOURCE_TYPE, {
            FunctionName: `safebrowse-${env}-${suffix}`,
          });
        }
        const functions = template.findResources(LAMBDA_RESOURCE_TYPE);
        const functionNames = Object.values(functions)
          .map((fn) => fn.Properties?.FunctionName)
          .filter((name): name is string => typeof name === "string");
        expect(functionNames).not.toContain(`safebrowse-${env}-stream-token`);
        // The legacy bearer-trusting authorizer is no longer deployed.
        expect(functionNames).not.toContain(`safebrowse-${env}-authorizer`);
      },
    );
  });

  describe("sizing/config env is injected onto create-session only (Req 8.4)", () => {
    it.each(["dev", "prod"] as const)(
      "env=%s: create-session carries port 3000, baseline 2048/1, peak 4096/2, and the resolved image ref",
      (env: DeploymentEnvironment) => {
        const template = synthStackTemplate(env);

        const createEnv = envVarsFor(template, `safebrowse-${env}-create-session`);
        expect(createEnv).toMatchObject({
          MICROVM_IMAGE_REF: TEST_MICROVM_IMAGE_REF,
          MICROVM_PORT: "3000",
          MICROVM_BASELINE_MEM_MB: "2048",
          MICROVM_BASELINE_VCPU: "1",
          MICROVM_PEAK_MEM_MB: "4096",
          MICROVM_PEAK_VCPU: "2",
        });
      },
    );

    it.each(["dev", "prod"] as const)(
      "env=%s: MICROVM_* vars appear on no other Control_Plane function",
      (env: DeploymentEnvironment) => {
        const template = synthStackTemplate(env);

        const microVmKeys = [
          "MICROVM_IMAGE_REF",
          "MICROVM_IMAGE_REFS",
          "MICROVM_PORT",
          "MICROVM_BASELINE_MEM_MB",
          "MICROVM_BASELINE_VCPU",
          "MICROVM_PEAK_MEM_MB",
          "MICROVM_PEAK_VCPU",
        ];

        for (const suffix of ["get-session", "delete-session", "list-sessions"]) {
          const vars = envVarsFor(template, `safebrowse-${env}-${suffix}`) ?? {};
          for (const key of microVmKeys) {
            expect(vars).not.toHaveProperty(key);
          }
        }
      },
    );
  });
});

describe("MicroVM IAM is scoped to the SafeBrowse image ARN", () => {
  it("derives exact ARNs for ARN and digest refs", async () => {
    const { microVmImageResourceArns } = await import("./microvm-access-construct.js");
    expect(
      microVmImageResourceArns(
        "arn:aws:lambda:us-east-1:111122223333:microvm-image:sb-img",
        "999999999999",
        "aws",
        ["us-east-1"],
      ),
    ).toEqual([
      "arn:aws:lambda:us-east-1:111122223333:microvm-image:sb-img",
      "arn:aws:lambda:us-east-1:111122223333:microvm-image:sb-img:*",
    ]);
    expect(
      microVmImageResourceArns("sb-img@sha256:" + "0".repeat(64), "111122223333", "aws", [
        "us-east-1",
        "eu-west-1",
      ]),
    ).toEqual([
      "arn:aws:lambda:us-east-1:111122223333:microvm-image:sb-img",
      "arn:aws:lambda:us-east-1:111122223333:microvm-image:sb-img:*",
      "arn:aws:lambda:eu-west-1:111122223333:microvm-image:sb-img",
      "arn:aws:lambda:eu-west-1:111122223333:microvm-image:sb-img:*",
    ]);
  });

  it("only PassNetworkConnector keeps Resource '*'", () => {
    const template = synthStackTemplate("dev");
    const statements = Object.values(template.findResources("AWS::IAM::Policy")).flatMap(
      (p) =>
        (p as { Properties: { PolicyDocument: { Statement: { Action: unknown; Resource: unknown }[] } } })
          .Properties.PolicyDocument.Statement,
    );
    const microvm = statements.filter((st) =>
      [st.Action].flat().some((a) => typeof a === "string" && /Microvm|NetworkConnector/.test(a)),
    );
    // create-session Run+Get, PassNetworkConnector, delete-session Terminate,
    // resolve-embed-token CreateMicrovmAuthToken.
    expect(microvm.length).toBe(4);
    for (const st of microvm) {
      const actions = [st.Action].flat();
      if (actions.includes("lambda:PassNetworkConnector")) {
        expect(actions).toEqual(["lambda:PassNetworkConnector"]);
        expect(st.Resource).toBe("*");
      } else {
        expect(stableStringify(st.Resource)).toContain(":microvm-image:safebrowse-browser-runtime");
        expect(st.Resource).not.toBe("*");
      }
    }
  });

  it("only resolve-embed-token may mint MicroVM auth tokens", () => {
    const template = synthStackTemplate("dev");
    const policies = Object.values(template.findResources("AWS::IAM::Policy")) as {
      Properties: { Roles: unknown[]; PolicyDocument: { Statement: { Action: unknown }[] } };
    }[];
    const minting = policies.filter((p) =>
      p.Properties.PolicyDocument.Statement.some((st) =>
        [st.Action].flat().includes("lambda:CreateMicrovmAuthToken"),
      ),
    );
    expect(minting).toHaveLength(1);
    expect(stableStringify(minting[0]!.Properties.Roles)).toMatch(/ResolveEmbedToken/i);
    expect(stableStringify(minting[0]!.Properties.Roles)).not.toMatch(/CreateSession/i);
  });
});
