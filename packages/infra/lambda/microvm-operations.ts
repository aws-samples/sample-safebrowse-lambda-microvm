// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * MicroVM provisioning implementation using AWS Lambda MicroVMs API.
 *
 * Implements the four lifecycle seams that `CreateSessionService` requires:
 * `runMicroVm`, `createMicroVmAuthToken`, `waitForBrowserReady`, and
 * `terminateMicroVm`.
 *
 * Uses the @aws-sdk/client-lambda-microvms SDK to interact with the
 * Lambda MicroVMs service.
 */
import {
  LambdaMicrovmsClient,
  RunMicrovmCommand,
  CreateMicrovmAuthTokenCommand,
  GetMicrovmCommand,
  TerminateMicrovmCommand,
} from "@aws-sdk/client-lambda-microvms";
import type {
  BrowserReadyContext,
  CreateMicroVmAuthToken,
  CreateMicroVmAuthTokenContext,
  CreateMicroVmAuthTokenResult,
  RunMicroVm,
  RunMicroVmContext,
  RunMicroVmResult,
  TerminateMicroVm,
  TerminateMicroVmContext,
  WaitForBrowserReady,
} from "@safebrowse/control-plane";
import { SESSION_TTL_SEC } from "@safebrowse/shared";
import type { SupportedRegion } from "@safebrowse/shared";

import type { MicroVmLaunchConfig } from "./env.js";
import { networkConnectorArn, resolveImageRef } from "./env.js";

/** The four MicroVM lifecycle seams `CreateSessionService` requires. */
export interface MicroVmOperations {
  readonly runMicroVm: RunMicroVm;
  readonly createMicroVmAuthToken: CreateMicroVmAuthToken;
  readonly waitForBrowserReady: WaitForBrowserReady;
  readonly terminateMicroVm: TerminateMicroVm;
}

/** Auth tokens are scoped to Chromium HTTP on port 3000 only. */
export const MICROVM_BROWSER_PORT = 3000;
export const MICROVM_AUTH_ALLOWED_PORTS = [{ port: MICROVM_BROWSER_PORT }] as const;

/**
 * Value stored in `authTokenRef`. It is a marker, not a credential: the
 * MicroVM JWE is never written to DynamoDB.
 */
export const ON_DEMAND_AUTH_TOKEN_REF = "on-demand:v1";

/** Lifetime of each on-demand JWE (API maximum is 60). */
export const AUTH_TOKEN_TTL_MINUTES = 15;
/** Re-mint when less than this much lifetime remains. */
export const AUTH_TOKEN_REFRESH_SKEW_MS = 3 * 60 * 1000;

const microvmsClients = new Map<SupportedRegion, LambdaMicrovmsClient>();

function getMicrovmsClient(region: SupportedRegion): LambdaMicrovmsClient {
  let client = microvmsClients.get(region);
  if (client === undefined) {
    client = new LambdaMicrovmsClient({ region });
    microvmsClients.set(region, client);
  }
  return client;
}

/**
 * Build the MicroVM seams bound to the pinned {@link MicroVmLaunchConfig}.
 * Each seam calls the real Lambda MicroVMs API in the session's launch region.
 */
export function createMicroVmOperations(config: MicroVmLaunchConfig): MicroVmOperations {
  const runMicroVm: RunMicroVm = async (
    context: RunMicroVmContext,
  ): Promise<RunMicroVmResult> => {
    const { launchRegion } = context;
    const client = getMicrovmsClient(launchRegion);
    const imageRef = resolveImageRef(launchRegion, config.imageRefByRegion);
    console.log(
      "[run-microvm] Starting MicroVM for session:",
      context.sessionId,
      "region:",
      launchRegion,
      "image:",
      imageRef,
    );
    try {
      const response = await client.send(
        new RunMicrovmCommand({
          imageIdentifier: imageRef,
          ingressNetworkConnectors: [
            networkConnectorArn(launchRegion, "ALL_INGRESS"),
          ],
          egressNetworkConnectors: [
            networkConnectorArn(launchRegion, "INTERNET_EGRESS"),
          ],
          // Idle handling is a cost control, not a security timeout: with no
          // inbound request through the MicroVM endpoint for 900 s the
          // MicroVM is suspended (and resumes on the next request); after
          // 300 s suspended the service terminates it.
          idlePolicy: {
            autoResumeEnabled: true,
            maxIdleDurationSeconds: 900,
            suspendedDurationSeconds: 300,
          },
          // The MicroVM must not outlive the Session TTL; the service
          // terminates it at this bound even if no one calls TerminateMicrovm.
          maximumDurationInSeconds: SESSION_TTL_SEC,
        }),
      );

      // Never log the full response; record only non-secret identifiers.
      console.log("[run-microvm] Started:", JSON.stringify(summarizeRunMicrovmResponse(response)));

      if (!response.microvmId || !response.endpoint) {
        throw new Error("run-microvm returned no microvmId or endpoint");
      }

      return {
        microVmId: response.microvmId,
        microVmEndpoint: response.endpoint,
      };
    } catch (error) {
      console.error("[run-microvm] ERROR:", error);
      throw error;
    }
  };

  const createMicroVmAuthToken: CreateMicroVmAuthToken = async (
    context: CreateMicroVmAuthTokenContext,
  ): Promise<CreateMicroVmAuthTokenResult> => {
    const client = getMicrovmsClient(context.launchRegion);
    // Wait for the MicroVM to reach RUNNING state before creating auth token
    const maxAttempts = 40;
    const pollIntervalMs = 500;

    console.log(
      `[create-auth-token] Waiting for MicroVM ${context.microVmId} to reach RUNNING in ${context.launchRegion}...`,
    );

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const stateResp = await client.send(
          new GetMicrovmCommand({
            microvmIdentifier: context.microVmId,
          }),
        );

        console.log(`[create-auth-token] Attempt ${attempt}: state=${stateResp.state}`);

        if (stateResp.state === "RUNNING") {
          break; // MicroVM is ready for auth token creation
        }

        if (stateResp.state === "TERMINATED" || stateResp.state === "TERMINATING") {
          throw new Error(`MicroVM ${context.microVmId} terminated before becoming ready`);
        }
      } catch (error: unknown) {
        if (
          error instanceof Error &&
          error.message.includes("terminated")
        ) {
          throw error;
        }
        console.error(
          "[create-auth-token] GetMicrovm error on attempt %d:",
          attempt,
          error,
        );
        throw error;
      }

      if (attempt === maxAttempts - 1) {
        throw new Error(
          `MicroVM ${context.microVmId} did not reach RUNNING state for auth token creation`,
        );
      }

      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }

    // No JWE is minted or persisted at create time. The session record
    // stores only a non-secret marker; resolve-embed-token mints a short-lived
    // X-aws-proxy-auth token on demand (see createAuthTokenMinter).
    console.log(`[create-auth-token] ${context.microVmId} RUNNING; auth token will be minted on demand`);
    return {
      authTokenRef: ON_DEMAND_AUTH_TOKEN_REF,
      authPort: MICROVM_BROWSER_PORT,
    };
  };

  const waitForBrowserReady: WaitForBrowserReady = async (
    context: BrowserReadyContext,
  ): Promise<void> => {
    const client = getMicrovmsClient(context.launchRegion);
    // The MicroVM is already RUNNING (verified in createMicroVmAuthToken).
    // Simply confirm it's still running.
    const response = await client.send(
      new GetMicrovmCommand({
        microvmIdentifier: context.microVmId,
      }),
    );

    if (response.state !== "RUNNING") {
      throw new Error(`MicroVM ${context.microVmId} is not running (state: ${response.state})`);
    }
  };

  const terminateMicroVm: TerminateMicroVm = async (
    context: TerminateMicroVmContext,
  ): Promise<void> => {
    const client = getMicrovmsClient(context.launchRegion);
    try {
      await client.send(
        new TerminateMicrovmCommand({
          microvmIdentifier: context.microVmId,
        }),
      );
    } catch (error) {
      // Log and rethrow so the caller keeps the slot held while the VM may
      // still be running.
      console.error("[terminate-microvm] Failed to terminate %s:", context.microVmId, error);
      throw error;
    }
  };

  return { runMicroVm, createMicroVmAuthToken, waitForBrowserReady, terminateMicroVm };
}

/**
 * Log-safe summary of a RunMicrovm response. Only identifiers that carry
 * no credential material are kept.
 */
export function summarizeRunMicrovmResponse(response: {
  readonly microvmId?: string | undefined;
  readonly state?: string | undefined;
}): Record<string, string | undefined> {
  return { microvmId: response.microvmId, state: response.state };
}

/**
 * Log-safe summary of a CreateMicrovmAuthToken response: the MicroVM id,
 * which header names were returned, and whether a token was present. The
 * header values (the JWE) are never included.
 */
export function summarizeAuthTokenResponse(
  microvmId: string,
  response: { readonly authToken?: Record<string, string> | undefined },
): Record<string, unknown> {
  const authToken = response.authToken ?? {};
  return {
    microvmId,
    headerNames: Object.keys(authToken),
    hasProxyAuth: typeof authToken["X-aws-proxy-auth"] === "string",
  };
}

export interface AuthTokenMinterOptions {
  readonly ttlMinutes?: number;
  readonly refreshSkewMs?: number;
  readonly now?: () => number;
  /** Test seam; defaults to a per-region LambdaMicrovmsClient. */
  readonly clientFor?: (region: SupportedRegion) => Pick<LambdaMicrovmsClient, "send">;
}

export type MintAuthToken = (region: SupportedRegion, microVmId: string) => Promise<string>;

/**
 * Mint the MicroVM `X-aws-proxy-auth` JWE on demand and cache it in this
 * Lambda's memory only (never logged, never persisted). Each cached token is
 * reused until `refreshSkewMs` before expiry, so a warm resolver calls
 * CreateMicrovmAuthToken at most about once per MicroVM every
 * (ttlMinutes - skew) minutes.
 */
export function createAuthTokenMinter(options: AuthTokenMinterOptions = {}): MintAuthToken {
  const ttlMinutes = Math.min(Math.max(Math.floor(options.ttlMinutes ?? AUTH_TOKEN_TTL_MINUTES), 1), 60);
  const skewMs = options.refreshSkewMs ?? AUTH_TOKEN_REFRESH_SKEW_MS;
  const now = options.now ?? Date.now;
  const clientFor = options.clientFor ?? getMicrovmsClient;
  const cache = new Map<string, { token: string; expiresAtMs: number }>();
  const inflight = new Map<string, Promise<string>>();

  return async (region, microVmId) => {
    const key = `${region}|${microVmId}`;
    const cached = cache.get(key);
    if (cached !== undefined && cached.expiresAtMs - skewMs > now()) {
      return cached.token;
    }
    const pending = inflight.get(key);
    if (pending !== undefined) return pending;

    const request = (async () => {
      const issuedAt = now();
      const response = await clientFor(region).send(
        new CreateMicrovmAuthTokenCommand({
          microvmIdentifier: microVmId,
          expirationInMinutes: ttlMinutes,
          allowedPorts: [...MICROVM_AUTH_ALLOWED_PORTS],
        }),
      );
      const token = response.authToken?.["X-aws-proxy-auth"];
      if (typeof token !== "string" || token.length === 0) {
        throw new Error("CreateMicrovmAuthToken returned no X-aws-proxy-auth value");
      }
      // Log only non-secret fields.
      console.log("[mint-auth-token] Issued:", JSON.stringify(summarizeAuthTokenResponse(microVmId, response)));
      cache.set(key, { token, expiresAtMs: issuedAt + ttlMinutes * 60_000 });
      return token;
    })();
    inflight.set(key, request);
    try {
      return await request;
    } finally {
      inflight.delete(key);
    }
  };
}
