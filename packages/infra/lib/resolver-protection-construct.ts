// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Cap the resolver's concurrency and alarm on abuse signals.
 *
 * - Reserved concurrency on resolve-embed-token: an upper bound on how much
 *   account concurrency an attack through the edge can consume. It is also a
 *   reservation: that amount is taken out of the account's unreserved pool,
 *   which Lambda requires to stay >= 100.
 * - CloudWatch alarms (IaC only, no actions unless `alarmTopicArn` context is
 *   set): HTTP API 4xx (includes 429) and 5xx, a 429-only count from the access
 *   log (when access logging is enabled), resolver Throttles, and resolver
 *   ConcurrentExecutions near the reservation.
 */
import { Duration } from "aws-cdk-lib";
import type { HttpApi } from "aws-cdk-lib/aws-apigatewayv2";
import {
  Alarm,
  ComparisonOperator,
  Metric,
  TreatMissingData,
} from "aws-cdk-lib/aws-cloudwatch";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import type { CfnFunction, IFunction } from "aws-cdk-lib/aws-lambda";
import { FilterPattern, MetricFilter, type ILogGroup } from "aws-cdk-lib/aws-logs";
import { Topic } from "aws-cdk-lib/aws-sns";
import { Construct } from "constructs";

import type { AbuseLimits } from "../config/abuse-limits.js";
import type { EnvConfig } from "../config/env.js";

export const API_429_METRIC_NAME = "Throttled429";

/**
 * Namespace for the 429 metric, one per environment. A metric filter
 * dimension value must be a log field selector ($.field), not a constant, so
 * the environment goes in the namespace instead of an Env dimension. The
 * filter has no dimensions, and the alarm must use none either.
 */
export function api429MetricNamespace(env: string): string {
  return `SafeBrowse/Api/${env}`;
}

export interface ResolverProtectionConstructProps {
  readonly config: EnvConfig;
  readonly limits: AbuseLimits;
  readonly resolverFn: IFunction;
  readonly httpApi: HttpApi;
  /** Present when the stage writes access logs (prod). */
  readonly apiAccessLogGroup?: ILogGroup;
  /** Optional SNS topic ARN for alarm notifications. */
  readonly alarmTopicArn?: string;
}

export class ResolverProtectionConstruct extends Construct {
  readonly alarms: Alarm[] = [];

  constructor(scope: Construct, id: string, props: ResolverProtectionConstructProps) {
    super(scope, id);
    const { limits, resolverFn, httpApi } = props;
    const prefix = `safebrowse-${props.config.env}`;

    const cfnFn = resolverFn.node.defaultChild as CfnFunction;
    cfnFn.reservedConcurrentExecutions = limits.resolverReservedConcurrency;

    const apiDims = { ApiId: httpApi.apiId, Stage: "$default" };
    const perMinute = (namespace: string, metricName: string, dimensionsMap: Record<string, string>, statistic = "Sum") =>
      new Metric({ namespace, metricName, dimensionsMap, statistic, period: Duration.minutes(1) });

    const add = (name: string, metric: Metric, threshold: number, description: string) => {
      const alarm = new Alarm(this, name, {
        alarmName: `${prefix}-${name}`,
        alarmDescription: description,
        metric,
        threshold,
        evaluationPeriods: 1,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      });
      this.alarms.push(alarm);
      return alarm;
    };

    add(
      "api-4xx",
      perMinute("AWS/ApiGateway", "4xx", apiDims),
      limits.api4xxAlarmPerMinute,
      "Session API 4xx per minute (includes 429 throttling of the Edge resolver route).",
    );
    add(
      "api-5xx",
      perMinute("AWS/ApiGateway", "5xx", apiDims),
      limits.api5xxAlarmPerMinute,
      "Session API 5xx per minute.",
    );
    add(
      "resolver-throttles",
      perMinute("AWS/Lambda", "Throttles", { FunctionName: resolverFn.functionName }),
      limits.resolverThrottleAlarmPerMinute,
      "resolve-embed-token hit its reserved concurrency (requests throttled).",
    );
    add(
      "resolver-concurrency",
      perMinute("AWS/Lambda", "ConcurrentExecutions", { FunctionName: resolverFn.functionName }, "Maximum"),
      Math.max(1, Math.floor(limits.resolverReservedConcurrency * limits.resolverConcurrencyAlarmRatio)),
      "resolve-embed-token concurrency is close to its reservation.",
    );

    if (props.apiAccessLogGroup !== undefined) {
      new MetricFilter(this, "Api429Filter", {
        logGroup: props.apiAccessLogGroup,
        filterPattern: FilterPattern.stringValue("$.status", "=", "429"),
        metricNamespace: api429MetricNamespace(props.config.env),
        metricName: API_429_METRIC_NAME,
        metricValue: "1",
      });
      add(
        "api-429",
        perMinute(api429MetricNamespace(props.config.env), API_429_METRIC_NAME, {}),
        1,
        "Session API returned 429 (route or account throttling), from the access log.",
      );
    }

    if (props.alarmTopicArn !== undefined && props.alarmTopicArn.length > 0) {
      const topic = Topic.fromTopicArn(this, "AlarmTopic", props.alarmTopicArn);
      for (const alarm of this.alarms) alarm.addAlarmAction(new SnsAction(topic));
    }
  }
}
