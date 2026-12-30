// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Discover tests across the infra package's bin/lib/config/lambda/gateway sources.
    include: ["**/*.{test,spec}.ts"],
    exclude: ["node_modules", "cdk.out", "dist"],
    environment: "node",
    globals: false,
    // Full-stack synth bundles every Lambda with esbuild; under parallel
    // workers a single synth can exceed 30 s on a laptop.
    testTimeout: 120_000,
  },
});
