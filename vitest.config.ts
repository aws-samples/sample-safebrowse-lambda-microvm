// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Discover tests across every workspace package.
    include: [
      "packages/*/src/**/*.{test,spec}.ts",
      "packages/*/lambda/**/*.{test,spec}.ts",
      "microvm-image/**/*.{test,spec}.ts",
    ],
    environment: "node",
    globals: false,
    // Property-based tests can run 100+ iterations; give them room.
    testTimeout: 30_000,
  },
});
