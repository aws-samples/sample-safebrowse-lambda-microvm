// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Server-side enforcement of the Session TTL. `expiresAt` is epoch
 * seconds (`createdAt + SESSION_TTL_SEC`). A session at or past its expiry is
 * treated as not active, regardless of its stored status.
 */
export function isSessionExpired(
  session: { readonly expiresAt: number },
  nowMs: number,
): boolean {
  return !Number.isFinite(session.expiresAt) || nowMs >= session.expiresAt * 1000;
}
