// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { describe, expect, it } from "vitest";

import {
  networkConnectorArn,
  readImageRefByRegion,
  resolveImageRef,
} from "./env.js";
import { stableStringify } from "../lib/test-support.js";

describe("readImageRefByRegion", () => {
  it("maps all supported regions from MICROVM_IMAGE_REFS JSON", () => {
    const refs = readImageRefByRegion({
      MICROVM_IMAGE_REFS: stableStringify({
        "us-east-1": "img-east",
        "us-east-2": "img-east2",
        "us-west-2": "img-west",
        "eu-west-1": "img-eu",
        "ap-northeast-1": "img-ap",
      }),
    });
    expect(refs["us-east-1"]).toBe("img-east");
    expect(refs["ap-northeast-1"]).toBe("img-ap");
    expect(resolveImageRef("eu-west-1", refs)).toBe("img-eu");
  });

  it("falls back to MICROVM_IMAGE_REF for every region", () => {
    const refs = readImageRefByRegion({ MICROVM_IMAGE_REF: "default-img" });
    for (const region of [
      "us-east-1",
      "us-east-2",
      "us-west-2",
      "eu-west-1",
      "ap-northeast-1",
    ] as const) {
      expect(refs[region]).toBe("default-img");
    }
  });
});

describe("networkConnectorArn", () => {
  it("parameterizes connector ARNs by region", () => {
    expect(networkConnectorArn("us-west-2", "ALL_INGRESS")).toBe(
      "arn:aws:lambda:us-west-2:aws:network-connector:aws-network-connector:ALL_INGRESS",
    );
    expect(networkConnectorArn("eu-west-1", "INTERNET_EGRESS")).toBe(
      "arn:aws:lambda:eu-west-1:aws:network-connector:aws-network-connector:INTERNET_EGRESS",
    );
  });
});
