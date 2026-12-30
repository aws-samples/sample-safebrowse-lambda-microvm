// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * The token-only get/delete services and the
 * session-token connect check they used were never deployed and are removed.
 * Deployed session routes authorize by Cognito JWT `sub` plus an owner check.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import * as controlPlane from "../index.js";

const REMOVED = ["authorizeConnect", "GetSessionService", "DeleteSessionService"] as const;

describe("a session token alone cannot authorize get or delete", () => {
  it("the control-plane package no longer exports the removed services", () => {
    for (const name of REMOVED) {
      expect(Object.keys(controlPlane)).not.toContain(name);
    }
  });

  it("no Lambda handler references them", () => {
    const lambdaDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "infra", "lambda");
    const handlers = readdirSync(lambdaDir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    expect(handlers.length).toBeGreaterThan(5);
    for (const file of handlers) {
      const source = readFileSync(join(lambdaDir, file), "utf8");
      for (const name of [...REMOVED, "skipStoredHashBinding"]) {
        expect(source, `${file} references ${name}`).not.toContain(name);
      }
    }
  });
});
