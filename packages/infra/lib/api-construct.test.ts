// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * CDK assertion tests for the Session_API HTTP routes.
 */

import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";

import { type DeploymentEnvironment } from "../config/env.js";
import { synthStackTemplate } from "../lib/test-support.js";

const ROUTE_TYPE = "AWS::ApiGatewayV2::Route";
const INTEGRATION_TYPE = "AWS::ApiGatewayV2::Integration";
const PERMISSION_TYPE = "AWS::Lambda::Permission";

describe("ApiConstruct — HTTP API routes", () => {
  describe.each(["dev", "prod"] as const)("env=%s", (env: DeploymentEnvironment) => {
    const template = synthStackTemplate(env);

    it("provisions session and embed routes", () => {
      const routes = template.findResources(ROUTE_TYPE);
      const routeKeys = Object.values(routes).map(
        (route) => (route as { Properties: { RouteKey: string } }).Properties.RouteKey,
      );
      expect(routeKeys).toEqual(
        expect.arrayContaining([
          "POST /sessions",
          "GET /sessions",
          "GET /sessions/{id}",
          "DELETE /sessions/{id}",
          "POST /sessions/{id}/embed-token",
          "POST /internal/embed-resolve",
        ]),
      );
      expect(routeKeys).not.toContain("POST /sessions/{id}/stream-token");
    });

    it("uses AWS_PROXY Lambda integrations", () => {
      template.hasResourceProperties(INTEGRATION_TYPE, {
        IntegrationType: "AWS_PROXY",
      });
    });

    it("does not provision a stream-token Lambda", () => {
      const lambdas = template.findResources("AWS::Lambda::Function", {
        Properties: {
          FunctionName: `safebrowse-${env}-stream-token`,
        },
      });
      expect(Object.keys(lambdas).length).toBe(0);
    });

    it("grants HTTP API invoke on session Lambdas only (no WS handlers)", () => {
      const permissions = template.findResources(PERMISSION_TYPE);
      const invoked = Object.values(permissions)
        .map((permission) => {
          const props = permission.Properties as {
            Principal?: string;
            FunctionName?: { "Fn::GetAtt"?: [string, string] };
          };
          if (props.Principal !== "apigateway.amazonaws.com") {
            return undefined;
          }
          return props.FunctionName?.["Fn::GetAtt"]?.[0];
        })
        .filter((id): id is string => id !== undefined);

      const unique = new Set(invoked);
      expect(unique.size).toBeGreaterThanOrEqual(4);
      expect([...unique].some((id) => id.toLowerCase().includes("streamtoken"))).toBe(
        false,
      );
    });
  });
});
