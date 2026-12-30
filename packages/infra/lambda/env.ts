// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Config_Value readers for the infra-owned Lambda adapters (task 6.1).
 *
 * Each `NodejsFunction` receives its Config_Values as environment variables
 * injected from provisioned-resource references by `ControlPlaneConstruct`
 * (task 7.1) and `MicroVmAccessConstruct` (task 12.1) — never hardcoded
 * (design.md → "Config_Value catalog", Req 9.2 / 9.3). These helpers read those
 * values from `process.env` and fail fast with a descriptive error naming any
 * required-but-missing value (mirroring the stack-level fail-fast convention,
 * Req 9.6), so a misconfigured deploy surfaces clearly instead of failing deep
 * inside a use-case.
 */

import {
  SUPPORTED_REGIONS,
  type SupportedRegion,
} from "@safebrowse/shared";

/**
 * Read a required Config_Value from `process.env`, throwing a descriptive error
 * naming the offending variable when it is absent or empty.
 */
export function requireEnv(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const value = env[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Lambda adapter is missing required Config_Value "${name}"`);
  }
  return value;
}

/**
 * Read an optional positive-integer Config_Value, returning `fallback` when it
 * is unset and throwing when it is present but not a positive integer.
 */
export function optionalIntEnv(
  name: string,
  fallback: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[name];
  if (raw === undefined || raw.length === 0) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(
      `Lambda adapter received an invalid integer Config_Value "${name}": "${raw}"`,
    );
  }
  return parsed;
}

/**
 * MicroVM launch parameters derived from `microvm-image/run-microvm.launch.json`
 * and injected into the create-session function by `MicroVmAccessConstruct`
 * (design.md → "Config passed to create-session", Req 8.4).
 */
export interface MicroVmLaunchConfig {
  /** Per-region pinned image references (Req 8.1). */
  readonly imageRefByRegion: Readonly<Record<SupportedRegion, string>>;
  /** Legacy single-region image ref (same as us-east-1 entry). */
  readonly imageRef: string;
  /** The MicroVM listen port (design default `3000`). */
  readonly port: number;
  /** Baseline memory tier in MB (design default `2048`). */
  readonly baselineMemoryMb: number;
  /** Baseline vCPU tier (design default `1`). */
  readonly baselineVcpu: number;
  /** Peak memory tier in MB (design default `4096`). */
  readonly peakMemoryMb: number;
  /** Peak vCPU tier (design default `2`). */
  readonly peakVcpu: number;
}

/** Env key suffix for a supported region, e.g. `us-east-1` → `US_EAST_1`. */
function regionEnvSuffix(region: SupportedRegion): string {
  return region.replace(/-/g, "_").toUpperCase();
}

/**
 * Read per-region MicroVM image references from `process.env`.
 *
 * Resolution order per region:
 * 1. `MICROVM_IMAGE_REFS` JSON map
 * 2. `MICROVM_IMAGE_REF_<REGION>` (e.g. `MICROVM_IMAGE_REF_US_EAST_1`)
 * 3. `MICROVM_IMAGE_REF` fallback
 */
export function readImageRefByRegion(
  env: NodeJS.ProcessEnv = process.env,
): Readonly<Record<SupportedRegion, string>> {
  const fallback = env["MICROVM_IMAGE_REF"] ?? "";
  let jsonOverrides: Partial<Record<SupportedRegion, string>> = {};
  const jsonRaw = env["MICROVM_IMAGE_REFS"];
  if (typeof jsonRaw === "string" && jsonRaw.length > 0) {
    try {
      jsonOverrides = JSON.parse(jsonRaw) as Partial<Record<SupportedRegion, string>>;
    } catch {
      throw new Error('Lambda adapter received invalid JSON Config_Value "MICROVM_IMAGE_REFS"');
    }
  }

  const result = {} as Record<SupportedRegion, string>;
  for (const region of SUPPORTED_REGIONS) {
    const perRegionKey = `MICROVM_IMAGE_REF_${regionEnvSuffix(region)}`;
    result[region] = jsonOverrides[region] ?? env[perRegionKey] ?? fallback;
  }
  return result;
}

/** Resolve the image reference for a selected launch region. */
export function resolveImageRef(
  region: SupportedRegion,
  imageRefByRegion: Readonly<Record<SupportedRegion, string>>,
): string {
  const ref = imageRefByRegion[region];
  if (typeof ref !== "string" || ref.length === 0) {
    throw new Error(`MicroVM image reference is not configured for region ${region}`);
  }
  return ref;
}

/**
 * Read the {@link MicroVmLaunchConfig} from `process.env`.
 *
 * The `MICROVM_*` variables are injected by a later task (12.1); until then this
 * reads defensively — the numeric sizing falls back to the design's documented
 * defaults and `imageRef` defaults to empty (the MicroVM operations are
 * placeholder stubs pending the confirmed API surface, see
 * `microvm-operations.ts`).
 */
export function readMicroVmLaunchConfig(
  env: NodeJS.ProcessEnv = process.env,
): MicroVmLaunchConfig {
  const imageRefByRegion = readImageRefByRegion(env);
  return {
    imageRefByRegion,
    imageRef: imageRefByRegion["us-east-1"],
    port: optionalIntEnv("MICROVM_PORT", 3000, env),
    baselineMemoryMb: optionalIntEnv("MICROVM_BASELINE_MEM_MB", 2048, env),
    baselineVcpu: optionalIntEnv("MICROVM_BASELINE_VCPU", 1, env),
    peakMemoryMb: optionalIntEnv("MICROVM_PEAK_MEM_MB", 4096, env),
    peakVcpu: optionalIntEnv("MICROVM_PEAK_VCPU", 2, env),
  };
}

/** Build the standard Lambda MicroVM network-connector ARN for a region. */
export function networkConnectorArn(region: SupportedRegion, connector: string): string {
  return `arn:aws:lambda:${region}:aws:network-connector:aws-network-connector:${connector}`;
}
