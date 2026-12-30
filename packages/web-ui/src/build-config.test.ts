// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { UserConfig, UserConfigFnObject } from "vite";

import viteConfig from "../vite.config";

describe("production build config does not ship source maps", () => {
  it("does not emit source maps", () => {
    const resolved = (viteConfig as UserConfigFnObject)({
      mode: "production",
      command: "build",
      isSsrBuild: false,
      isPreview: false,
    }) as UserConfig;
    expect(resolved.build?.sourcemap).toBe(false);
  });
});
