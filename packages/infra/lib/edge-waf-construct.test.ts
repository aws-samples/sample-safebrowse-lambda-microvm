// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/** WAF web ACL on the embed proxy distribution, parameterized limits. */
import { App, Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";

import { ABUSE_LIMIT_DEFAULTS, resolveAbuseLimits } from "../config/abuse-limits.js";
import { resolveEnvConfig } from "../config/env.js";
import { randomBytes } from "node:crypto";

import {
  EdgeWafConstruct,
  embedExchangeStatement,
  unauthenticatedScopeDown,
  wellFormedViewerCookieStatement,
} from "./edge-waf-construct.js";
import { VIEWER_COOKIE_NAME } from "./embed-proxy-construct.js";
import { SafeBrowseInfraStack } from "./safebrowse-infra-stack.js";
import { makeTestApp, synthStackTemplate } from "./test-support.js";

describe("abuse limits", () => {
  it("applies validated context overrides", () => {
    const ctx: Record<string, unknown> = {
      wafPerIpRateLimit: "1500",
      wafGlobalRateLimit: 20000,
      wafEvaluationWindowSec: "120",
      resolverReservedConcurrency: "25",
    };
    const limits = resolveAbuseLimits("prod", (k) => ctx[k]);
    expect(limits).toMatchObject({
      wafPerIpRateLimit: 1500,
      wafGlobalRateLimit: 20000,
      wafEvaluationWindowSec: 120,
      resolverReservedConcurrency: 25,
    });
  });

  it.each([
    ["wafPerIpRateLimit", "9"],
    ["wafGlobalRateLimit", "abc"],
    ["wafEvaluationWindowSec", "180"],
    ["resolverReservedConcurrency", "0"],
    ["resolverConcurrencyAlarmRatio", "1.5"],
  ])("rejects %s=%s", (key, value) => {
    expect(() => resolveAbuseLimits("dev", (k) => (k === key ? value : undefined))).toThrow(key);
  });
});

describe("CloudFront WAF", () => {
  it.each(["dev", "prod"] as const)("env=%s: web ACL is CLOUDFRONT-scoped and attached to the distribution", (env) => {
    const template = synthStackTemplate(env);
    template.resourceCountIs("AWS::WAFv2::WebACL", 1);
    template.hasResourceProperties("AWS::WAFv2::WebACL", { Scope: "CLOUDFRONT", DefaultAction: { Allow: {} } });
    const wafId = Object.keys(template.findResources("AWS::WAFv2::WebACL"))[0]!;
    template.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: Match.objectLike({ WebACLId: { "Fn::GetAtt": [wafId, "Arn"] } }),
    });
  });

  const EXCHANGE = {
    ByteMatchStatement: {
      FieldToMatch: { UriPath: {} },
      PositionalConstraint: "STARTS_WITH",
      SearchString: "/embed/",
      TextTransformations: [{ Priority: 0, Type: "NONE" }],
    },
  };
  const WELL_FORMED_COOKIE = {
    RegexMatchStatement: {
      FieldToMatch: {
        Cookies: {
          MatchPattern: { IncludedCookies: ["__Host-safebrowse_embed"] },
          MatchScope: "VALUE",
          OversizeHandling: "NO_MATCH",
        },
      },
      RegexString: "^[A-Za-z0-9_-]{43}$",
      TextTransformations: [{ Priority: 0, Type: "NONE" }],
    },
  };

  it.each(["dev", "prod"] as const)("env=%s: rule actions, aggregation, limits and scope-down statements", (env) => {
    const d = ABUSE_LIMIT_DEFAULTS[env];
    const acl = Object.values(synthStackTemplate(env).findResources("AWS::WAFv2::WebACL"))[0] as {
      Properties: { Rules: Record<string, any>[] };
    };
    const rules = acl.Properties.Rules;
    expect(rules.map((r) => [r["Name"], r["Priority"], Object.keys(r["Action"])[0]])).toEqual([
      ["PerIpRate", 0, "Block"],
      ["EmbedPerIpRate", 1, "Block"],
      ["GlobalUnauthRate", 2, "Block"],
      ["EmbedGlobalCount", 3, "Count"],
      ["GlobalAllCount", 4, "Count"],
    ]);
    const [perIp, embedPerIp, unauth, embedGlobal, all] = rules.map((r) => r["Statement"]["RateBasedStatement"]);

    expect(perIp).toEqual({ AggregateKeyType: "IP", Limit: d.wafPerIpRateLimit, EvaluationWindowSec: 300 });

    expect(embedPerIp).toEqual({
      AggregateKeyType: "IP",
      Limit: d.wafEmbedPerIpRateLimit,
      EvaluationWindowSec: 300,
      ScopeDownStatement: EXCHANGE,
    });

    // GlobalUnauthRate: NOT /embed/ AND NOT well-formed cookie.
    expect(unauth).toEqual({
      AggregateKeyType: "CONSTANT",
      Limit: d.wafGlobalRateLimit,
      EvaluationWindowSec: 300,
      ScopeDownStatement: {
        AndStatement: {
          Statements: [
            { NotStatement: { Statement: EXCHANGE } },
            { NotStatement: { Statement: WELL_FORMED_COOKIE } },
          ],
        },
      },
    });

    expect(embedGlobal).toEqual({
      AggregateKeyType: "CONSTANT",
      Limit: d.wafEmbedGlobalCountRateLimit,
      EvaluationWindowSec: 300,
      ScopeDownStatement: EXCHANGE,
    });

    expect(all.AggregateKeyType).toBe("CONSTANT");
    expect(all.Limit).toBe(d.wafGlobalCountRateLimit);
    expect(all.ScopeDownStatement.ByteMatchStatement).toMatchObject({ PositionalConstraint: "STARTS_WITH", SearchString: "/" });

    // Invariant: every CONSTANT (global) Block rule must exclude both
    // /embed/ exchanges and well-formed cookies, so a distributed attacker
    // tripping it cannot stop session opens or established sessions.
    for (const r of rules) {
      const rb = r["Statement"]["RateBasedStatement"];
      if (rb.AggregateKeyType === "CONSTANT" && "Block" in r["Action"]) {
        const nots = rb.ScopeDownStatement.AndStatement.Statements.map((x: any) => x.NotStatement.Statement);
        expect(nots).toContainEqual(EXCHANGE);
        expect(nots).toContainEqual(WELL_FORMED_COOKIE);
      }
    }
  });

  it("the scope-down uses the same cookie name and format as the edge and the generator", () => {
    const regex = (wellFormedViewerCookieStatement() as any).regexMatchStatement;
    expect(regex.fieldToMatch.cookies.matchPattern.includedCookies).toEqual([VIEWER_COOKIE_NAME]);
    expect(new RegExp(regex.regexString).test(randomBytes(32).toString("base64url"))).toBe(true);
    expect(new RegExp(regex.regexString).test("A".repeat(44))).toBe(false);
    const sd = unauthenticatedScopeDown() as any;
    expect(sd.andStatement.statements).toHaveLength(2);
    expect((embedExchangeStatement() as any).byteMatchStatement.searchString).toBe("/embed/");
  });

  it.each(["dev", "prod"] as const)("env=%s: request sampling is off and metrics stay on, so WAF does not store request contents", (env) => {
    const acl = Object.values(synthStackTemplate(env).findResources("AWS::WAFv2::WebACL"))[0] as {
      Properties: { VisibilityConfig: Record<string, unknown>; Rules: { VisibilityConfig: Record<string, unknown> }[] };
    };
    const configs = [acl.Properties.VisibilityConfig, ...acl.Properties.Rules.map((r) => r.VisibilityConfig)];
    expect(configs).toHaveLength(6);
    for (const v of configs) {
      expect(v).toMatchObject({ SampledRequestsEnabled: false, CloudWatchMetricsEnabled: true });
    }
  });

  it.each(["dev", "prod"] as const)("env=%s: WAF alarms on BlockedRequests / CountedRequests per rule", (env) => {
    const alarms = Object.values(synthStackTemplate(env).findResources("AWS::CloudWatch::Alarm"))
      .map((a) => (a as { Properties: Record<string, any> }).Properties)
      .filter((p) => p["Namespace"] === "AWS/WAFV2");
    expect(alarms).toHaveLength(5);
    const byName = Object.fromEntries(alarms.map((p) => [p["AlarmName"], p]));
    const p = `safebrowse-${env}-embed`;
    for (const [name, metric, rule] of [
      ["waf-per-ip-blocked", "BlockedRequests", "per-ip-rate"],
      ["waf-embed-per-ip-blocked", "BlockedRequests", "embed-per-ip-rate"],
      ["waf-global-unauth-blocked", "BlockedRequests", "global-unauth-rate"],
      ["waf-embed-global-counted", "CountedRequests", "embed-global-count"],
      ["waf-global-all-counted", "CountedRequests", "global-all-count"],
    ] as const) {
      const a = byName[`${p}-${name}`];
      expect(a).toMatchObject({ MetricName: metric, Statistic: "Sum", Threshold: 1 });
      const got = [...a["Dimensions"]].sort((x: any, y: any) => x.Name.localeCompare(y.Name));
      expect(got).toEqual([
        { Name: "Rule", Value: `${p}-${rule}` },
        { Name: "WebACL", Value: `${p}-waf` },
      ]);
    }
  });

  it("thresholds flow from CDK context into the template", () => {
    const app = makeTestApp({ wafPerIpRateLimit: "777", wafGlobalRateLimit: "8888" });
    const stack = new SafeBrowseInfraStack(app, "SafeBrowse-dev", {
      stackName: "safebrowse-dev",
      env: { account: "111122223333", region: "us-east-1" },
      config: resolveEnvConfig("dev"),
    });
    const json = JSON.stringify(Template.fromStack(stack).findResources("AWS::WAFv2::WebACL"));
    expect(json).toContain('"Limit":777');
    expect(json).toContain('"Limit":8888');
    expect(json).toContain('"Limit":50000'.replace("50000", String(ABUSE_LIMIT_DEFAULTS.dev.wafGlobalCountRateLimit)));
  });

  it("refuses to create the CloudFront web ACL outside us-east-1", () => {
    const stack = new Stack(new App(), "Elsewhere", { env: { account: "111122223333", region: "eu-west-1" } });
    expect(
      () =>
        new EdgeWafConstruct(stack, "Waf", {
          config: resolveEnvConfig("dev"),
          limits: ABUSE_LIMIT_DEFAULTS.dev,
        }),
    ).toThrow(/us-east-1/);
  });
});
