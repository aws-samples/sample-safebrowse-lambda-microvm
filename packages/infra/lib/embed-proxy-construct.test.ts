// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { App, Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";

import { resolveEnvConfig } from "../config/env.js";
import { EMBED_PERMISSIONS_POLICY, EmbedProxyConstruct } from "./embed-proxy-construct.js";

describe("EmbedProxyConstruct", () => {
  it("provisions a CloudFront distribution with iframe-safe embed cookie semantics", () => {
    const app = new App();
    const stack = new Stack(app, "Test", {
      env: { account: "111122223333", region: "us-east-1" },
    });
    const config = resolveEnvConfig("dev");
    new EmbedProxyConstruct(stack, "EmbedProxy", {
      config,
      resolverApiUrl: "https://api.example.com",
    });

    const template = Template.fromStack(stack);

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

    const edgeFunctions = template.findResources("AWS::Lambda::Function", {
      Properties: {
        Runtime: "nodejs24.x",
      },
    });
    const edgeSource = Object.values(edgeFunctions)
      .map((fn) => (fn as { Properties: { Code: { ZipFile: string } } }).Properties.Code.ZipFile)
      .join("\n");
    expect(edgeSource).toContain("SameSite=None");
    expect(edgeSource).not.toContain("SameSite=Lax");
  });
  it("attaches a security response headers policy without CSP or X-Frame-Options", () => {
    const app = new App();
    const stack = new Stack(app, "Test", {
      env: { account: "111122223333", region: "us-east-1" },
    });
    new EmbedProxyConstruct(stack, "EmbedProxy", {
      config: resolveEnvConfig("dev"),
      resolverApiUrl: "https://api.example.com",
    });
    const template = Template.fromStack(stack);

    template.resourceCountIs("AWS::CloudFront::ResponseHeadersPolicy", 1);
    template.hasResourceProperties("AWS::CloudFront::ResponseHeadersPolicy", {
      ResponseHeadersPolicyConfig: Match.objectLike({
        SecurityHeadersConfig: {
          StrictTransportSecurity: { AccessControlMaxAgeSec: 31_536_000, IncludeSubdomains: true, Override: true },
          ContentTypeOptions: { Override: true },
          ReferrerPolicy: { ReferrerPolicy: "no-referrer", Override: true },
        },
      }),
    });
    // A policy CSP would replace the upstream CSP before the viewer-response
    // handler merges frame-ancestors into it; X-Frame-Options cannot express
    // the allowlist.
    const [policy] = Object.values(template.findResources("AWS::CloudFront::ResponseHeadersPolicy"));
    const security = policy?.Properties.ResponseHeadersPolicyConfig.SecurityHeadersConfig;
    expect(security).not.toHaveProperty("ContentSecurityPolicy");
    expect(security).not.toHaveProperty("FrameOptions");
    // Permissions-Policy is a custom header, not part of a CSP; it keeps embedded pages from using powerful browser features.
    expect(policy?.Properties.ResponseHeadersPolicyConfig.CustomHeadersConfig).toEqual({
      Items: [{ Header: "Permissions-Policy", Value: EMBED_PERMISSIONS_POLICY, Override: true }],
    });
    expect(EMBED_PERMISSIONS_POLICY).toContain("clipboard-read=()");

    const [policyId] = Object.keys(template.findResources("AWS::CloudFront::ResponseHeadersPolicy"));
    template.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: Match.objectLike({
        DefaultCacheBehavior: Match.objectLike({ ResponseHeadersPolicyId: { Ref: policyId } }),
      }),
    });
  });
});
