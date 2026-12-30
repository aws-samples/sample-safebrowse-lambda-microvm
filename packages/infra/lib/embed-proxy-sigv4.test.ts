// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * The Lambda@Edge resolver call is SigV4-signed and the resolver route is
 * IAM-authorized with an invoke grant scoped to the edge role only.
 */
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";

import { Sha256 } from "@aws-crypto/sha256-js";
import { SignatureV4 } from "@smithy/signature-v4";
import { Match } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";

import { edgeFunctionSource } from "./embed-proxy-construct.js";
import { makeTestApp, synthStackTemplate, stableStringify } from "./test-support.js";
import { resolveEnvConfig } from "../config/env.js";
import { SafeBrowseInfraStack } from "./safebrowse-infra-stack.js";
import { Template } from "aws-cdk-lib/assertions";

const require = createRequire(import.meta.url);

interface SignedRequest {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function loadEdgeModule(apiUrl: string, region: string): {
  buildSignedResolveRequest: (token: string, env: Record<string, string>, now: Date) => SignedRequest;
} {
  const module = { exports: {} as Record<string, unknown> };
  runInNewContext(edgeFunctionSource(apiUrl, region), {
    require,
    module,
    exports: module.exports,
    process,
    Buffer,
    URL,
  });
  return module.exports as never;
}

const CREDS = {
  AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
  AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
  AWS_SESSION_TOKEN: "session-token-example",
};

describe("edge SigV4 signing", () => {
  const edge = loadEdgeModule("https://abc123.execute-api.us-east-1.amazonaws.com/", "us-east-1");
  const now = new Date("2026-11-20T12:34:56.789Z");

  it("produces the same Authorization header as the AWS SDK SigV4 signer", async () => {
    const signed = edge.buildSignedResolveRequest("tok-1", CREDS, now);
    expect(signed.method).toBe("POST");
    expect(signed.url.pathname).toBe("/internal/embed-resolve");
    expect(JSON.parse(signed.body)).toEqual({ token: "tok-1" });

    const signer = new SignatureV4({
      service: "execute-api",
      region: "us-east-1",
      sha256: Sha256,
      credentials: {
        accessKeyId: CREDS.AWS_ACCESS_KEY_ID,
        secretAccessKey: CREDS.AWS_SECRET_ACCESS_KEY,
        sessionToken: CREDS.AWS_SESSION_TOKEN,
      },
    });
    const reference = await signer.sign(
      {
        method: "POST",
        protocol: "https:",
        hostname: signed.url.host,
        path: signed.url.pathname,
        headers: {
          host: signed.url.host,
          "content-type": "application/json",
          "x-amz-content-sha256": signed.headers["x-amz-content-sha256"]!,
        },
        body: signed.body,
      },
      { signingDate: now },
    );
    expect(signed.headers["authorization"]).toBe(reference.headers["authorization"]);
    expect(signed.headers["x-amz-security-token"]).toBe(CREDS.AWS_SESSION_TOKEN);
    expect(signed.headers["x-amz-date"]).toBe("20261120T123456Z");
  });

  it("fails closed when execution role credentials are missing", () => {
    expect(() => edge.buildSignedResolveRequest("tok", {}, now)).toThrow(/credentials/);
  });

  it("never puts the embed token in the resolver URL", () => {
    const signed = edge.buildSignedResolveRequest("tok-secret", CREDS, now);
    expect(signed.url.toString()).not.toContain("tok-secret");
  });
});

describe("IAM-authorized resolver route", () => {
  const template = synthStackTemplate("dev");

  it("protects POST /internal/embed-resolve with AWS_IAM and removes the public route", () => {
    template.hasResourceProperties("AWS::ApiGatewayV2::Route", {
      RouteKey: "POST /internal/embed-resolve",
      AuthorizationType: "AWS_IAM",
    });
    const routes = Object.values(template.findResources("AWS::ApiGatewayV2::Route")).map(
      (r) => (r as { Properties: { RouteKey: string; AuthorizationType?: string } }).Properties,
    );
    expect(routes.map((r) => r.RouteKey)).not.toContain("GET /embed-resolve/{token}");
    // Every non-internal route remains JWT protected; nothing is NONE.
    for (const route of routes) {
      expect(route.AuthorizationType).not.toBe("NONE");
    }
  });

  it("grants execute-api:Invoke on exactly the resolver route ARN", () => {
    const policies = template.findResources("AWS::IAM::Policy");
    const invokeStatements = Object.values(policies).flatMap((policy) =>
      (
        policy as {
          Properties: { PolicyDocument: { Statement: { Action: unknown; Resource: unknown }[] } };
        }
      ).Properties.PolicyDocument.Statement.filter((st) => st.Action === "execute-api:Invoke"),
    );
    expect(invokeStatements).toHaveLength(1);
    const resource = stableStringify(invokeStatements[0]!.Resource);
    expect(resource).toContain("/POST/internal/embed-resolve");
    expect(resource).not.toMatch(/\/\*\/\*|"\*"/);
  });

  it("prod synthesizes with only the IAM-authorized resolver route", () => {
    const app = makeTestApp();
    const stack = new SafeBrowseInfraStack(app, "SafeBrowse-prod", {
      stackName: "safebrowse-prod",
      env: { account: "111122223333", region: "us-east-1" },
      config: resolveEnvConfig("prod"),
    });
    const routes = Template.fromStack(stack).findResources("AWS::ApiGatewayV2::Route");
    const keys = Object.values(routes).map(
      (r) => (r as { Properties: { RouteKey: string } }).Properties.RouteKey,
    );
    expect(keys).not.toContain("GET /embed-resolve/{token}");
    expect(keys).toContain("POST /internal/embed-resolve");
  });
});
