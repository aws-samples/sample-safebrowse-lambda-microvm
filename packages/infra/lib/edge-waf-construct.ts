// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * AWS WAF web ACL for the CloudFront embed proxy.
 *
 * - Rule 0 `PerIpRate` (Block): rate-based, aggregated by source IP, all requests.
 * - Rule 1 `EmbedPerIpRate` (Block): per source IP, only `/embed/...` one-time
 *   exchanges (each session open is one exchange, plus retries).
 * - Rule 2 `GlobalUnauthRate` (Block): "Count all" (CONSTANT) over requests
 *   that are NOT `/embed/` AND carry no well-formed viewer cookie. The edge
 *   rejects every such request anyway, so tripping this rule cannot stop a
 *   legitimate user: neither new session opens (`/embed/`) nor established
 *   sessions (well-formed cookie) are in its scope.
 * - Rule 3 `EmbedGlobalCount` (Count): "Count all" over `/embed/` exchanges;
 *   alarm only, so a distributed attacker cannot use it to block session opens.
 * - Rule 4 `GlobalAllCount` (Count): "Count all" over every request that the
 *   Block rules let through; alarm only (e.g. forged well-formed cookies).
 *
 * Alarms: BlockedRequests of rules 0-2, CountedRequests of rules 3-4
 * (AWS/WAFV2, dimensions WebACL + Rule; CloudFront metrics have no Region).
 *
 * A web ACL for CloudFront must use scope CLOUDFRONT and be created in
 * us-east-1, so this construct refuses any other stack region.
 */
import { Duration, Stack, Token } from "aws-cdk-lib";
import { Alarm, ComparisonOperator, Metric, TreatMissingData } from "aws-cdk-lib/aws-cloudwatch";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import { Topic } from "aws-cdk-lib/aws-sns";
import { CfnWebACL } from "aws-cdk-lib/aws-wafv2";
import { Construct } from "constructs";

import type { AbuseLimits } from "../config/abuse-limits.js";
import type { EnvConfig } from "../config/env.js";
import { VIEWER_COOKIE_NAME, VIEWER_SECRET_PATTERN } from "./embed-proxy-construct.js";

export const CLOUDFRONT_WAF_REGION = "us-east-1";
export const EMBED_EXCHANGE_PATH_PREFIX = "/embed/";

export interface EdgeWafConstructProps {
  readonly config: EnvConfig;
  readonly limits: AbuseLimits;
  /** Optional SNS topic ARN for the WAF alarms. */
  readonly alarmTopicArn?: string;
}

/** Matches one-time exchange requests (`/embed/...`). */
export function embedExchangeStatement(): CfnWebACL.StatementProperty {
  return {
    byteMatchStatement: {
      fieldToMatch: { uriPath: {} },
      positionalConstraint: "STARTS_WITH",
      searchString: EMBED_EXCHANGE_PATH_PREFIX,
      textTransformations: [{ priority: 0, type: "NONE" }],
    },
  };
}

/** Matches requests carrying a viewer cookie in the generator's format. */
export function wellFormedViewerCookieStatement(): CfnWebACL.StatementProperty {
  return {
    regexMatchStatement: {
      fieldToMatch: {
        cookies: {
          matchPattern: { includedCookies: [VIEWER_COOKIE_NAME] },
          matchScope: "VALUE",
          // Oversized cookie headers count as "no valid cookie" (stay in the
          // Block scope of GlobalUnauthRate).
          oversizeHandling: "NO_MATCH",
        },
      },
      regexString: VIEWER_SECRET_PATTERN,
      textTransformations: [{ priority: 0, type: "NONE" }],
    },
  };
}

/**
 * Scope-down for GlobalUnauthRate: NOT exchange AND NOT well-formed
 * cookie. Legitimate browsers never send such requests to the proxy.
 */
export function unauthenticatedScopeDown(): CfnWebACL.StatementProperty {
  return {
    andStatement: {
      statements: [
        { notStatement: { statement: embedExchangeStatement() } },
        { notStatement: { statement: wellFormedViewerCookieStatement() } },
      ],
    },
  };
}

export class EdgeWafConstruct extends Construct {
  readonly webAcl: CfnWebACL;
  /** Pass to `Distribution.webAclId` (WAFv2 uses the ARN). */
  readonly webAclArn: string;
  readonly alarms: Alarm[] = [];

  constructor(scope: Construct, id: string, props: EdgeWafConstructProps) {
    super(scope, id);
    const region = Stack.of(this).region;
    if (Token.isUnresolved(region) || region !== CLOUDFRONT_WAF_REGION) {
      throw new Error(
        `EdgeWafConstruct: a CloudFront web ACL must be created in ${CLOUDFRONT_WAF_REGION}; ` +
          `this stack's region is "${region}". Deploy the WAF in a us-east-1 stack and pass its ARN.`,
      );
    }
    const { limits } = props;
    const prefix = `safebrowse-${props.config.env}-embed`;
    const metricName = (name: string) => `${prefix}-${name}`;
    // Sampling is off: sampled requests keep the full URI and headers
    // (including the viewer cookie and one-time embed tokens) and cannot be
    // redacted. CloudWatch metrics stay on for the alarms.
    const visibility = (name: string) => ({
      cloudWatchMetricsEnabled: true,
      metricName: metricName(name),
      sampledRequestsEnabled: false,
    });
    const matchAll: CfnWebACL.StatementProperty = {
      byteMatchStatement: {
        fieldToMatch: { uriPath: {} },
        positionalConstraint: "STARTS_WITH",
        searchString: "/",
        textTransformations: [{ priority: 0, type: "NONE" }],
      },
    };

    this.webAcl = new CfnWebACL(this, "WebAcl", {
      name: `${prefix}-waf`,
      scope: "CLOUDFRONT",
      defaultAction: { allow: {} },
      visibilityConfig: visibility("waf"),
      rules: [
        {
          name: "PerIpRate",
          priority: 0,
          action: { block: {} },
          statement: {
            rateBasedStatement: {
              aggregateKeyType: "IP",
              limit: limits.wafPerIpRateLimit,
              evaluationWindowSec: limits.wafEvaluationWindowSec,
            },
          },
          visibilityConfig: visibility("per-ip-rate"),
        },
        {
          name: "EmbedPerIpRate",
          priority: 1,
          action: { block: {} },
          statement: {
            rateBasedStatement: {
              aggregateKeyType: "IP",
              limit: limits.wafEmbedPerIpRateLimit,
              evaluationWindowSec: limits.wafEvaluationWindowSec,
              scopeDownStatement: embedExchangeStatement(),
            },
          },
          visibilityConfig: visibility("embed-per-ip-rate"),
        },
        {
          name: "GlobalUnauthRate",
          priority: 2,
          action: { block: {} },
          statement: {
            rateBasedStatement: {
              aggregateKeyType: "CONSTANT",
              limit: limits.wafGlobalRateLimit,
              evaluationWindowSec: limits.wafEvaluationWindowSec,
              scopeDownStatement: unauthenticatedScopeDown(),
            },
          },
          visibilityConfig: visibility("global-unauth-rate"),
        },
        {
          name: "EmbedGlobalCount",
          priority: 3,
          action: { count: {} },
          statement: {
            rateBasedStatement: {
              aggregateKeyType: "CONSTANT",
              limit: limits.wafEmbedGlobalCountRateLimit,
              evaluationWindowSec: limits.wafEvaluationWindowSec,
              scopeDownStatement: embedExchangeStatement(),
            },
          },
          visibilityConfig: visibility("embed-global-count"),
        },
        {
          name: "GlobalAllCount",
          priority: 4,
          action: { count: {} },
          statement: {
            rateBasedStatement: {
              aggregateKeyType: "CONSTANT",
              limit: limits.wafGlobalCountRateLimit,
              evaluationWindowSec: limits.wafEvaluationWindowSec,
              scopeDownStatement: matchAll,
            },
          },
          visibilityConfig: visibility("global-all-count"),
        },
      ],
    });
    this.webAclArn = this.webAcl.attrArn;

    const wafMetric = (name: string, rule: string) =>
      new Metric({
        namespace: "AWS/WAFV2",
        metricName: name,
        dimensionsMap: { WebACL: metricName("waf"), Rule: metricName(rule) },
        statistic: "Sum",
        period: Duration.minutes(1),
      });
    const add = (id: string, metric: Metric, description: string) => {
      const alarm = new Alarm(this, id, {
        alarmName: `${prefix}-${id}`,
        alarmDescription: description,
        metric,
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      });
      this.alarms.push(alarm);
    };
    add("waf-per-ip-blocked", wafMetric("BlockedRequests", "per-ip-rate"),
      "WAF PerIpRate is blocking a client IP on the embed proxy.");
    add("waf-embed-per-ip-blocked", wafMetric("BlockedRequests", "embed-per-ip-rate"),
      "WAF EmbedPerIpRate is blocking a client IP's /embed/ exchanges.");
    add("waf-global-unauth-blocked", wafMetric("BlockedRequests", "global-unauth-rate"),
      "WAF GlobalUnauthRate is blocking cookie-less, non-/embed/ requests (traffic the edge would reject anyway).");
    add("waf-embed-global-counted", wafMetric("CountedRequests", "embed-global-count"),
      "/embed/ exchanges across all clients are above wafEmbedGlobalCountRateLimit (Count only; possible distributed attack).");
    add("waf-global-all-counted", wafMetric("CountedRequests", "global-all-count"),
      "Total embed proxy traffic is above wafGlobalCountRateLimit (Count only; established sessions are not blocked).");

    if (props.alarmTopicArn !== undefined && props.alarmTopicArn.length > 0) {
      const topic = Topic.fromTopicArn(this, "AlarmTopic", props.alarmTopicArn);
      for (const alarm of this.alarms) alarm.addAlarmAction(new SnsAction(topic));
    }
  }
}
