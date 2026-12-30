// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";

import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";

import {
  MicroVmEdgeSmokeStack,
  smokeEdgeFunctionSource,
  validateCidr,
} from "./microvm-edge-smoke-stack.js";
import { stableStringify } from "./test-support.js";

const nodeRequire = createRequire(import.meta.url);
const PARAM = "/safebrowse/smoke/auth-token";
const SECRET = "jwe-secret-value-never-in-template";

function makeStack(overrides: Partial<{ allowedViewerCidrs: string[]; kms: string }> = {}) {
  const app = new App();
  return new MicroVmEdgeSmokeStack(app, "Smoke", {
    env: { account: "111122223333", region: "us-east-1" },
    microVmEndpoint: "abc.lambda-microvm.us-east-1.on.aws",
    microVmAuthTokenParameterName: PARAM,
    ...(overrides.kms !== undefined ? { microVmAuthTokenKmsKeyArn: overrides.kms } : {}),
    allowedViewerCidrs: overrides.allowedViewerCidrs ?? ["203.0.113.7/32", "2001:db8::/48"],
    microVmPort: "3000",
  });
}

interface EdgeModule {
  handler: (event: unknown) => Promise<Record<string, unknown>>;
  ipAllowed: (ip: string) => boolean;
}

function loadEdge(ssmValue: string | Error, calls: unknown[] = []): EdgeModule {
  const fakeSsm = {
    SSMClient: class {
      async send(cmd: { input: unknown }) {
        calls.push(cmd.input);
        if (ssmValue instanceof Error) throw ssmValue;
        return { Parameter: { Value: ssmValue } };
      }
    },
    GetParameterCommand: class {
      constructor(readonly input: unknown) {}
    },
  };
  const module = { exports: {} as Record<string, unknown> };
  runInNewContext(
    smokeEdgeFunctionSource({
      parameterName: PARAM,
      authPort: "3000",
      allowedCidrs: ["203.0.113.0/24", "2001:db8::/48"],
    }),
    {
      require: (id: string) => (id === "@aws-sdk/client-ssm" ? fakeSsm : nodeRequire(id)),
      module,
      exports: module.exports,
      console: { error: () => undefined },
      Date,
    },
  );
  return module.exports as unknown as EdgeModule;
}

const ev = (eventType: string, extra: Record<string, unknown>) => ({
  Records: [{ cf: { config: { eventType }, ...extra } }],
});

describe("MicroVmEdgeSmokeStack", () => {
  it("wires viewer-request, origin-request and viewer-response Edge hooks", () => {
    const template = Template.fromStack(makeStack());
    template.resourceCountIs("AWS::CloudFront::Distribution", 1);
    template.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: {
        DefaultCacheBehavior: Match.objectLike({
          LambdaFunctionAssociations: Match.arrayWith([
            Match.objectLike({ EventType: "viewer-request" }),
            Match.objectLike({ EventType: "origin-request" }),
            Match.objectLike({ EventType: "viewer-response" }),
          ]),
        }),
      },
    });
  });

  it("never inlines the auth token; grants GetParameter on that one parameter only", () => {
    const stack = makeStack();
    const json = stableStringify(Template.fromStack(stack).toJSON());
    expect(json).not.toContain(SECRET);
    expect(json).not.toContain("AUTH_TOKEN =");
    const policies = Template.fromStack(stack).findResources("AWS::IAM::Policy");
    const statements = Object.values(policies).flatMap(
      (p) => (p as { Properties: { PolicyDocument: { Statement: unknown[] } } }).Properties.PolicyDocument.Statement,
    ) as { Action: string; Resource: unknown }[];
    const ssm = statements.filter((s) => s.Action === "ssm:GetParameter");
    expect(ssm).toHaveLength(1);
    expect(stableStringify(ssm[0]!.Resource)).toContain(":parameter/safebrowse/smoke/auth-token");
    expect(stableStringify(ssm[0]!.Resource)).not.toContain("*");
    expect(statements.some((s) => s.Action === "kms:Decrypt")).toBe(false);
  });

  it("scopes kms:Decrypt to the given key via SSM when a CMK is used", () => {
    const kms = "arn:aws:kms:us-east-1:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab";
    Template.fromStack(makeStack({ kms })).hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: "kms:Decrypt",
            Resource: kms,
            Condition: { StringEquals: { "kms:ViaService": "ssm.us-east-1.amazonaws.com" } },
          }),
        ]),
      },
    });
  });

  it("rejects missing, malformed and allow-all viewer CIDRs at synth", () => {
    expect(() => makeStack({ allowedViewerCidrs: [] })).toThrow(/at least one/);
    expect(() => validateCidr("0.0.0.0/0")).toThrow(/Allow-all/);
    expect(() => validateCidr("::/0")).toThrow(/Allow-all/);
    expect(() => validateCidr("10.0.0.1")).toThrow();
    expect(() => validateCidr("300.1.1.1/32")).toThrow();
    expect(validateCidr("198.51.100.4/32")).toBe("198.51.100.4/32");
  });

  it("rejects viewer CIDRs wider than IPv4 /24 or IPv6 /48, so the smoke endpoint is not opened to wide address ranges", () => {
    expect(() => validateCidr("10.0.0.0/16")).toThrow(/too wide/);
    expect(() => validateCidr("203.0.113.0/23")).toThrow(/too wide/);
    expect(() => validateCidr("2001:db8::/32")).toThrow(/too wide/);
    expect(validateCidr("203.0.113.0/24")).toBe("203.0.113.0/24");
    expect(validateCidr("2001:db8::/48")).toBe("2001:db8::/48");
    expect(() => makeStack({ allowedViewerCidrs: ["198.51.100.0/8"] })).toThrow(/too wide/);
  });

  it("edge viewer-request allows only allowlisted IPv4/IPv6 clients", async () => {
    const edge = loadEdge(SECRET);
    expect(edge.ipAllowed("203.0.113.99")).toBe(true);
    expect(edge.ipAllowed("203.0.114.1")).toBe(false);
    expect(edge.ipAllowed("2001:db8:0:ffff::1")).toBe(true);
    expect(edge.ipAllowed("2001:db9::1")).toBe(false);
    expect(edge.ipAllowed("garbage")).toBe(false);
    const denied = await edge.handler(ev("viewer-request", { request: { clientIp: "198.51.100.1", headers: {} } }));
    expect(denied["status"]).toBe("403");
    const request = { clientIp: "203.0.113.5", headers: {} };
    expect(await edge.handler(ev("viewer-request", { request }))).toBe(request);
  });

  it("edge origin-request injects the SSM token (cached) and fails closed on error", async () => {
    const calls: unknown[] = [];
    const edge = loadEdge(SECRET, calls);
    const req = { headers: {} as Record<string, { value: string }[]> };
    const out = (await edge.handler(ev("origin-request", { request: req }))) as typeof req;
    expect(out.headers["x-aws-proxy-auth"]![0]!.value).toBe(SECRET);
    expect(out.headers["x-aws-proxy-port"]![0]!.value).toBe("3000");
    await edge.handler(ev("origin-request", { request: { headers: {} } }));
    expect(calls).toEqual([{ Name: PARAM, WithDecryption: true }]);

    const failing = loadEdge(new Error("AccessDenied"));
    const res = await failing.handler(ev("origin-request", { request: { headers: {} } }));
    expect(res["status"]).toBe("503");
    expect(stableStringify(res)).not.toContain(SECRET);
  });

  it("edge viewer-response forbids framing instead of stripping CSP", async () => {
    const edge = loadEdge(SECRET);
    const response = {
      headers: { "x-frame-options": [{ value: "SAMEORIGIN" }], "content-security-policy": [{ value: "x" }] },
    };
    const out = (await edge.handler(ev("viewer-response", { response }))) as typeof response;
    expect(out.headers["x-frame-options"]).toBeUndefined();
    expect(out.headers["content-security-policy"]![0]!.value).toBe("frame-ancestors 'none'");
  });
});
