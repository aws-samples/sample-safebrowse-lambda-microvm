// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

describe("App routing", () => {
  it("registers the embedded session viewer route", () => {
    const appPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "App.tsx");
    const source = readFileSync(appPath, "utf8");

    expect(source).toContain("/sessions/:sessionId/view");
    expect(source).toContain("SessionViewer");
  });

  it("uses a login page that redirects instead of a placeholder", () => {
    const appPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "App.tsx");
    const source = readFileSync(appPath, "utf8");

    expect(source).toContain("function LoginPage");
    expect(source).not.toContain("Login (coming soon)");
    expect(source).toContain('path="/callback"');
  });
});
