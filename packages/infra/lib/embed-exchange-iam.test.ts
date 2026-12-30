// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/** The resolver may only write one-time/viewer items. */
import { describe, expect, it } from "vitest";

import { synthStackTemplate } from "./test-support.js";

describe("Resolver DynamoDB write scope", () => {
  it("grants resolve-embed-token PutItem only for EMBEDTOK#/EMBEDVIEW# partition keys", () => {
    const template = synthStackTemplate("dev");
    const policies = Object.values(template.findResources("AWS::IAM::Policy")) as {
      Properties: {
        Roles: unknown[];
        PolicyDocument: { Statement: { Action: unknown; Condition?: unknown }[] };
      };
    }[];
    const resolver = policies.filter((p) => JSON.stringify(p.Properties.Roles).match(/ResolveEmbedToken/i));
    const writes = resolver
      .flatMap((p) => p.Properties.PolicyDocument.Statement)
      .filter((st) => [st.Action].flat().some((a) => /dynamodb:(PutItem|UpdateItem|DeleteItem|BatchWriteItem)/.test(String(a))));
    expect(writes).toHaveLength(1);
    expect([writes[0]!.Action].flat()).toEqual(["dynamodb:PutItem"]);
    expect(writes[0]!.Condition).toEqual({
      "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["EMBEDTOK#*", "EMBEDVIEW#*"] },
    });
  });
});

describe("only the expected roles can write the session table", () => {
  const actionsFor = (roleMatch: RegExp): string[] => {
    const template = synthStackTemplate("dev");
    const policies = Object.values(template.findResources("AWS::IAM::Policy")) as {
      Properties: { Roles: unknown[]; PolicyDocument: { Statement: { Action: unknown }[] } };
    }[];
    return policies
      .filter((p) => roleMatch.test(JSON.stringify(p.Properties.Roles)))
      .flatMap((p) => p.Properties.PolicyDocument.Statement)
      .flatMap((st) => [st.Action].flat().map(String))
      .filter((a) => a.startsWith("dynamodb:"))
      .sort();
  };

  it("create-session gets only GetItem, Query, PutItem and UpdateItem", () => {
    expect([...new Set(actionsFor(/CreateSession(?!.*Embed)/i))]).toEqual([
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:Query",
      "dynamodb:UpdateItem",
    ]);
  });

  it("delete-session gets only GetItem and UpdateItem", () => {
    expect([...new Set(actionsFor(/DeleteSession/i))]).toEqual(["dynamodb:GetItem", "dynamodb:UpdateItem"]);
  });
});

describe("create-session timeout leaves room to provision and wait for the browser", () => {
  it("the function timeout exceeds provisioning plus browser-ready budgets", async () => {
    const { BROWSER_READY_TIMEOUT_SEC, PROVISION_TIMEOUT_SEC } = await import("@safebrowse/shared");
    const fns = synthStackTemplate("dev").findResources("AWS::Lambda::Function", {
      Properties: { FunctionName: "safebrowse-dev-create-session" },
    });
    const [fn] = Object.values(fns) as { Properties: { Timeout: number } }[];
    expect(fn).toBeDefined();
    expect(fn!.Properties.Timeout).toBeGreaterThan(PROVISION_TIMEOUT_SEC + BROWSER_READY_TIMEOUT_SEC);
    expect(fn!.Properties.Timeout).toBe(60);
  });
});
