// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * In-memory token storage for the SPA.
 *
 * Tokens are stored ONLY in JavaScript memory — never localStorage or sessionStorage.
 * This prevents XSS attacks from exfiltrating long-lived credentials.
 *
 * _Requirements: 4.3_
 */

export interface TokenSet {
  readonly idToken: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  /** Epoch milliseconds when the access/id tokens expire */
  readonly expiresAt: number;
}

export interface DecodedUser {
  readonly sub: string;
  readonly email: string;
}

/** Milliseconds before token expiry to trigger a proactive refresh. */
const REFRESH_BUFFER_MS = 5 * 60 * 1000; // 5 minutes

let currentTokens: TokenSet | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Store a new set of tokens in memory and schedule proactive refresh.
 */
export function storeTokens(
  tokens: TokenSet,
  onRefreshNeeded?: () => void,
): void {
  currentTokens = tokens;

  // Clear any existing refresh timer
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }

  // Schedule proactive token refresh before expiry
  if (onRefreshNeeded) {
    const msUntilExpiry = tokens.expiresAt - Date.now();
    const refreshDelay = Math.max(msUntilExpiry - REFRESH_BUFFER_MS, 0);

    refreshTimer = setTimeout(() => {
      onRefreshNeeded();
    }, refreshDelay);
  }
}

/**
 * Retrieve the current ID token (used as the Bearer token for API calls).
 * Returns null if no tokens are stored or they have expired.
 */
export function getIdToken(): string | null {
  if (!currentTokens) return null;
  if (Date.now() >= currentTokens.expiresAt) return null;
  return currentTokens.idToken;
}

/**
 * Retrieve the current access token.
 */
export function getAccessToken(): string | null {
  if (!currentTokens) return null;
  if (Date.now() >= currentTokens.expiresAt) return null;
  return currentTokens.accessToken;
}

/**
 * Retrieve the current refresh token.
 */
export function getRefreshToken(): string | null {
  return currentTokens?.refreshToken ?? null;
}

/**
 * Check whether the stored tokens are still valid (not expired).
 */
export function hasValidTokens(): boolean {
  return currentTokens !== null && Date.now() < currentTokens.expiresAt;
}

/**
 * Clear all stored tokens and cancel any pending refresh timer.
 * Used during logout.
 */
export function clearTokens(): void {
  currentTokens = null;
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
}

/**
 * Decode basic user claims from the ID token JWT payload.
 * Does NOT validate the signature — that's the API Gateway's job.
 */
export function decodeUser(idToken: string): DecodedUser | null {
  try {
    const parts = idToken.split(".");
    if (parts.length !== 3) return null;
    const payload = JSON.parse(atob(parts[1]!.replace(/-/g, "+").replace(/_/g, "/")));
    return {
      sub: payload.sub ?? "",
      email: payload.email ?? "",
    };
  } catch {
    return null;
  }
}
