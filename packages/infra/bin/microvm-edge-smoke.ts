#!/usr/bin/env node
// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
/**
 * CDK app for a standalone MicroVM edge-header smoke test.
 *
 * Required context or environment:
 * - `microVmEndpoint` or `MICROVM_EDGE_SMOKE_ENDPOINT`: direct Lambda MicroVM endpoint
 * - `microVmAuthTokenParameter` or `MICROVM_EDGE_SMOKE_AUTH_TOKEN_PARAMETER`: name of an
 *   SSM SecureString parameter in us-east-1 holding the X-aws-proxy-auth value.
 *   Create it out-of-band, e.g.
 *   `aws ssm put-parameter --region us-east-1 --type SecureString --name /safebrowse/smoke/auth-token --value ...`
 * - `allowedViewerCidrs` or `MICROVM_EDGE_SMOKE_ALLOWED_CIDRS`: comma-separated viewer
 *   CIDRs (e.g. your /32). Requests from anywhere else get 403.
 *
 * Optional: `microVmAuthTokenKmsKeyArn` when the parameter uses a customer managed key.
 *
 * Use only in an isolated, short-lived account and `cdk destroy` right after the test.
 *
 * Optional context:
 * - `microVmPort`: defaults to 3000
 */
import { App } from "aws-cdk-lib";

import { MicroVmEdgeSmokeStack } from "../lib/microvm-edge-smoke-stack.js";

const app = new App();

const microVmEndpoint = requiredString(
  contextString(app, "microVmEndpoint") ?? process.env["MICROVM_EDGE_SMOKE_ENDPOINT"],
  "microVmEndpoint",
);
if (contextString(app, "microVmAuthToken") !== undefined || process.env["MICROVM_EDGE_SMOKE_AUTH_TOKEN"]) {
  // Refuse the old inline-token input so a JWE never lands in the template.
  throw new Error(
    "microVmAuthToken is no longer accepted; store it in SSM and pass microVmAuthTokenParameter",
  );
}
const microVmAuthTokenParameterName = requiredString(
  contextString(app, "microVmAuthTokenParameter") ??
    process.env["MICROVM_EDGE_SMOKE_AUTH_TOKEN_PARAMETER"],
  "microVmAuthTokenParameter",
);
const allowedViewerCidrs = requiredString(
  contextString(app, "allowedViewerCidrs") ?? process.env["MICROVM_EDGE_SMOKE_ALLOWED_CIDRS"],
  "allowedViewerCidrs",
)
  .split(",")
  .map((c) => c.trim())
  .filter((c) => c.length > 0);
const microVmAuthTokenKmsKeyArn = contextString(app, "microVmAuthTokenKmsKeyArn");
const microVmPort =
  contextString(app, "microVmPort") ?? process.env["MICROVM_EDGE_SMOKE_PORT"] ?? "3000";

new MicroVmEdgeSmokeStack(app, "MicroVmEdgeSmoke", {
  stackName: "safebrowse-microvm-edge-smoke",
  // Account from CLI credentials, never hardcoded.
  env: { account: process.env["CDK_DEFAULT_ACCOUNT"], region: "us-east-1" },
  microVmEndpoint,
  microVmAuthTokenParameterName,
  ...(microVmAuthTokenKmsKeyArn !== undefined ? { microVmAuthTokenKmsKeyArn } : {}),
  allowedViewerCidrs,
  microVmPort,
});

app.synth();

function requiredString(value: string | undefined, key: string): string {
  if (value === undefined || value.length === 0) {
    throw new Error(`Missing required CDK context/env "${key}"`);
  }
  return value;
}

function contextString(app: App, key: string): string | undefined {
  const value = app.node.tryGetContext(key);
  return typeof value === "string" ? value : undefined;
}
