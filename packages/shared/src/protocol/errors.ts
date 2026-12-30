// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Error-code registry and shared error-constructor helper.
 *
 * Every error surfaced by the SafeBrowse MVP — whether an HTTP response from the
 * Control_Plane / Session API, a Gateway close, or a Runtime→Client `error`
 * message — carries a value from this single registry. Centralizing the codes
 * here guarantees they are unique (Req 5.4 / 11.4) and lets every layer share
 * one constructor.
 *
 * NOTE: The deferred owner-binding + lockout codes `AUTH_LOCKED_OUT` and
 * `TOKEN_OWNER_MISMATCH` are intentionally NOT part of the MVP registry — they
 * are deferred with Requirement 14.
 */

/**
 * The complete registry of MVP error codes. Keyed by code so the object doubles
 * as both the enum-like value source and the uniqueness guarantee (object keys
 * cannot repeat).
 */
export const ERROR_CODES = {
  // Runtime input / viewport / navigation validation (Req 4.7, 5.5, 5.6, 5.8, 11.3).
  VIEWPORT_OUT_OF_RANGE: "VIEWPORT_OUT_OF_RANGE",
  INPUT_OUT_OF_BOUNDS: "INPUT_OUT_OF_BOUNDS",
  NAV_URL_INVALID: "NAV_URL_INVALID",
  UNAUTHORIZED: "UNAUTHORIZED",
  MALFORMED_INPUT: "MALFORMED_INPUT",
  BROWSER_CRASHED: "BROWSER_CRASHED",
  // Control_Plane / Session API (Req 2.1/2.2, 1.8, 9.3, 1.6, 1.7, 3.3, 2.4/2.5).
  UNAUTHENTICATED: "UNAUTHENTICATED",
  CONCURRENT_SESSION_LIMIT: "CONCURRENT_SESSION_LIMIT",
  CAPACITY_LIMIT: "CAPACITY_LIMIT",
  PROVISION_TIMEOUT: "PROVISION_TIMEOUT",
  BROWSER_LAUNCH_FAILED: "BROWSER_LAUNCH_FAILED",
  INVALID_REGION: "INVALID_REGION",
  SESSION_NOT_FOUND: "SESSION_NOT_FOUND",
  TOKEN_INVALID: "TOKEN_INVALID",
  // Session Gateway connection handling (Req 3.6, 11.2).
  CONNECTION_LIMIT: "CONNECTION_LIMIT",
  CONNECTION_TIMEOUT: "CONNECTION_TIMEOUT",
  // Audit emission (Req 10.6).
  AUDIT_FAILURE: "AUDIT_FAILURE",
} as const;

/** A unique SafeBrowse error code (Req 5.4 / 11.4). */
export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

/** All registered error codes as a readonly array (useful for tests / iteration). */
export const ERROR_CODE_VALUES: readonly ErrorCode[] = Object.values(ERROR_CODES);

/** Runtime type guard: is `value` a registered error code? */
export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && value in ERROR_CODES;
}

/**
 * The canonical shape produced by {@link createError}. It intentionally carries
 * only the unique `errorCode` plus optional, non-sensitive detail so it can be
 * embedded in HTTP bodies, close reasons, and WS `error` messages alike.
 */
export interface SafeBrowseErrorPayload {
  /** The unique error code identifying the condition (Req 5.4 / 11.4). */
  readonly errorCode: ErrorCode;
  /** Optional human-readable, non-sensitive description. */
  readonly message?: string;
  /** Optional structured, non-sensitive context (e.g. offending bounds). */
  readonly details?: Readonly<Record<string, unknown>>;
}

/**
 * An `Error` subclass that carries a registry {@link ErrorCode}. Throw this from
 * any layer to propagate a uniquely-coded failure; use {@link toPayload} to
 * serialize it for transport.
 */
export class SafeBrowseError extends Error {
  readonly errorCode: ErrorCode;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    errorCode: ErrorCode,
    message?: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message ?? errorCode);
    this.name = "SafeBrowseError";
    this.errorCode = errorCode;
    if (details !== undefined) {
      this.details = details;
    }
    // Restore prototype chain for instanceof across transpilation targets.
    Object.setPrototypeOf(this, SafeBrowseError.prototype);
  }

  /** Serialize to the transport-friendly {@link SafeBrowseErrorPayload}. */
  toPayload(): SafeBrowseErrorPayload {
    return createError(this.errorCode, this.message, this.details);
  }
}

/**
 * Shared error-constructor helper. Builds a {@link SafeBrowseErrorPayload} from a
 * registry code, omitting empty optional fields so equal inputs serialize
 * identically. This is the single place every layer builds error outputs.
 */
export function createError(
  errorCode: ErrorCode,
  message?: string,
  details?: Readonly<Record<string, unknown>>,
): SafeBrowseErrorPayload {
  return {
    errorCode,
    ...(message !== undefined ? { message } : {}),
    ...(details !== undefined ? { details } : {}),
  };
}
