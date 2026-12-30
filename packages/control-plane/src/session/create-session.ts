// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Create-session use case / endpoint handler (Control_Plane / Session API,
 * `POST /sessions`).
 *
 * Orchestrates the "Connect (create + attach)" steps 1–3 from design.md behind
 * the API Gateway authorizer, composing the package's pure-logic building blocks
 * into the on-demand provisioning flow:
 *
 *   1. **Authenticate** the caller and resolve the owning `userId`
 *      ({@link resolveAuthenticatedUserId}); an unauthenticated request is denied
 *      with `UNAUTHENTICATED` (401) and nothing is allocated (Req 2.1 / 2.2).
 *   2. **Create the Session record** via the repository, which enforces the
 *      per-user cap → `CONCURRENT_SESSION_LIMIT` (409, Req 1.8) and the global
 *      capacity cap → `CAPACITY_LIMIT` (503, Req 9.3) with a unique `sessionId`
 *      (Req 1.1) and the TTL attribute (Req 7.2).
 *   3. **Allocate a MicroVM** from the pre-built image within the provisioning
 *      budget: `run-microvm` + `create-microvm-auth-token` must complete within
 *      `PROVISION_TIMEOUT_SEC` (10 s) or the Session is marked `FAILED` and the
 *      request fails with `PROVISION_TIMEOUT` (504, Req 1.6). The allocated
 *      MicroVM is bound to the Session (one-per-session / no-reuse, Req 1.2 / 9.1).
 *   4. **Wait for browser-ready** within `BROWSER_READY_TIMEOUT_SEC` (15 s); if
 *      the Browser_Runtime does not report ready in time, the MicroVM is
 *      terminated, the Session is marked `FAILED`, and the request fails with
 *      `BROWSER_LAUNCH_FAILED` (502, Req 1.7 / 1.3).
 *   5. **Transition ACTIVE** and **issue + persist** a session-bound
 *      `Session_Token` (its hash is stored on the record; the raw token is
 *      returned to the caller; the MicroVM endpoint and its X-aws-proxy-auth
 *      JWE stay server-side and are only used by the embed proxy).
 *
 * Every failure path returns the correct unique `errorCode` (Req 5.4 / 11.4);
 * see {@link CREATE_SESSION_ERROR_STATUS} for the HTTP status mapping. Each call
 * is fully self-contained and provisions independently, so a batch helper
 * ({@link createSessionsInParallel}) can run many concurrently and one failure
 * never delays or fails another (Req 9.4 / 9.5).
 *
 * The external AWS operations (`run-microvm`, `create-microvm-auth-token`, the
 * browser-ready probe, and `terminate-microvm`) are injected as async seams so
 * this module is exercisable with in-memory fakes and a controllable clock — no
 * real AWS. Time (provisioning budgets, token expiry, audit timestamps) is
 * driven by an injected {@link Clock}.
 */
import {
  BROWSER_READY_TIMEOUT_SEC,
  ERROR_CODES,
  IDLE_TIMEOUT_SEC,
  PROVISION_TIMEOUT_SEC,
  SESSION_TTL_SEC,
  SafeBrowseError,
  parseLaunchRegion,
} from "@safebrowse/shared";
import type { ErrorCode, SafeBrowseErrorPayload, SupportedRegion } from "@safebrowse/shared";
import type { Clock, TimerHandle } from "@safebrowse/shared/testing";

import type { AuditEmitter } from "../audit.js";
import type { Credential, CredentialVerifier } from "../auth-gate.js";
import { resolveAuthenticatedUserId } from "../auth-gate.js";
import { SessionTokenService } from "../session-token.js";
import type { MicroVmBinding } from "./allocator.js";
import type { SessionStatus } from "./record.js";
import type { SessionRepository } from "./repository.js";

// --- Injectable provisioning seams (no real AWS) ---------------------------

/** Context handed to {@link RunMicroVm} — the Session being provisioned. */
export interface RunMicroVmContext {
  /** The Session id the MicroVM will be dedicated to (Req 1.2). */
  readonly sessionId: string;
  /** The authenticated owning caller (audit / correlation). */
  readonly userId: string;
  /** AWS region to launch the MicroVM in. */
  readonly launchRegion: SupportedRegion;
}

/** The MicroVM produced by `run-microvm` from the pre-built image. */
export interface RunMicroVmResult {
  /** The allocated MicroVM id (Req 1.5). */
  readonly microVmId: string;
  /** The MicroVM's service-managed HTTPS endpoint. */
  readonly microVmEndpoint: string;
  /** Ephemeral-storage id (Req 6.6); defaults to `microVmId` when omitted. */
  readonly ephemeralStorageId?: string;
}

/**
 * Injectable `run-microvm` seam: launch one MicroVM from the pre-built,
 * pre-snapshotted image (Req 1.2 / 1.3). Rejecting (or exceeding the
 * provisioning budget) is treated as a provisioning failure (`PROVISION_TIMEOUT`).
 */
export type RunMicroVm = (context: RunMicroVmContext) => Promise<RunMicroVmResult>;

/** Context handed to {@link CreateMicroVmAuthToken}. */
export interface CreateMicroVmAuthTokenContext {
  readonly sessionId: string;
  readonly microVmId: string;
  readonly microVmEndpoint: string;
  /** AWS region of the bound MicroVM. */
  readonly launchRegion: SupportedRegion;
  /** Absolute Session expiry (epoch seconds); the JWE must not outlive it (Req 2.3). */
  readonly expiresAt: number;
}

/** The `create-microvm-auth-token` result (a reference to the JWE, never the raw secret). */
export interface CreateMicroVmAuthTokenResult {
  /** Reference/handle for the MicroVM auth-token JWE stored as `authTokenRef`. */
  readonly authTokenRef: string;
  /** MicroVM port the auth token permits. */
  readonly authPort: number;
}

/**
 * Injectable `create-microvm-auth-token` seam: mint the JWE (scoped to the
 * MicroVM id + port + expiry) the Session Gateway later attaches as
 * `X-aws-proxy-auth`. Runs inside the provisioning budget; a rejection is a
 * provisioning failure (`PROVISION_TIMEOUT`).
 */
export type CreateMicroVmAuthToken = (
  context: CreateMicroVmAuthTokenContext,
) => Promise<CreateMicroVmAuthTokenResult>;

/** Context handed to {@link WaitForBrowserReady}. */
export interface BrowserReadyContext {
  readonly sessionId: string;
  readonly microVmId: string;
  readonly microVmEndpoint: string;
  readonly launchRegion: SupportedRegion;
}

/**
 * Injectable browser-ready probe: resolves once the Browser_Runtime inside the
 * MicroVM is accepting inbound connections (Req 1.4). Rejecting or exceeding the
 * browser-ready budget triggers MicroVM termination + `BROWSER_LAUNCH_FAILED`
 * (Req 1.7).
 */
export type WaitForBrowserReady = (context: BrowserReadyContext) => Promise<void>;

/** Why a MicroVM is being torn down mid-provisioning. */
export type TerminateReason = "browser-launch-failed" | "provision-failed";

/** Context handed to {@link TerminateMicroVm}. */
export interface TerminateMicroVmContext {
  readonly sessionId: string;
  readonly microVmId: string;
  readonly ephemeralStorageId: string;
  readonly launchRegion: SupportedRegion;
  readonly reason: TerminateReason;
}

/**
 * Injectable `terminate-microvm` seam used to tear down a MicroVM whose browser
 * never became ready (Req 1.7). Best-effort: a failure here does not change the
 * `BROWSER_LAUNCH_FAILED` outcome (bounded destruction-retry / quarantine is the
 * teardown routine's job — task 6.3 / 10.4).
 */
export type TerminateMicroVm = (
  context: TerminateMicroVmContext,
) => void | Promise<void>;

// --- Service configuration + request/response shapes -----------------------

/** Dependencies for a {@link CreateSessionService}. */
export interface CreateSessionServiceConfig {
  /** Session record store (enforces id uniqueness, caps, one-per-session, no-reuse). */
  readonly repository: SessionRepository;
  /** Issues + validates the session-bound `Session_Token`. */
  readonly tokenService: SessionTokenService;
  /** Injected clock driving provisioning budgets, token expiry, and audit timestamps. */
  readonly clock: Clock;
  /** Credential → `userId` resolver run by the auth gate (Req 2.1 / 2.2). */
  readonly verifyCredential: CredentialVerifier;
  /** `run-microvm` seam. */
  readonly runMicroVm: RunMicroVm;
  /** `create-microvm-auth-token` seam. */
  readonly createMicroVmAuthToken: CreateMicroVmAuthToken;
  /** Browser-ready probe seam. */
  readonly waitForBrowserReady: WaitForBrowserReady;
  /** `terminate-microvm` seam (browser-launch-failed teardown). */
  readonly terminateMicroVm: TerminateMicroVm;
  /** Optional audit emitter (session-created / session-failure entries, Req 10.1 / 10.4). */
  readonly audit?: AuditEmitter;
  /** Provisioning (allocate MicroVM) budget in ms; defaults to `PROVISION_TIMEOUT_SEC`. */
  readonly provisionTimeoutMs?: number;
  /** Browser-ready budget in ms; defaults to `BROWSER_READY_TIMEOUT_SEC`. */
  readonly browserReadyTimeoutMs?: number;
  /** Session_Token lifetime in seconds; clamped to `SESSION_TTL_SEC` by the token service. */
  readonly tokenTtlSec?: number;
}

/** A create-session request as it reaches the Session_Manager. */
export interface CreateSessionRequest {
  /** The caller credential the API Gateway authorizer validated (or its absence). */
  readonly credential: Credential;
  /** Supported AWS region for MicroVM launch; omitted values default to us-east-1. */
  readonly region?: unknown;
}

/** The `201` success body (design.md → `POST /sessions`). */
export interface CreateSessionSuccess {
  /** The unique Session id (Req 1.1). */
  readonly sessionId: string;
  /** Current lifecycle status after provisioning succeeds. */
  readonly status: SessionStatus;
  /** Session creation timestamp, UTC ISO-8601. */
  readonly createdAt: string;
  /** The raw session-bound `Session_Token` (only its hash is persisted, Req 2.3). */
  readonly sessionToken: string;
  /** Absolute token expiry in epoch milliseconds (≤ Session_TTL, Req 2.3). */
  readonly expiresAt: number;
  /** Idle timeout in seconds (Req 7.1). */
  readonly idleTimeoutSec: number;
  /** Session TTL in seconds (Req 7.2). */
  readonly ttlSec: number;
}

/**
 * The handler outcome, shaped for an HTTP adapter: a `201` with the success
 * body, or a failure with the unique `errorCode` and its mapped status.
 */
export type CreateSessionResponse =
  | { readonly ok: true; readonly status: 201; readonly body: CreateSessionSuccess }
  | { readonly ok: false; readonly status: number; readonly body: SafeBrowseErrorPayload };

/**
 * HTTP status for each create-session failure code (design.md → `POST /sessions`).
 * Centralized so the endpoint mapping stays consistent with the design.
 */
export const CREATE_SESSION_ERROR_STATUS: Readonly<Partial<Record<ErrorCode, number>>> = {
  [ERROR_CODES.UNAUTHENTICATED]: 401,
  [ERROR_CODES.INVALID_REGION]: 400,
  [ERROR_CODES.CONCURRENT_SESSION_LIMIT]: 409,
  [ERROR_CODES.CAPACITY_LIMIT]: 503,
  [ERROR_CODES.PROVISION_TIMEOUT]: 504,
  [ERROR_CODES.BROWSER_LAUNCH_FAILED]: 502,
};

/** Fallback status for an unexpected error code. */
const DEFAULT_ERROR_STATUS = 500;

// --- Deadline helper --------------------------------------------------------

/** The outcome of racing an async operation against a clock-driven deadline. */
type DeadlineOutcome<T> =
  | { readonly kind: "value"; readonly value: T }
  | { readonly kind: "timeout" }
  | { readonly kind: "error"; readonly error: unknown };

/**
 * Race `operation()` against a `timeoutMs` deadline scheduled on the injected
 * clock. Resolves with the operation's value, a `timeout`, or the operation's
 * rejection — whichever settles first — and always cancels the pending timer.
 */
async function withDeadline<T>(
  clock: Clock,
  timeoutMs: number,
  operation: () => Promise<T>,
): Promise<DeadlineOutcome<T>> {
  let fireTimeout!: (outcome: DeadlineOutcome<T>) => void;
  const timeout = new Promise<DeadlineOutcome<T>>((resolve) => {
    fireTimeout = resolve;
  });
  const timer: TimerHandle = clock.setTimer(() => fireTimeout({ kind: "timeout" }), timeoutMs);
  const attempt = operation().then(
    (value): DeadlineOutcome<T> => ({ kind: "value", value }),
    (error): DeadlineOutcome<T> => ({ kind: "error", error }),
  );
  try {
    return await Promise.race([attempt, timeout]);
  } finally {
    timer.cancel();
  }
}

// --- Deferred slot release -----------------------------------------------------

const RELEASE_DEFERRED = Symbol("releaseDeferred");

/** Mark a provisioning error whose slot is not released by the caller (released later, or at TTL). */
function deferRelease<E extends Error>(error: E): E {
  (error as E & { [RELEASE_DEFERRED]?: true })[RELEASE_DEFERRED] = true;
  return error;
}

/** Keep the slot held (skip markFailed) when the launched VM could not be terminated. */
function keepSlotUnless<E extends Error>(terminated: boolean, error: E): E {
  return terminated ? error : deferRelease(error);
}

function isReleaseDeferred(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { [RELEASE_DEFERRED]?: true })[RELEASE_DEFERRED] === true
  );
}

// --- Service ----------------------------------------------------------------

/**
 * Handles `POST /sessions`: authenticate → create record → allocate + bind
 * MicroVM within budget → wait for browser-ready within budget → activate and
 * issue the session-bound token. Construct once with the injected dependencies
 * and call {@link handle} per request.
 */
export class CreateSessionService {
  private readonly repository: SessionRepository;
  private readonly tokenService: SessionTokenService;
  private readonly clock: Clock;
  private readonly verifyCredential: CredentialVerifier;
  private readonly runMicroVm: RunMicroVm;
  private readonly createMicroVmAuthToken: CreateMicroVmAuthToken;
  private readonly waitForBrowserReady: WaitForBrowserReady;
  private readonly terminateMicroVm: TerminateMicroVm;
  private readonly audit: AuditEmitter | undefined;
  private readonly provisionTimeoutMs: number;
  private readonly browserReadyTimeoutMs: number;
  private readonly tokenTtlSec: number | undefined;

  constructor(config: CreateSessionServiceConfig) {
    this.repository = config.repository;
    this.tokenService = config.tokenService;
    this.clock = config.clock;
    this.verifyCredential = config.verifyCredential;
    this.runMicroVm = config.runMicroVm;
    this.createMicroVmAuthToken = config.createMicroVmAuthToken;
    this.waitForBrowserReady = config.waitForBrowserReady;
    this.terminateMicroVm = config.terminateMicroVm;
    this.audit = config.audit;
    this.provisionTimeoutMs = config.provisionTimeoutMs ?? PROVISION_TIMEOUT_SEC * 1000;
    this.browserReadyTimeoutMs =
      config.browserReadyTimeoutMs ?? BROWSER_READY_TIMEOUT_SEC * 1000;
    this.tokenTtlSec = config.tokenTtlSec;
  }

  /**
   * Handle one create-session request. Never rejects: every failure path is
   * mapped to a {@link CreateSessionResponse} carrying the unique `errorCode`
   * (Req 5.4 / 11.4) and its HTTP status.
   */
  async handle(request: CreateSessionRequest): Promise<CreateSessionResponse> {
    try {
      const body = await this.provision(request);
      return { ok: true, status: 201, body };
    } catch (error) {
      const payload = toErrorPayload(error);
      return { ok: false, status: this.statusFor(payload.errorCode), body: payload };
    }
  }

  /**
   * The provisioning flow. Throws a {@link SafeBrowseError} (with the correct
   * unique code) on any failure; {@link handle} maps it to a response.
   */
  private async provision(request: CreateSessionRequest): Promise<CreateSessionSuccess> {
    // 1. Authenticate the caller and resolve the owning userId (Req 2.1 / 2.2).
    //    A denial throws UNAUTHENTICATED before anything is allocated.
    const userId = resolveAuthenticatedUserId(request.credential, this.verifyCredential);
    const launchRegion = parseLaunchRegion(request.region);
    if (launchRegion === null) {
      throw new SafeBrowseError(ERROR_CODES.INVALID_REGION, "Unsupported or missing region", {
        region: request.region,
      });
    }

    // 2. Create the Session record. The repository enforces the per-user cap
    //    (CONCURRENT_SESSION_LIMIT, Req 1.8) and global capacity (CAPACITY_LIMIT,
    //    Req 9.3), assigns a unique id (Req 1.1), and stamps the TTL (Req 7.2).
    const created = await this.repository.createSession({ userId, launchRegion });
    const { sessionId } = created;
    this.audit?.emitSessionCreated({ sessionId, userId });

    const issued = this.tokenService.issue(sessionId, {
      now: () => this.clock.now(),
      ...(this.tokenTtlSec !== undefined ? { ttlSec: this.tokenTtlSec } : {}),
    });
    await this.repository.setSessionTokenHash(sessionId, issued.tokenHash);

    // 3. Allocate + bind the MicroVM within the provisioning budget (Req 1.6).
    //    allocateMicroVm terminates any MicroVM it launched before throwing, so
    //    the slot is released (markFailed) only after the VM is gone.
    let binding: MicroVmBinding;
    try {
      binding = await this.allocateMicroVm(sessionId, userId, launchRegion, created.expiresAt);
    } catch (error) {
      if (!isReleaseDeferred(error)) {
        await this.markFailed(sessionId);
      }
      throw this.provisioningError(sessionId, userId, error);
    }

    // 4. Wait for the Browser_Runtime to report ready within its budget; on
    //    failure terminate the MicroVM and fail with BROWSER_LAUNCH_FAILED (Req 1.7).
    try {
      await this.awaitBrowserReady(sessionId, launchRegion, binding);
    } catch (error) {
      if (await this.terminate(sessionId, binding, launchRegion, "browser-launch-failed")) {
        await this.markFailed(sessionId);
      }
      throw this.browserLaunchError(sessionId, userId, error);
    }

    // 5. Transition ACTIVE (token hash already persisted for gateway attach).
    //    If the record left PROVISIONING meanwhile (for example a concurrent
    //    DELETE), terminate the MicroVM before the slot is released.
    try {
      await this.repository.activateSession(sessionId, {
        sessionTokenHash: issued.tokenHash,
      });
    } catch (error) {
      if (await this.terminate(sessionId, binding, launchRegion, "provision-failed")) {
        await this.markFailed(sessionId);
      }
      throw error;
    }

    return {
      sessionId,
      status: "ACTIVE",
      createdAt: created.createdAt,
      sessionToken: issued.token,
      expiresAt: issued.expiresAt,
      idleTimeoutSec: IDLE_TIMEOUT_SEC,
      ttlSec: SESSION_TTL_SEC,
    };
  }

  /**
   * Run `run-microvm` + `create-microvm-auth-token` within the provisioning
   * budget and bind the result to the Session. Throws on timeout/rejection so
   * the caller can mark the Session FAILED and surface `PROVISION_TIMEOUT`.
   */
  private async allocateMicroVm(
    sessionId: string,
    userId: string,
    launchRegion: SupportedRegion,
    expiresAt: number,
  ): Promise<MicroVmBinding> {
    // `launched` is set as soon as run-microvm returns, so every failure path
    // below can terminate the VM before the caller releases the slot.
    let launched: RunMicroVmResult | undefined;
    let timedOut = false;
    const operation = async () => {
      const vm = await this.runMicroVm({ sessionId, userId, launchRegion });
      launched = vm;
      if (timedOut) {
        throw new Error("run-microvm returned after the provisioning deadline");
      }
      const auth = await this.createMicroVmAuthToken({
        sessionId,
        microVmId: vm.microVmId,
        microVmEndpoint: vm.microVmEndpoint,
        launchRegion,
        expiresAt,
      });
      return { vm, auth };
    };
    let attempt: Promise<{ vm: RunMicroVmResult; auth: CreateMicroVmAuthTokenResult }> | undefined;
    const outcome = await withDeadline(this.clock, this.provisionTimeoutMs, () => {
      attempt = operation();
      return attempt;
    });

    if (outcome.kind === "timeout") {
      timedOut = true;
      if (launched === undefined && attempt !== undefined) {
        // run-microvm is still in flight. Keep the slot held: when the call
        // settles, terminate any late VM and only then release the slot. If
        // this never runs (the function ends first), the slot is released by
        // the expired-session reclaim at the session TTL.
        const releaseLater = () =>
          this.terminateLaunched(sessionId, launched, launchRegion).then((terminated) =>
            terminated ? this.markFailed(sessionId) : undefined,
          );
        void attempt.then(releaseLater, releaseLater);
        throw deferRelease(
          new SafeBrowseError(
            ERROR_CODES.PROVISION_TIMEOUT,
            `MicroVM was not allocated within ${this.provisionTimeoutMs} ms`,
            { sessionId },
          ),
        );
      }
      const terminated = await this.terminateLaunched(sessionId, launched, launchRegion);
      throw keepSlotUnless(
        terminated,
        new SafeBrowseError(
          ERROR_CODES.PROVISION_TIMEOUT,
          `MicroVM was not allocated within ${this.provisionTimeoutMs} ms`,
          { sessionId },
        ),
      );
    }
    if (outcome.kind === "error") {
      const terminated = await this.terminateLaunched(sessionId, launched, launchRegion);
      throw keepSlotUnless(
        terminated,
        new SafeBrowseError(ERROR_CODES.PROVISION_TIMEOUT, "MicroVM provisioning failed", {
          sessionId,
        }),
      );
    }

    const { vm, auth } = outcome.value;
    const microVmBinding: MicroVmBinding = {
      microVmId: vm.microVmId,
      microVmEndpoint: vm.microVmEndpoint,
      authTokenRef: auth.authTokenRef,
      authPort: auth.authPort,
      ...(vm.ephemeralStorageId !== undefined
        ? { ephemeralStorageId: vm.ephemeralStorageId }
        : {}),
    };
    try {
      await this.repository.bindMicroVm(sessionId, microVmBinding);
    } catch (error) {
      const terminated = await this.terminate(
        sessionId,
        microVmBinding,
        launchRegion,
        "provision-failed",
      );
      throw keepSlotUnless(terminated, error instanceof Error ? error : new Error(String(error)));
    }
    return microVmBinding;
  }

  /**
   * Terminate a MicroVM launched by a failed provisioning attempt, if any.
   * Returns false only when a launched VM could not be terminated.
   */
  private async terminateLaunched(
    sessionId: string,
    launched: RunMicroVmResult | undefined,
    launchRegion: SupportedRegion,
  ): Promise<boolean> {
    if (launched === undefined) return true;
    return this.terminate(sessionId, launched, launchRegion, "provision-failed");
  }

  /** Wait for browser-ready within the budget; throw on timeout/rejection (Req 1.7). */
  private async awaitBrowserReady(
    sessionId: string,
    launchRegion: SupportedRegion,
    binding: MicroVmBinding,
  ): Promise<void> {
    const outcome = await withDeadline(this.clock, this.browserReadyTimeoutMs, () =>
      this.waitForBrowserReady({
        sessionId,
        microVmId: binding.microVmId,
        microVmEndpoint: binding.microVmEndpoint,
        launchRegion,
      }),
    );
    if (outcome.kind === "value") {
      return;
    }
    const detail =
      outcome.kind === "timeout"
        ? `Browser did not become ready within ${this.browserReadyTimeoutMs} ms`
        : "Browser failed to launch";
    throw new SafeBrowseError(ERROR_CODES.BROWSER_LAUNCH_FAILED, detail, { sessionId });
  }

  /**
   * `terminate-microvm` for a MicroVM of a session that failed to provision.
   * Returns false (and logs) when termination failed: the caller must then
   * keep the slot held, because the VM may still be running. The session
   * stays in its current state and the expired-session reclaim releases the
   * slot at the session TTL.
   */
  private async terminate(
    sessionId: string,
    binding: Pick<MicroVmBinding, "microVmId" | "ephemeralStorageId">,
    launchRegion: SupportedRegion,
    reason: TerminateReason,
  ): Promise<boolean> {
    try {
      await this.terminateMicroVm({
        sessionId,
        microVmId: binding.microVmId,
        ephemeralStorageId: binding.ephemeralStorageId ?? binding.microVmId,
        launchRegion,
        reason,
      });
      return true;
    } catch (error) {
      // The failure outcome returned to the caller is unchanged; only the
      // slot release is skipped.
      console.error(
        "[create-session] terminate-microvm failed; slot kept until session TTL",
        {
          sessionId,
          microVmId: binding.microVmId,
          reason,
          error: error instanceof Error ? error.name : "unknown",
        },
      );
      return false;
    }
  }

  /** Best-effort transition to FAILED; a persistence hiccup must not mask the code. */
  private async markFailed(sessionId: string): Promise<void> {
    try {
      await this.repository.failSession(sessionId);
    } catch {
      // Swallow — the returned errorCode is the authoritative signal to the caller.
    }
  }

  /** Emit the session-failure audit entry and normalize to a PROVISION_TIMEOUT error. */
  private provisioningError(
    sessionId: string,
    userId: string,
    error: unknown,
  ): SafeBrowseError {
    const coded =
      error instanceof SafeBrowseError &&
      error.errorCode === ERROR_CODES.PROVISION_TIMEOUT
        ? error
        : new SafeBrowseError(
            ERROR_CODES.PROVISION_TIMEOUT,
            "MicroVM provisioning failed",
            { sessionId },
          );
    this.audit?.emitSessionFailure({ sessionId, userId, failureReason: coded.errorCode });
    return coded;
  }

  /** Emit the session-failure audit entry and normalize to a BROWSER_LAUNCH_FAILED error. */
  private browserLaunchError(
    sessionId: string,
    userId: string,
    error: unknown,
  ): SafeBrowseError {
    const coded =
      error instanceof SafeBrowseError &&
      error.errorCode === ERROR_CODES.BROWSER_LAUNCH_FAILED
        ? error
        : new SafeBrowseError(
            ERROR_CODES.BROWSER_LAUNCH_FAILED,
            "Browser failed to launch",
            { sessionId },
          );
    this.audit?.emitSessionFailure({ sessionId, userId, failureReason: coded.errorCode });
    return coded;
  }

  /** Map an error code to its create-session HTTP status. */
  private statusFor(errorCode: ErrorCode): number {
    return CREATE_SESSION_ERROR_STATUS[errorCode] ?? DEFAULT_ERROR_STATUS;
  }
}

/** Normalize any thrown value into a transport-friendly {@link SafeBrowseErrorPayload}. */
function toErrorPayload(error: unknown): SafeBrowseErrorPayload {
  if (error instanceof SafeBrowseError) {
    return error.toPayload();
  }
  // An unexpected internal error still gets a unique code (Req 5.4 / 11.4).
  return { errorCode: ERROR_CODES.PROVISION_TIMEOUT, message: "internal error" };
}

/**
 * Provision several create-session requests **in parallel**, independently, so
 * one provisioning failure never delays or fails another (Req 9.4 / 9.5). Each
 * request is handled by {@link CreateSessionService.handle}, which never
 * rejects, so the returned array has one settled {@link CreateSessionResponse}
 * per request in input order.
 */
export async function createSessionsInParallel(
  service: CreateSessionService,
  requests: readonly CreateSessionRequest[],
): Promise<CreateSessionResponse[]> {
  return Promise.all(requests.map((request) => service.handle(request)));
}
