// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Supported AWS regions for MicroVM session launch — single source of truth.
 *
 * The control plane accepts `region` on `POST /sessions`, persists
 * `launchRegion` on session records, and parameterizes the Lambda MicroVM SDK
 * client and image lookup by this value.
 */

/** The five regions the control plane can launch MicroVMs in. */
export const SUPPORTED_REGIONS = [
  "us-east-1",
  "us-east-2",
  "us-west-2",
  "eu-west-1",
  "ap-northeast-1",
] as const;

/** A region where the control plane may provision a MicroVM. */
export type SupportedRegion = (typeof SUPPORTED_REGIONS)[number];

/** Backward-compatible default when callers omit `region` (existing tests/API). */
export const DEFAULT_LAUNCH_REGION: SupportedRegion = "us-east-1";

const SUPPORTED_REGION_SET = new Set<string>(SUPPORTED_REGIONS);

/** True when `value` is one of {@link SUPPORTED_REGIONS}. */
export function isSupportedRegion(value: unknown): value is SupportedRegion {
  return typeof value === "string" && SUPPORTED_REGION_SET.has(value);
}

/**
 * Resolve a create-session `region` field to a {@link SupportedRegion}.
 *
 * - Absent / null / empty → {@link DEFAULT_LAUNCH_REGION} (backward compat).
 * - Present but not supported → `null` (caller returns `INVALID_REGION`).
 */
export function parseLaunchRegion(value: unknown): SupportedRegion | null {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_LAUNCH_REGION;
  }
  return isSupportedRegion(value) ? value : null;
}
