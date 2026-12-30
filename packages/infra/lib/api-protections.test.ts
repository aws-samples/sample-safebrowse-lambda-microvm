// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/** Abuse controls (sign-up + throttling) and access logging without token paths. */
import { Match } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { Template } from "aws-cdk-lib/assertions";

import { resolveEnvConfig } from "../config/env.js";
import { ACCESS_LOG_FORMAT } from "./api-construct.js";
import { SafeBrowseInfraStack } from "./safebrowse-infra-stack.js";
import { makeTestApp, synthStackTemplate } from "./test-support.js";

describe("Abuse controls", () => {
  it("disables Cognito self sign-up by default", () => {
    synthStackTemplate("prod").hasResourceProperties("AWS::Cognito::UserPool", {
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
    });
  });

  it("re-enables self sign-up only via -c allowSelfSignUp=true", () => {
    const stack = new SafeBrowseInfraStack(makeTestApp({ allowSelfSignUp: "true" }), "S", {
      env: { account: "111122223333", region: "us-east-1" },
      config: resolveEnvConfig("dev"),
    });
    Template.fromStack(stack).hasResourceProperties("AWS::Cognito::UserPool", {
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: false },
    });
  });

  it("throttles POST /sessions and sets a default route throttle", () => {
    synthStackTemplate("dev").hasResourceProperties("AWS::ApiGatewayV2::Stage", {
      StageName: "$default",
      DefaultRouteSettings: { ThrottlingRateLimit: 50, ThrottlingBurstLimit: 100 },
      RouteSettings: {
        "POST /sessions": { ThrottlingRateLimit: 1, ThrottlingBurstLimit: 5 },
      },
    });
  });

  it.each(["dev", "prod"] as const)(
    "env=%s: the Edge resolver route has its own budget, separate from user routes and within the account quota",
    (env) => {
      const stages = synthStackTemplate(env).findResources("AWS::ApiGatewayV2::Stage");
      const stage = Object.values(stages)[0] as {
        Properties: { RouteSettings: Record<string, { ThrottlingRateLimit: number; ThrottlingBurstLimit: number }> };
      };
      const internal = stage.Properties.RouteSettings["POST /internal/embed-resolve"];
      expect(internal).toEqual({ ThrottlingRateLimit: 1000, ThrottlingBurstLimit: 2000 });
      // Default account quota: 10,000 rps, 5,000 burst per Region.
      expect(internal!.ThrottlingRateLimit).toBeLessThanOrEqual(10_000);
      expect(internal!.ThrottlingBurstLimit).toBeLessThanOrEqual(5_000);
    },
  );
});

describe("API access logging", () => {
  it("prod stage writes access logs to the API access log group", () => {
    synthStackTemplate("prod").hasResourceProperties("AWS::ApiGatewayV2::Stage", {
      AccessLogSettings: {
        DestinationArn: Match.anyValue(),
        Format: ACCESS_LOG_FORMAT,
      },
    });
  });

  it("log format records the route template, never the raw path", () => {
    expect(ACCESS_LOG_FORMAT).toContain("$context.routeKey");
    expect(ACCESS_LOG_FORMAT).not.toContain("$context.path");
  });
});
