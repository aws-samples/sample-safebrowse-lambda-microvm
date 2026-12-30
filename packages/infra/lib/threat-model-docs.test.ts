// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/** Keeps THREAT_MODEL.md in step with the Edge cache lifetime, so the documented authorization lag stays accurate. */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));

describe("THREAT_MODEL.md Edge authorization lag", () => {
  it("documents the viewer cache lifetime that the Edge code uses", () => {
    const edge = readFileSync(join(here, "embed-proxy-construct.ts"), "utf8");
    const match = /const VIEWER_CACHE_MAX_TTL_MS = (\d+);/.exec(edge);
    expect(match).not.toBeNull();
    const seconds = Number(match![1]) / 1000;

    const doc = readFileSync(join(here, "..", "..", "..", "THREAT_MODEL.md"), "utf8");
    const t4 = doc.split("\n").find((line) => line.startsWith("| T4 |")) ?? "";
    expect(t4).toContain(`up to ${seconds} seconds`);
    expect(t4).toMatch(/after a session is deleted/);
  });
});
