// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * `MicroVmAccessConstruct` — the SINGLE, separately-identifiable home for
 * every concern that depends on the (still-unconfirmed) AWS Lambda MicroVM
 * launch surface (design.md "MicroVM Access Design", Req 8.x).
 *
 * Isolation contract (Req 8.5): this construct provisions no shared
 * primitives. It takes the create-session (and, for task 12.2, delete-session)
 * functions as inputs and layers MicroVM concerns onto them **additively**. It
 * is referenced from exactly one place in `SafeBrowseInfraStack` (the last
 * construct, position 7). Removing that single `new MicroVmAccessConstruct(...)`
 * line leaves a fully synthesizable stack for every other concern (table, API,
 * authorizer, audit logs, gateway, get/delete functions). All MicroVM-specific
 * strings, the image reference, and (task 12.2) the launch/terminate action
 * names live only in this file, centralizing the "assumption to confirm"
 * surface.
 *
 * ### Scope — image-digest synth guard + sizing config + launch/terminate IAM
 *
 * Task 12.1 implemented the synth-time image-digest guard and the
 * create-session env-var injection. Task 12.2 layers on the least-privilege
 * MicroVM launch/terminate IAM ADDITIVELY: `microvm:RunMicroVm` +
 * `microvm:CreateMicroVmAuthToken` onto the create-session role (Req 8.2) and
 * `microvm:TerminateMicroVm` onto the delete-session role (Req 8.3). Every
 * `microvm:*` action string lives ONLY in this file (Req 8.5).
 *
 * ### Image reference resolution + synth-time guard (Req 8.1, 8.6)
 *
 * The construct reads `microvm-image/run-microvm.launch.json` at synth time and
 * uses **`image.ref`** — the pinned immutable digest — never the mutable
 * `image.tag` (Req 8.1). The committed launch file ships the placeholder
 * `...@sha256:REPLACE_WITH_PUSHED_DIGEST`, so validating it against a concrete
 * `@sha256:<64 hex>` digest **before** any template is produced makes synth
 * halt with a descriptive error until a real digest is pinned (Req 8.6) — no
 * template is emitted.
 *
 * #### Synth-time override (does NOT modify the committed launch.json)
 *
 * So the synth/test checkpoints (tasks 9, 15) can succeed WITHOUT editing the
 * committed placeholder, this construct first reads a CDK **context** value
 * (`microvmImageRef`). When supplied it is used as the resolved reference in
 * place of `launch.json`'s `image.ref`; otherwise the construct falls back to
 * `image.ref`. Either way the SAME digest guard is applied to the resolved
 * reference, so:
 *
 *   - `cdk synth -c env=dev`  (no override) → placeholder fails the guard →
 *     synth halts naming the unresolved ref (preserves Req 8.6).
 *   - `cdk synth -c env=dev -c microvmImageRef=safebrowse-browser-runtime@sha256:<64 hex>`
 *     → the well-formed override passes the guard → synth succeeds.
 *
 * The committed `run-microvm.launch.json` is never modified.
 *
 * ### Config injected into create-session (Req 8.4)
 *
 * All values are reference-derived from the parsed launch config (no re-typed
 * literals) and injected as create-session env vars:
 *
 * ```
 * MICROVM_IMAGE_REF        = resolved digest (override or launch.json image.ref)
 * MICROVM_IMAGE_REFS       = JSON map of SupportedRegion → image ref (same ref per region until per-region images exist)
 * MICROVM_PORT             = String(launch.networking.port)          // "3000"
 * MICROVM_BASELINE_MEM_MB  = String(launch.sizing.baseline.memoryMb) // "2048"
 * MICROVM_BASELINE_VCPU    = String(launch.sizing.baseline.vcpu)     // "1"
 * MICROVM_PEAK_MEM_MB      = String(launch.sizing.peak.memoryMb)     // "4096"
 * MICROVM_PEAK_VCPU        = String(launch.sizing.peak.vcpu)         // "2"
 * ```
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { Stack } from "aws-cdk-lib";
import { Construct } from "constructs";

import { Effect, PolicyStatement } from "aws-cdk-lib/aws-iam";

import type { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";

import { SUPPORTED_REGIONS } from "@safebrowse/shared";

import type { EnvConfig } from "../config/env.js";

/**
 * CDK context key that, when present, overrides the launch.json `image.ref` at
 * synth time (e.g. `cdk synth -c microvmImageRef=...@sha256:<64 hex>`). Lets
 * the synth/test checkpoints succeed without editing the committed placeholder.
 */
export const MICROVM_IMAGE_REF_CONTEXT_KEY = "microvmImageRef";

/**
 * Guard regex: a concrete, immutable image reference. Accepts either:
 * - Docker-style digest: `<name>@sha256:<64 lowercase hex>`
 * - AWS Lambda MicroVM ARN: `arn:aws:lambda:<region>:<account>:microvm-image:<name>`
 *
 * The committed placeholder (`...@sha256:REPLACE_WITH_PUSHED_DIGEST`) does not
 * match either pattern, so it is rejected (Req 8.1, 8.6).
 */
const IMAGE_DIGEST_PATTERN = /^[^@\s]+@sha256:[0-9a-f]{64}$/;
const IMAGE_ARN_PATTERN = /^arn:aws:lambda:[a-z0-9-]+:\d{12}:microvm-image:.+$/;

/**
 * MicroVM launch/terminate IAM action names — Lambda MicroVMs API actions.
 *
 * - create-session may launch a MicroVM and mint its auth token (Req 8.2).
 * - delete-session may terminate a MicroVM (Req 8.3).
 */
const MICROVM_RUN_ACTION = "lambda:RunMicrovm";
const MICROVM_CREATE_AUTH_TOKEN_ACTION = "lambda:CreateMicrovmAuthToken";
const MICROVM_GET_ACTION = "lambda:GetMicrovm";
const MICROVM_PASS_NETWORK_CONNECTOR_ACTION = "lambda:PassNetworkConnector";
const MICROVM_TERMINATE_ACTION = "lambda:TerminateMicrovm";

/**
 * Path to `microvm-image/run-microvm.launch.json`, resolved robustly relative
 * to this construct file so synth works regardless of the process CWD. This
 * file lives at `packages/infra/lib/`, so the repo root is three levels up.
 */
const LAUNCH_CONFIG_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "microvm-image",
  "run-microvm.launch.json",
);

/** Minimal shape of `run-microvm.launch.json` consumed at synth time. */
interface MicroVmLaunchConfig {
  readonly image: { readonly ref: string };
  readonly networking: { readonly port: number };
  readonly sizing: {
    readonly baseline: { readonly memoryMb: number; readonly vcpu: number };
    readonly peak: { readonly memoryMb: number; readonly vcpu: number };
  };
}

/**
 * IAM resource ARNs for the SafeBrowse MicroVM image. Per the Service
 * Authorization Reference, RunMicrovm / CreateMicrovmAuthToken / GetMicrovm /
 * TerminateMicrovm all require the `microvmImage` resource type
 * (`arn:${Partition}:lambda:${Region}:${Account}:microvm-image:${MicrovmImageName}`).
 *
 * - ARN ref → that exact image ARN (plus `:*` for any qualifier suffix).
 * - Digest ref (`<name>@sha256:...`) → the image name in every supported
 *   region of this account.
 */
export function microVmImageResourceArns(
  imageRef: string,
  account: string,
  partition: string,
  regions: readonly string[],
): string[] {
  const arnMatch = /^(arn:[^:]+:lambda:[a-z0-9-]+:\d{12}:microvm-image:[^:@\s]+)/.exec(imageRef);
  if (arnMatch) {
    const base = arnMatch[1]!;
    return [base, `${base}:*`];
  }
  const name = imageRef.split("@")[0]!;
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    throw new Error(`Cannot derive MicroVM image name from "${imageRef}"`);
  }
  return regions.flatMap((region) => {
    const base = `arn:${partition}:lambda:${region}:${account}:microvm-image:${name}`;
    return [base, `${base}:*`];
  });
}

/** Props for {@link MicroVmAccessConstruct}. */
export interface MicroVmAccessConstructProps {
  /** Resolved per-environment configuration (threaded for parity with the other constructs). */
  readonly config: EnvConfig;
  /**
   * The create-session function. Receives the MicroVM image ref, port, and
   * baseline/peak sizing env vars (Req 8.4) and the `microvm:RunMicroVm` +
   * `microvm:CreateMicroVmAuthToken` launch grants (Req 8.2).
   */
  readonly createSessionFn: NodejsFunction;
  /**
   * The delete-session (teardown) function. Receives only the
   * `microvm:TerminateMicroVm` grant (Req 8.3) — no other MicroVM action.
   */
  readonly deleteSessionFn: NodejsFunction;
  /**
   * The resolve-embed-token function. It mints the MicroVM auth token on
   * demand, so it (not create-session) receives `CreateMicrovmAuthToken`.
   */
  readonly resolveEmbedTokenFn?: NodejsFunction;
}

/**
 * Reads the committed launch config, validates the resolved image digest, and
 * injects the MicroVM launch config onto the create-session function for a
 * single deployment environment.
 */
export class MicroVmAccessConstruct extends Construct {
  /** The resolved, guard-validated MicroVM image digest injected into create-session. */
  readonly resolvedImageRef: string;

  constructor(scope: Construct, id: string, props: MicroVmAccessConstructProps) {
    super(scope, id);

    const { createSessionFn, deleteSessionFn, resolveEmbedTokenFn } = props;

    const launchConfig = MicroVmAccessConstruct.readLaunchConfig();

    // Prefer a synth-time context override, else fall back to the committed
    // launch.json ref. The guard below applies to whichever is resolved, so an
    // unresolved placeholder (or malformed override) halts synth (Req 8.6).
    const contextRef = scope.node.tryGetContext(MICROVM_IMAGE_REF_CONTEXT_KEY) as
      | string
      | undefined;
    const resolvedImageRef =
      typeof contextRef === "string" && contextRef.length > 0
        ? contextRef
        : launchConfig.image.ref;

    // Synth-time image-ref guard (Req 8.1, 8.6): accept either a concrete
    // `@sha256:<64 hex>` digest OR a Lambda MicroVM ARN. Reject the committed
    // placeholder or malformed references.
    if (
      (!IMAGE_DIGEST_PATTERN.test(resolvedImageRef) && !IMAGE_ARN_PATTERN.test(resolvedImageRef)) ||
      resolvedImageRef.includes("REPLACE_WITH_PUSHED_DIGEST")
    ) {
      throw new Error(
        `MicroVM_Image reference is an unresolved placeholder: "${resolvedImageRef}". ` +
          "Pin a concrete NAME@sha256:DIGEST (64 hex characters) reference or a Lambda MicroVM image ARN in " +
          "microvm-image/run-microvm.launch.json (or pass " +
          "-c " + MICROVM_IMAGE_REF_CONTEXT_KEY + "=DIGEST_OR_ARN at synth time) before synth.",
      );
    }

    this.resolvedImageRef = resolvedImageRef;

    const imageRefsByRegion = Object.fromEntries(
      SUPPORTED_REGIONS.map((region) => [region, resolvedImageRef]),
    );

    // Inject the MicroVM launch config onto create-session (Req 8.4). Every
    // value is reference-derived from the parsed launch config (or the resolved
    // override) — no re-typed literals. `addEnvironment` merges with the env
    // vars ControlPlaneConstruct already set.
    createSessionFn.addEnvironment("MICROVM_IMAGE_REF", resolvedImageRef);
    createSessionFn.addEnvironment(
      "MICROVM_IMAGE_REFS",
      JSON.stringify(imageRefsByRegion),
    );
    createSessionFn.addEnvironment("MICROVM_PORT", String(launchConfig.networking.port));
    createSessionFn.addEnvironment(
      "MICROVM_BASELINE_MEM_MB",
      String(launchConfig.sizing.baseline.memoryMb),
    );
    createSessionFn.addEnvironment(
      "MICROVM_BASELINE_VCPU",
      String(launchConfig.sizing.baseline.vcpu),
    );
    createSessionFn.addEnvironment(
      "MICROVM_PEAK_MEM_MB",
      String(launchConfig.sizing.peak.memoryMb),
    );
    createSessionFn.addEnvironment("MICROVM_PEAK_VCPU", String(launchConfig.sizing.peak.vcpu));

    // --- Least-privilege MicroVM launch/terminate IAM (task 12.2, Req 8.2/8.3/5.6/8.5) ---
    //
    // Attached ADDITIVELY onto the two owning functions' existing roles (set up
    // by ControlPlaneConstruct). These are the ONLY places any `microvm:*`
    // action is granted in the whole stack — the assumption-bearing surface is
    // confined to this construct (Req 8.5).
    //
    // resource scoping: every MicroVM action except PassNetworkConnector
    // (which defines no resource type) is limited to the SafeBrowse image.
    const stack = Stack.of(this);
    const imageArns = microVmImageResourceArns(
      resolvedImageRef,
      stack.account,
      stack.partition,
      SUPPORTED_REGIONS,
    );

    // create-session: launch and poll a MicroVM, and NOTHING else
    // MicroVM-related. Granted to create-session ONLY, no other function (Req 8.2).
    createSessionFn.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [MICROVM_RUN_ACTION, MICROVM_GET_ACTION],
        resources: imageArns,
      }),
    );
    // The JWE is minted on demand by resolve-embed-token and never stored,
    // so only that function may call CreateMicrovmAuthToken.
    if (resolveEmbedTokenFn !== undefined) {
      resolveEmbedTokenFn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: [MICROVM_CREATE_AUTH_TOKEN_ACTION],
          resources: imageArns,
        }),
      );
    }
    // PassNetworkConnector has no resource type in the Service Authorization
    // Reference, so it cannot be resource-scoped; it stays action-scoped.
    createSessionFn.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [MICROVM_PASS_NETWORK_CONNECTOR_ACTION],
        resources: ["*"],
      }),
    );

    // delete-session (teardown): terminate SafeBrowse MicroVMs only (Req 8.3).
    deleteSessionFn.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [MICROVM_TERMINATE_ACTION],
        resources: imageArns,
      }),
    );
  }

  /**
   * Read and parse `run-microvm.launch.json` at synth time. `$comment` keys in
   * the file are ignored by `JSON.parse`; only the fields in
   * {@link MicroVmLaunchConfig} are consumed.
   */
  private static readLaunchConfig(): MicroVmLaunchConfig {
    const raw = readFileSync(LAUNCH_CONFIG_PATH, "utf8");
    return JSON.parse(raw) as MicroVmLaunchConfig;
  }
}
