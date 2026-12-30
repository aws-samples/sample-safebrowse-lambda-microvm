// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * CDK assertion tests for Cognito callback URLs with Amplify hosting.
 */

import { describe, expect, it } from "vitest";
import { Match, Template } from "aws-cdk-lib/assertions";

import { requireAmplifyAppDomain } from "../lib/cognito-construct.js";
import { resolveEnvConfig } from "../config/env.js";
import { SafeBrowseInfraStack } from "../lib/safebrowse-infra-stack.js";
import {
  TEST_AMPLIFY_APP_DOMAIN as DEFAULT_AMPLIFY_APP_DOMAIN,
  TEST_MICROVM_IMAGE_REF,
  makeTestApp,
  synthStackTemplate,
} from "../lib/test-support.js";
import { App } from "aws-cdk-lib";

function synthWithContext(env: "dev" | "prod", context: Record<string, unknown>): Template {
  const stack = new SafeBrowseInfraStack(makeTestApp(context), `SafeBrowse-${env}`, {
    stackName: `safebrowse-${env}`,
    env: { account: "111122223333", region: "us-east-1" },
    config: resolveEnvConfig(env),
  });
  return Template.fromStack(stack);
}

describe("CognitoConstruct — Amplify callback URLs", () => {
  it("includes only Amplify domain callback URLs in dev by default, so no localhost redirect is trusted", () => {
    const template = synthStackTemplate("dev");
    template.hasResourceProperties("AWS::Cognito::UserPoolClient", {
      CallbackURLs: [`https://${DEFAULT_AMPLIFY_APP_DOMAIN}/callback`],
      LogoutURLs: [`https://${DEFAULT_AMPLIFY_APP_DOMAIN}/`],
    });
    expect(JSON.stringify(template.toJSON())).not.toContain("localhost:5173");
  });

  it("adds localhost callback URLs in dev only with -c allowLocalhostOrigin=true", () => {
    const template = synthWithContext("dev", { allowLocalhostOrigin: "true" });
    template.hasResourceProperties("AWS::Cognito::UserPoolClient", {
      CallbackURLs: Match.arrayWith([
        `https://${DEFAULT_AMPLIFY_APP_DOMAIN}/callback`,
        "http://localhost:5173/callback",
      ]),
      LogoutURLs: Match.arrayWith([
        `https://${DEFAULT_AMPLIFY_APP_DOMAIN}/`,
        "http://localhost:5173/",
      ]),
    });
  });

  it("includes only Amplify domain callback URLs in prod, even with the localhost flag", () => {
    for (const template of [synthStackTemplate("prod"), synthWithContext("prod", { allowLocalhostOrigin: "true" })]) {
      template.hasResourceProperties("AWS::Cognito::UserPoolClient", {
        CallbackURLs: [`https://${DEFAULT_AMPLIFY_APP_DOMAIN}/callback`],
        LogoutURLs: [`https://${DEFAULT_AMPLIFY_APP_DOMAIN}/`],
      });
    }
  });
});

describe("amplifyAppDomain is required", () => {
  it("fails synth when the context value is missing", () => {
    const app = new App({ context: { microvmImageRef: TEST_MICROVM_IMAGE_REF } });
    expect(
      () =>
        new SafeBrowseInfraStack(app, "SafeBrowse-dev", {
          stackName: "safebrowse-dev",
          env: { account: "111122223333", region: "us-east-1" },
          config: resolveEnvConfig("dev"),
        }),
    ).toThrow(/Missing CDK context `amplifyAppDomain`/);
  });

  it.each(["", "https://main.d1.amplifyapp.com", "main.d1.amplifyapp.com/callback", "*.amplifyapp.com", "host:443", "localhost"])(
    "rejects %j",
    (value) => {
      expect(() => requireAmplifyAppDomain(value)).toThrow();
    },
  );

  it("accepts and lower-cases a host name", () => {
    expect(requireAmplifyAppDomain("Main.D1.amplifyapp.com")).toBe("main.d1.amplifyapp.com");
  });
});
