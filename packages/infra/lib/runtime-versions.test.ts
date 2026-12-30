// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/** No Lambda (incl. Lambda@Edge and custom resources) uses a deprecated Node.js runtime. */
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";

import { MicroVmEdgeSmokeStack } from "./microvm-edge-smoke-stack.js";
import { synthStackTemplate } from "./test-support.js";

function runtimes(template: Template): string[] {
  return Object.values(template.findResources("AWS::Lambda::Function")).map(
    (r) => String((r as { Properties: { Runtime?: string } }).Properties.Runtime),
  );
}

describe("runtime versions", () => {
  it.each(["dev", "prod"] as const)("env=%s: every function runs nodejs24.x", (env) => {
    const found = runtimes(synthStackTemplate(env));
    expect(found.length).toBeGreaterThan(0);
    for (const r of found) {
      if (r.startsWith("nodejs")) expect(r).toBe("nodejs24.x");
    }
  });

  it("smoke stack edge function runs nodejs24.x", () => {
    const stack = new MicroVmEdgeSmokeStack(new App(), "Smoke", {
      env: { account: "111122223333", region: "us-east-1" },
      microVmEndpoint: "abc.lambda-microvm.us-east-1.on.aws",
      microVmAuthTokenParameterName: "/safebrowse/smoke/auth-token",
      allowedViewerCidrs: ["203.0.113.7/32"],
      microVmPort: "3000",
    });
    expect(runtimes(Template.fromStack(stack))).toContain("nodejs24.x");
    expect(runtimes(Template.fromStack(stack))).not.toContain("nodejs20.x");
  });
});
