// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { describe, expect, it } from "vitest";

import {
  DEFAULT_LAUNCH_REGION,
  SUPPORTED_REGIONS,
  isSupportedRegion,
  parseLaunchRegion,
} from "./regions.js";

describe("SupportedRegion", () => {
  it("lists the five supported regions", () => {
    expect(SUPPORTED_REGIONS).toEqual([
      "us-east-1",
      "us-east-2",
      "us-west-2",
      "eu-west-1",
      "ap-northeast-1",
    ]);
  });

  it("validates supported regions totally", () => {
    for (const region of SUPPORTED_REGIONS) {
      expect(isSupportedRegion(region)).toBe(true);
      expect(parseLaunchRegion(region)).toBe(region);
    }
  });

  it("defaults absent region to us-east-1", () => {
    expect(parseLaunchRegion(undefined)).toBe(DEFAULT_LAUNCH_REGION);
    expect(parseLaunchRegion(null)).toBe(DEFAULT_LAUNCH_REGION);
    expect(parseLaunchRegion("")).toBe(DEFAULT_LAUNCH_REGION);
  });

  it("rejects unsupported regions", () => {
    expect(parseLaunchRegion("ap-south-1")).toBeNull();
    expect(parseLaunchRegion("invalid")).toBeNull();
    expect(isSupportedRegion("eu-central-1")).toBe(false);
  });
});
