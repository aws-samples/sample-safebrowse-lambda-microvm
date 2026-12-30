// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Create-session authentication gate (pure logic).
 *
 * The MVP authenticates the caller at the edge — an API Gateway authorizer
 * validates the caller's identity/bearer credential and resolves the owning
 * `userId` *before* the request reaches the Session_Manager (design.md, Security
 * note). This module models that boundary as a **pure gate**: given a credential
 * (or its absence) and an injectable credential verifier, it either resolves the
 * authenticated caller `userId` or denies the request with an `UNAUTHENTICATED`
 * error.
 *
 * The gate is deliberately side-effect free. It allocates nothing, touches no
 * Session store, and mutates no existing state — so a denial provably "creates
 * nothing" and leaves existing state unchanged (Req 2.2). The real credential
 * check is abstracted behind {@link CredentialVerifier} so the gate is testable
 * without any AWS dependency.
 *
 * Validates:
 * - Requirement 2.1 — authenticate the caller before creating a Session.
 * - Requirement 2.2 — deny unauthenticated create-session requests with an
 *   authentication error, allocating nothing and leaving existing state
 *   unchanged.
 */

import type { SafeBrowseErrorPayload } from "@safebrowse/shared";
import { ERROR_CODES, SafeBrowseError, createError } from "@safebrowse/shared";

/**
 * An opaque caller credential presented on a create-session request — typically
 * an identity/bearer token string. `null` or `undefined` represents the absence
 * of any credential (an unauthenticated request).
 */
export type Credential = string | null | undefined;

/**
 * Injectable credential verifier. Implementations validate the presented
 * credential and return the authenticated caller's `userId` when it is valid, or
 * `null` when it is missing/invalid. Keeping this abstract lets the gate run
 * against an in-memory verifier in tests and a real authorizer in production
 * without any change to the gate logic.
 *
 * A verifier MUST NOT be relied upon to allocate resources or mutate state; the
 * gate treats it purely as a credential → `userId` resolver, and any thrown
 * error is treated as a denial.
 */
export type CredentialVerifier = (credential: Credential) => string | null;

/**
 * The outcome of the authentication gate. On success it carries the resolved
 * authenticated caller `userId`; on failure it carries a uniquely-coded
 * `UNAUTHENTICATED` error payload and nothing was allocated or mutated.
 */
export type AuthGateResult =
  | { readonly authenticated: true; readonly userId: string }
  | { readonly authenticated: false; readonly error: SafeBrowseErrorPayload };

/** Human-readable, non-sensitive denial message for unauthenticated callers. */
const UNAUTHENTICATED_MESSAGE =
  "Create-session requires an authenticated caller.";

/** Build the canonical `UNAUTHENTICATED` denial result (allocates nothing). */
function deny(): AuthGateResult {
  return {
    authenticated: false,
    error: createError(ERROR_CODES.UNAUTHENTICATED, UNAUTHENTICATED_MESSAGE),
  };
}

/** A credential is "present" only if it is a non-blank string. */
function isPresent(credential: Credential): credential is string {
  return typeof credential === "string" && credential.trim().length > 0;
}

/**
 * Authenticate a create-session request. Resolves the authenticated caller
 * `userId` from a validated credential, or denies the request with an
 * `UNAUTHENTICATED` error.
 *
 * This function is pure: it allocates no MicroVM, writes no Session record, and
 * leaves any existing state untouched regardless of outcome (Req 2.2). A missing
 * or blank credential, a verifier that returns a missing/blank `userId`, and a
 * verifier that throws are all treated identically as denials.
 *
 * @param credential The caller-presented credential (or absence thereof).
 * @param verifyCredential Injectable credential → `userId` resolver.
 * @returns An {@link AuthGateResult} discriminated on `authenticated`.
 */
export function authenticateCreateSession(
  credential: Credential,
  verifyCredential: CredentialVerifier,
): AuthGateResult {
  // No credential at all → unauthenticated (Req 2.2). Short-circuit before ever
  // invoking the verifier so absence can never be mistaken for a valid caller.
  if (!isPresent(credential)) {
    return deny();
  }

  let resolved: string | null;
  try {
    resolved = verifyCredential(credential);
  } catch {
    // A verifier failure is a failure to authenticate — deny, allocate nothing.
    return deny();
  }

  // The verifier must resolve a concrete, non-blank identity to authenticate.
  if (typeof resolved !== "string" || resolved.trim().length === 0) {
    return deny();
  }

  return { authenticated: true, userId: resolved };
}

/**
 * Imperative convenience wrapper for endpoint wiring (task 10.2): resolve the
 * authenticated caller `userId` or throw a {@link SafeBrowseError} carrying the
 * `UNAUTHENTICATED` code. Because it delegates to {@link authenticateCreateSession},
 * a thrown denial still means nothing was allocated or mutated (Req 2.2).
 *
 * @throws {SafeBrowseError} with code `UNAUTHENTICATED` when the caller is not
 *   authenticated.
 */
export function resolveAuthenticatedUserId(
  credential: Credential,
  verifyCredential: CredentialVerifier,
): string {
  const result = authenticateCreateSession(credential, verifyCredential);
  if (!result.authenticated) {
    throw new SafeBrowseError(
      result.error.errorCode,
      result.error.message,
      result.error.details,
    );
  }
  return result.userId;
}
