// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/** Resolver reserved concurrency and abuse alarms. */
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";

import { ABUSE_LIMIT_DEFAULTS } from "../config/abuse-limits.js";
import { resolveEnvConfig } from "../config/env.js";
import { SafeBrowseInfraStack } from "./safebrowse-infra-stack.js";
import { makeTestApp, synthStackTemplate } from "./test-support.js";

function alarmsByName(template: Template) {
  const out: Record<string, Record<string, unknown>> = {};
  for (const r of Object.values(template.findResources("AWS::CloudWatch::Alarm"))) {
    const p = (r as { Properties: Record<string, unknown> }).Properties;
    out[String(p["AlarmName"])] = p;
  }
  return out;
}

describe("resolver protection", () => {
  it.each(["dev", "prod"] as const)("env=%s: resolver has the parameterized reserved concurrency", (env) => {
    synthStackTemplate(env).hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: `safebrowse-${env}-resolve-embed-token`,
      ReservedConcurrentExecutions: ABUSE_LIMIT_DEFAULTS[env].resolverReservedConcurrency,
    });
  });

  it.each(["dev", "prod"] as const)("env=%s: alarms for API 4xx/5xx, resolver Throttles and ConcurrentExecutions", (env) => {
    const d = ABUSE_LIMIT_DEFAULTS[env];
    const alarms = alarmsByName(synthStackTemplate(env));
    expect(alarms[`safebrowse-${env}-api-4xx`]).toMatchObject({
      Namespace: "AWS/ApiGateway", MetricName: "4xx", Statistic: "Sum", Period: 60, Threshold: d.api4xxAlarmPerMinute,
    });
    expect(alarms[`safebrowse-${env}-api-5xx`]).toMatchObject({
      Namespace: "AWS/ApiGateway", MetricName: "5xx", Threshold: d.api5xxAlarmPerMinute,
    });
    expect(alarms[`safebrowse-${env}-resolver-throttles`]).toMatchObject({
      Namespace: "AWS/Lambda", MetricName: "Throttles", Threshold: d.resolverThrottleAlarmPerMinute,
    });
    expect(alarms[`safebrowse-${env}-resolver-concurrency`]).toMatchObject({
      Namespace: "AWS/Lambda", MetricName: "ConcurrentExecutions", Statistic: "Maximum",
      Threshold: Math.floor(d.resolverReservedConcurrency * d.resolverConcurrencyAlarmRatio),
    });
    for (const a of Object.values(alarms)) {
      expect(a["TreatMissingData"]).toBe("notBreaching");
      expect(a["AlarmActions"]).toBeUndefined();
    }
  });

  it.each(["dev", "prod"] as const)("env=%s (access logs on) alarms on 429 counted from the access log", (env) => {
    const template = synthStackTemplate(env);
    template.hasResourceProperties("AWS::Logs::MetricFilter", {
      FilterPattern: '{ $.status = "429" }',
      MetricTransformations: [
        Match.objectLike({ MetricNamespace: `SafeBrowse/Api/${env}`, MetricName: "Throttled429", Dimensions: Match.absent() }),
      ],
    });
    const alarm = alarmsByName(template)[`safebrowse-${env}-api-429`];
    // The alarm must watch exactly the metric the filter publishes: same
    // namespace and name, and no dimensions (the filter has none).
    expect(alarm).toMatchObject({ Namespace: `SafeBrowse/Api/${env}`, MetricName: "Throttled429" });
    expect(alarm?.["Dimensions"]).toBeUndefined();
  });

  // CloudWatch Logs only accepts a log field selector as a metric filter
  // dimension value ($.field for JSON logs, $field for space-delimited logs).
  // A constant such as "dev" passes synth but CloudFormation rejects it at
  // deploy time with "dimension value must be valid selector".
  it.each(["dev", "prod"] as const)("env=%s: every MetricFilter dimension value is a log field selector", (env) => {
    const filters = Object.values(synthStackTemplate(env).findResources("AWS::Logs::MetricFilter"));
    expect(filters.length).toBeGreaterThan(0);
    for (const f of filters) {
      const transforms = (f as { Properties: { MetricTransformations: Array<{ Dimensions?: Array<{ Value: unknown }> }> } })
        .Properties.MetricTransformations;
      for (const t of transforms) {
        for (const d of t.Dimensions ?? []) {
          expect(typeof d.Value).toBe("string");
          expect(String(d.Value)).toMatch(/^\$(\.|[A-Za-z_])/);
        }
      }
    }
  });

  it("reserved concurrency and alarm topic come from CDK context", () => {
    const app = makeTestApp({
      resolverReservedConcurrency: "7",
      alarmTopicArn: "arn:aws:sns:us-east-1:111122223333:safebrowse-alarms",
    });
    const stack = new SafeBrowseInfraStack(app, "SafeBrowse-dev", {
      stackName: "safebrowse-dev",
      env: { account: "111122223333", region: "us-east-1" },
      config: resolveEnvConfig("dev"),
    });
    const template = Template.fromStack(stack);
    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "safebrowse-dev-resolve-embed-token",
      ReservedConcurrentExecutions: 7,
    });
    for (const a of Object.values(alarmsByName(template))) {
      expect(a["AlarmActions"]).toEqual(["arn:aws:sns:us-east-1:111122223333:safebrowse-alarms"]);
    }
  });
});
