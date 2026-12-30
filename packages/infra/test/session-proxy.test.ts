// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * CDK guardrails for the serverless-only architecture.
 */

import { describe, it, expect } from "vitest";
import { Match, Template } from "aws-cdk-lib/assertions";

import { synthStackTemplate } from "../lib/test-support.js";
import type { DeploymentEnvironment } from "../config/env.js";

const ENVS: DeploymentEnvironment[] = ["dev", "prod"];

for (const env of ENVS) {
  describe(`No session proxy (${env})`, () => {
    const getTemplate = (() => {
      let cached: Template | undefined;
      return () => {
        if (!cached) cached = synthStackTemplate(env);
        return cached;
      };
    })();

    it("does not provision ECS, ALB, or target group resources", () => {
      const template = getTemplate();
      template.resourceCountIs("AWS::ECS::Cluster", 0);
      template.resourceCountIs("AWS::ECS::Service", 0);
      template.resourceCountIs("AWS::ElasticLoadBalancingV2::LoadBalancer", 0);
      template.resourceCountIs("AWS::ElasticLoadBalancingV2::TargetGroup", 0);
    });

    it("provisions CloudFront with Lambda@Edge request/response hooks", () => {
      const template = getTemplate();
      template.resourceCountIs("AWS::CloudFront::Distribution", 1);
      template.hasResourceProperties("AWS::CloudFront::Distribution", {
        DistributionConfig: {
          DefaultCacheBehavior: Match.objectLike({
            LambdaFunctionAssociations: Match.arrayWith([
              Match.objectLike({ EventType: "origin-request" }),
              Match.objectLike({ EventType: "viewer-response" }),
            ]),
          }),
        },
      });
    });

    it("does not inject SESSION_PROXY_BASE_URL into create-session", () => {
      const template = getTemplate();
      const functions = template.findResources("AWS::Lambda::Function");
      const createSession = Object.values(functions).find(
        (resource) =>
          (resource as { Properties?: { FunctionName?: string } }).Properties?.FunctionName ===
          `safebrowse-${env}-create-session`,
      ) as { Properties?: { Environment?: { Variables?: Record<string, unknown> } } } | undefined;

      expect(createSession?.Properties?.Environment?.Variables).not.toHaveProperty(
        "SESSION_PROXY_BASE_URL",
      );
    });

    it("does not emit a SessionProxyBaseUrl output", () => {
      const template = getTemplate();
      const outputs = template.toJSON().Outputs as Record<
        string,
        { Value?: unknown }
      >;
      const outputKey = Object.keys(outputs).find((key) =>
        key.includes("SessionProxyBaseUrl"),
      );
      expect(outputKey).toBeUndefined();
    });

    it("has no WebSocket API Gateway resources", () => {
      const template = getTemplate();
      template.resourceCountIs("AWS::ApiGatewayV2::Api", 1);
      const apis = template.findResources("AWS::ApiGatewayV2::Api");
      const protocolTypes = Object.values(apis).map(
        (api) => (api as { Properties: { ProtocolType: string } }).Properties.ProtocolType,
      );
      expect(protocolTypes).not.toContain("WEBSOCKET");
    });
  });
}
