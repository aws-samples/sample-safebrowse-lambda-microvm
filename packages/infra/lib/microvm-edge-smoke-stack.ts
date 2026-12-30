// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Standalone CloudFront + Lambda@Edge smoke test for one Lambda MicroVM.
 *
 * This intentionally bypasses the SafeBrowse SPA, Cognito, and embed-token
 * resolver. Deploy it with a throwaway MicroVM endpoint/auth token, then open
 * the CloudFront URL directly to validate whether origin header injection is
 * enough for the Chromium stream.
 *
 * hardening: the auth token is read at runtime from an SSM SecureString
 * (never inlined), viewers are restricted to an explicit CIDR allowlist, and
 * responses carry `frame-ancestors 'none'`. Use only in an isolated account
 * and `cdk destroy` immediately after the test.
 */
import { CfnOutput, Duration, Stack } from "aws-cdk-lib";
import type { StackProps } from "aws-cdk-lib";
import {
  AllowedMethods,
  CachePolicy,
  Distribution,
  LambdaEdgeEventType,
  OriginRequestPolicy,
  ViewerProtocolPolicy,
} from "aws-cdk-lib/aws-cloudfront";
import { experimental as cloudfrontExperimental } from "aws-cdk-lib/aws-cloudfront";
import { HttpOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import { PolicyStatement } from "aws-cdk-lib/aws-iam";
import { Code, Runtime } from "aws-cdk-lib/aws-lambda";
import type { Construct } from "constructs";

export interface MicroVmEdgeSmokeStackProps extends StackProps {
  /** Direct Lambda MicroVM endpoint, with or without an https:// scheme. */
  readonly microVmEndpoint: string;
  /**
   * Name of an SSM SecureString parameter (in us-east-1) holding the
   * X-aws-proxy-auth value. Created out-of-band by the operator; the token
   * itself never enters the template, the Edge code bundle or cdk.out.
   */
  readonly microVmAuthTokenParameterName: string;
  /**
   * Optional customer managed KMS key ARN used to encrypt the parameter.
   * Omit when the parameter uses the AWS managed `aws/ssm` key.
   */
  readonly microVmAuthTokenKmsKeyArn?: string;
  /**
   * Viewer source CIDRs allowed to use the distribution (e.g. the
   * operator's /32). Required; `0.0.0.0/0` and `::/0` are rejected.
   */
  readonly allowedViewerCidrs: readonly string[];
  /** The internal Chromium port authorized by the MicroVM token. */
  readonly microVmPort: string;
}

export class MicroVmEdgeSmokeStack extends Stack {
  readonly distribution: Distribution;
  readonly smokeUrl: string;

  constructor(scope: Construct, id: string, props: MicroVmEdgeSmokeStackProps) {
    super(scope, id, props);

    const originHost = toHost(props.microVmEndpoint);
    const parameterName = validateParameterName(props.microVmAuthTokenParameterName);
    const allowedCidrs = props.allowedViewerCidrs.map(validateCidr);
    if (allowedCidrs.length === 0) {
      throw new Error("allowedViewerCidrs must list at least one CIDR");
    }
    const edgeFunction = new cloudfrontExperimental.EdgeFunction(this, "HeaderInjector", {
      runtime: Runtime.NODEJS_24_X,
      handler: "index.handler",
      timeout: Duration.seconds(5),
      code: Code.fromInline(
        smokeEdgeFunctionSource({
          parameterName,
          authPort: props.microVmPort,
          allowedCidrs,
        }),
      ),
    });

    // Least-privilege read of the single token parameter.
    edgeFunction.addToRolePolicy(
      new PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: [
          Stack.of(this).formatArn({
            service: "ssm",
            region: SMOKE_PARAMETER_REGION,
            resource: "parameter",
            resourceName: parameterName.slice(1),
          }),
        ],
      }),
    );
    if (props.microVmAuthTokenKmsKeyArn !== undefined) {
      edgeFunction.addToRolePolicy(
        new PolicyStatement({
          actions: ["kms:Decrypt"],
          resources: [props.microVmAuthTokenKmsKeyArn],
          conditions: {
            StringEquals: { "kms:ViaService": `ssm.${SMOKE_PARAMETER_REGION}.amazonaws.com` },
          },
        }),
      );
    }

    this.distribution = new Distribution(this, "Distribution", {
      comment: "SafeBrowse standalone MicroVM edge-header smoke test",
      defaultBehavior: {
        origin: new HttpOrigin(originHost),
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: AllowedMethods.ALLOW_ALL,
        cachePolicy: CachePolicy.CACHING_DISABLED,
        originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        edgeLambdas: [
          {
            functionVersion: edgeFunction.currentVersion,
            eventType: LambdaEdgeEventType.VIEWER_REQUEST,
          },
          {
            functionVersion: edgeFunction.currentVersion,
            eventType: LambdaEdgeEventType.ORIGIN_REQUEST,
          },
          {
            functionVersion: edgeFunction.currentVersion,
            eventType: LambdaEdgeEventType.VIEWER_RESPONSE,
          },
        ],
      },
    });

    this.smokeUrl = `https://${this.distribution.distributionDomainName}`;
    new CfnOutput(this, "MicroVmEdgeSmokeUrl", { value: this.smokeUrl });
    new CfnOutput(this, "MicroVmEdgeSmokeOriginHost", { value: originHost });
  }
}

function toHost(endpoint: string): string {
  const normalized = endpoint.includes("://") ? endpoint : `https://${endpoint}`;
  const host = new URL(normalized).host;
  if (host.length === 0 || !host.endsWith(".on.aws")) {
    throw new Error("microVmEndpoint must be a Lambda MicroVM .on.aws endpoint");
  }
  return host;
}

/** The token parameter always lives in us-east-1 next to the Edge function. */
export const SMOKE_PARAMETER_REGION = "us-east-1";

function validateParameterName(name: string): string {
  if (!/^\/[A-Za-z0-9_.\-/]{1,1010}$/.test(name)) {
    throw new Error(`microVmAuthTokenParameterName must be an absolute SSM name: "${name}"`);
  }
  return name;
}

/** Widest viewer ranges accepted for the smoke allowlist (IPv4 /24, IPv6 /48). */
const MIN_SMOKE_PREFIX = { v4: 24, v6: 48 } as const;

/**
 * Synth-time CIDR validation. Rejects allow-all ranges and anything wider than
 * IPv4 /24 or IPv6 /48: the smoke distribution injects MicroVM credentials for
 * every allowlisted client, so the source IP must identify the operator.
 */
export function validateCidr(cidr: string): string {
  const trimmed = cidr.trim();
  const [addr, prefixText, extra] = trimmed.split("/");
  const prefix = Number(prefixText);
  if (addr === undefined || prefixText === undefined || extra !== undefined || !/^\d+$/.test(prefixText)) {
    throw new Error(`Invalid CIDR "${cidr}"`);
  }
  const isV4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(addr) && addr.split(".").every((o) => Number(o) <= 255);
  const isV6 = !isV4 && addr.includes(":") && /^[0-9a-fA-F:]+$/.test(addr);
  if (!isV4 && !isV6) throw new Error(`Invalid CIDR address "${cidr}"`);
  const max = isV4 ? 32 : 128;
  if (prefix > max) throw new Error(`Invalid CIDR prefix "${cidr}"`);
  if (prefix === 0) throw new Error(`Allow-all CIDR "${cidr}" is not permitted`);
  const min = isV4 ? MIN_SMOKE_PREFIX.v4 : MIN_SMOKE_PREFIX.v6;
  if (prefix < min) {
    throw new Error(`CIDR "${cidr}" is too wide; use /${min} or narrower (ideally your /32 or /128)`);
  }
  return trimmed;
}

/**
 * Lambda@Edge source for the smoke distribution.
 * - viewer-request: 403 unless the client IP is in the allowlist.
 * - origin-request: read X-aws-proxy-auth from SSM (cached 60 s) and inject it.
 * - viewer-response: frame-ancestors 'none' (the smoke URL is opened directly).
 * Lambda@Edge has no environment variables, so only non-secret config
 * (parameter name, port, CIDRs) is inlined.
 */
export function smokeEdgeFunctionSource(input: {
  readonly parameterName: string;
  readonly authPort: string;
  readonly allowedCidrs: readonly string[];
}): string {
  return `
const PARAMETER_NAME = ${JSON.stringify(input.parameterName)};
const PARAMETER_REGION = ${JSON.stringify(SMOKE_PARAMETER_REGION)};
const AUTH_PORT = ${JSON.stringify(input.authPort)};
const ALLOWED_CIDRS = ${JSON.stringify(input.allowedCidrs)};
const TOKEN_TTL_MS = 60000;

let ssmClient;
let cached = { value: undefined, at: 0 };

function v4ToBig(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  let n = 0n;
  for (const p of parts) {
    if (!/^\\d{1,3}$/.test(p) || Number(p) > 255) return undefined;
    n = (n << 8n) + BigInt(Number(p));
  }
  return n;
}

function v6ToBig(ip) {
  if (!/^[0-9a-fA-F:.]+$/.test(ip)) return undefined;
  let head = ip;
  let tailV4;
  const lastColon = ip.lastIndexOf(":");
  if (ip.slice(lastColon + 1).includes(".")) {
    tailV4 = v4ToBig(ip.slice(lastColon + 1));
    if (tailV4 === undefined) return undefined;
    head = ip.slice(0, lastColon) + ":0:0";
  }
  const halves = head.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] === "" ? [] : halves[0].split(":");
  const right = halves.length === 2 && halves[1] !== "" ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || missing < 0) return undefined;
  const groups = [...left, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...right];
  let n = 0n;
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return undefined;
    n = (n << 16n) + BigInt(parseInt(g, 16));
  }
  if (tailV4 !== undefined) n = (n & ~0xffffffffn) | tailV4;
  return n;
}

function parse(ip) {
  const v4 = v4ToBig(ip);
  if (v4 !== undefined) return { bits: 32, n: v4 };
  const v6 = v6ToBig(ip);
  if (v6 !== undefined) return { bits: 128, n: v6 };
  return undefined;
}

function ipAllowed(ip) {
  const addr = parse(String(ip || ""));
  if (addr === undefined) return false;
  return ALLOWED_CIDRS.some((cidr) => {
    const [base, prefixText] = cidr.split("/");
    const net = parse(base);
    if (net === undefined || net.bits !== addr.bits) return false;
    const shift = BigInt(net.bits - Number(prefixText));
    return (net.n >> shift) === (addr.n >> shift);
  });
}

async function getAuthToken(now) {
  if (cached.value !== undefined && now - cached.at < TOKEN_TTL_MS) return cached.value;
  if (ssmClient === undefined) {
    const { SSMClient } = require("@aws-sdk/client-ssm");
    ssmClient = new SSMClient({ region: PARAMETER_REGION });
  }
  const { GetParameterCommand } = require("@aws-sdk/client-ssm");
  const out = await ssmClient.send(new GetParameterCommand({ Name: PARAMETER_NAME, WithDecryption: true }));
  const value = out && out.Parameter && out.Parameter.Value;
  if (typeof value !== "string" || value.length === 0) throw new Error("auth token parameter is empty");
  cached = { value, at: now };
  return value;
}

function deny(status, description) {
  return {
    status: String(status),
    statusDescription: description,
    headers: {
      "content-type": [{ key: "Content-Type", value: "text/plain" }],
      "cache-control": [{ key: "Cache-Control", value: "no-store" }],
    },
    body: description,
  };
}

exports.ipAllowed = ipAllowed;
exports.handler = async (event) => {
  const record = event.Records[0].cf;
  const eventType = record.config.eventType;

  if (eventType === "viewer-request") {
    return ipAllowed(record.request.clientIp) ? record.request : deny(403, "Forbidden");
  }

  if (eventType === "viewer-response") {
    const response = record.response;
    delete response.headers["x-frame-options"];
    response.headers["content-security-policy"] = [
      { key: "Content-Security-Policy", value: "frame-ancestors 'none'" }
    ];
    return response;
  }

  const request = record.request;
  let token;
  try {
    token = await getAuthToken(Date.now());
  } catch (err) {
    // Fail closed without logging the parameter value.
    console.error("[smoke] auth token unavailable:", err && err.name);
    return deny(503, "Service Unavailable");
  }
  request.headers["x-aws-proxy-auth"] = [{ key: "X-aws-proxy-auth", value: token }];
  request.headers["x-aws-proxy-port"] = [{ key: "X-aws-proxy-port", value: AUTH_PORT }];
  return request;
};
`;
}
