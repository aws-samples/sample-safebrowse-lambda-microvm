// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Session_Token issuance and validation (pure logic).
 *
 * Implements the MVP access-control token described in design.md ("Security
 * note" and the Session record `sessionTokenHash` field): a short-lived,
 * cryptographically signed credential bound to a single `sessionId` — NOT to a
 * user (owner-binding is deferred to Requirement 14). The token:
 *
 *   - is signed with HMAC-SHA256 over an encoded payload (`sid` + `exp`), so its
 *     authenticity can be verified without a shared datastore (Req 2.3);
 *   - expires no later than `Session_TTL` (3600 s); a per-issue TTL override is
 *     clamped down to `SESSION_TTL_SEC` (Req 2.3);
 *   - is never stored raw — only its SHA-256 hash is persisted on the Session
 *     record (`sessionTokenHash`), so a leaked record cannot yield a usable
 *     token (design: Data Models);
 *   - is returned once to the authenticated caller so API operations can remain
 *     session-bound without persisting the raw credential.
 *
 * Validation checks signature, expiry, and session binding and rejects expired,
 * malformed, or cross-session tokens with a `TOKEN_INVALID` authorization error
 * (Req 2.4 / 2.5 / 3.2). Validation is pure: it never mutates any state, so a
 * rejected token leaves the Session unchanged.
 *
 * Time is injected via a `now()` function so expiry is deterministic under a
 * controllable clock in property tests (`@safebrowse/shared/testing`).
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  SESSION_TTL_SEC,
  ERROR_CODES,
  createError,
} from "@safebrowse/shared";
import type { SafeBrowseErrorPayload } from "@safebrowse/shared";

/** A source of the current time in epoch milliseconds (injectable for tests). */
export type NowFn = () => number;

/**
 * Token type and audience of a Session_Token. Both are signed claims and are
 * checked exactly on validation, so an embed token (or any other token signed
 * with the same scheme) is never accepted as a session token.
 */
export const SESSION_TOKEN_TYP = "safebrowse-session";
export const SESSION_TOKEN_AUD = "safebrowse:microvm-session";

/** The signed, non-secret claims carried inside a Session_Token. */
export interface SessionTokenClaims {
  /** Token type; always {@link SESSION_TOKEN_TYP}. */
  readonly typ: typeof SESSION_TOKEN_TYP;
  /** Intended audience; always {@link SESSION_TOKEN_AUD}. */
  readonly aud: typeof SESSION_TOKEN_AUD;
  /** The single Session this token authorizes (Req 2.3 — bound to session, not user). */
  readonly sessionId: string;
  /** Absolute expiry in epoch milliseconds (Req 2.3 — no later than Session_TTL). */
  readonly expiresAt: number;
  /** Issued-at time in epoch milliseconds. */
  readonly issuedAt: number;
  /** Unique token id; makes every issued token (and its hash) distinct. */
  readonly tokenId: string;
}

/** The result of issuing a Session_Token for a Session. */
export interface IssuedSessionToken {
  /** The raw signed token. NEVER persisted — only {@link tokenHash} is stored. */
  readonly token: string;
  /** SHA-256 hex hash of {@link token}; persisted on the record (`sessionTokenHash`). */
  readonly tokenHash: string;
  /** Absolute expiry in epoch milliseconds (Req 2.3). */
  readonly expiresAt: number;
  /** The decoded claims, for convenience / auditing. */
  readonly claims: SessionTokenClaims;
}

/** Configuration for a {@link SessionTokenService}. */
export interface SessionTokenConfig {
  /**
   * The HMAC signing key. Treat as a secret; never emit it in errors/logs. In
   * production this is sourced from configuration/KMS, not hard-coded.
   */
  readonly secret: string | Buffer;
  /**
   * Default token lifetime in seconds. Clamped to `SESSION_TTL_SEC` so a token
   * never outlives the Session (Req 2.3). Defaults to `SESSION_TTL_SEC`.
   */
  readonly ttlSec?: number;
}

/** Options for issuing a token. */
export interface IssueOptions {
  /** Injected clock; returns the current time in epoch milliseconds. */
  readonly now: NowFn;
  /** Per-issue lifetime override in seconds; still clamped to `SESSION_TTL_SEC`. */
  readonly ttlSec?: number;
}

/** Options for validating a token. */
export interface ValidateOptions {
  /** Injected clock; returns the current time in epoch milliseconds. */
  readonly now: NowFn;
  /**
   * Optional record-stored `sessionTokenHash`. When provided, the presented
   * token's hash must match it — an extra binding check against the persisted
   * record (design: Data Models `sessionTokenHash`).
   */
  readonly expectedTokenHash?: string;
}

/** Result of validating a Session_Token. */
export type SessionTokenValidation =
  | { readonly ok: true; readonly claims: SessionTokenClaims }
  | { readonly ok: false; readonly error: SafeBrowseErrorPayload };

const HMAC_ALGORITHM = "sha256";

/** Base64url-encode bytes without padding (URL/query safe). */
function toBase64Url(bytes: Buffer): string {
  return bytes.toString("base64url");
}

/** SHA-256 hex hash of a raw token (the value persisted as `sessionTokenHash`). */
export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Clamp a requested TTL (seconds) to (0, SESSION_TTL_SEC] so tokens never outlive the Session. */
function clampTtlSec(ttlSec: number): number {
  if (!Number.isFinite(ttlSec) || ttlSec <= 0) {
    return SESSION_TTL_SEC;
  }
  return Math.min(Math.floor(ttlSec), SESSION_TTL_SEC);
}

/**
 * A cohesive service for issuing and validating session-bound tokens and for
 * validating session-bound tokens. Construct once per signing key.
 */
export class SessionTokenService {
  private readonly secret: string | Buffer;
  private readonly defaultTtlSec: number;

  constructor(config: SessionTokenConfig) {
    if (
      config.secret === undefined ||
      config.secret === null ||
      config.secret.length === 0
    ) {
      throw new Error("SessionTokenService requires a non-empty signing secret");
    }
    this.secret = config.secret;
    this.defaultTtlSec = clampTtlSec(config.ttlSec ?? SESSION_TTL_SEC);
  }

  /** Compute the HMAC signature (base64url) over an encoded payload segment. */
  private sign(encodedPayload: string): string {
    return toBase64Url(
      createHmac(HMAC_ALGORITHM, this.secret).update(encodedPayload, "utf8").digest(),
    );
  }

  /**
   * Issue a Session_Token bound to `sessionId`, expiring no later than
   * `Session_TTL`. Returns the raw token (to hand to the client), its hash (to
   * persist on the record).
   */
  issue(sessionId: string, options: IssueOptions): IssuedSessionToken {
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new Error("issue requires a non-empty sessionId");
    }
    const issuedAt = options.now();
    const ttlSec = clampTtlSec(options.ttlSec ?? this.defaultTtlSec);
    const expiresAt = issuedAt + ttlSec * 1000;
    const claims: SessionTokenClaims = {
      typ: SESSION_TOKEN_TYP,
      aud: SESSION_TOKEN_AUD,
      sessionId,
      expiresAt,
      issuedAt,
      tokenId: randomUUID(),
    };
    const encodedPayload = toBase64Url(Buffer.from(JSON.stringify(claims), "utf8"));
    const signature = this.sign(encodedPayload);
    const token = `${encodedPayload}.${signature}`;
    return {
      token,
      tokenHash: hashSessionToken(token),
      expiresAt,
      claims,
    };
  }

  /**
   * Validate a presented `token` against the `expectedSessionId`. Checks, in
   * order: structural form, HMAC signature, (optional) stored-hash binding,
   * session binding, and expiry. Any failure yields a `TOKEN_INVALID`
   * authorization error (Req 2.4 / 2.5 / 3.2). This method is pure — it never
   * mutates state, so a rejected token leaves the Session unchanged.
   */
  validate(
    token: unknown,
    expectedSessionId: string,
    options: ValidateOptions,
  ): SessionTokenValidation {
    if (typeof token !== "string" || token.length === 0) {
      return invalid("token is missing or malformed");
    }

    // Structural: exactly two non-empty base64url segments separated by a dot.
    const parts = token.split(".");
    if (parts.length !== 2) {
      return invalid("token is malformed");
    }
    const [encodedPayload, presentedSignature] = parts;
    if (
      encodedPayload === undefined ||
      presentedSignature === undefined ||
      encodedPayload.length === 0 ||
      presentedSignature.length === 0
    ) {
      return invalid("token is malformed");
    }

    // Signature: constant-time comparison over the recomputed HMAC.
    const expectedSignature = this.sign(encodedPayload);
    if (!constantTimeEquals(presentedSignature, expectedSignature)) {
      return invalid("token signature does not verify");
    }

    // Optional stored-hash binding against the persisted record.
    if (
      options.expectedTokenHash !== undefined &&
      !constantTimeEquals(hashSessionToken(token), options.expectedTokenHash)
    ) {
      return invalid("token does not match the stored session record");
    }

    // Decode claims only after the signature verified.
    const claims = decodeClaims(encodedPayload);
    if (claims === undefined) {
      return invalid("token payload is malformed");
    }

    // Session binding: reject cross-session tokens.
    if (claims.sessionId !== expectedSessionId) {
      return invalid("token is bound to a different session");
    }

    // Expiry: reject at or after the expiry instant.
    if (options.now() >= claims.expiresAt) {
      return invalid("token has expired");
    }

    return { ok: true, claims };
  }
}

/** Build a `TOKEN_INVALID` validation failure (Req 2.5 / 3.2). */
function invalid(reason: string): { ok: false; error: SafeBrowseErrorPayload } {
  return { ok: false, error: createError(ERROR_CODES.TOKEN_INVALID, reason) };
}

/** Constant-time string comparison that is safe for unequal lengths. */
function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

/** Decode and structurally validate the claims from an encoded payload segment. */
function decodeClaims(encodedPayload: string): SessionTokenClaims | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  const { typ, aud, sessionId, expiresAt, issuedAt, tokenId } = record;
  // Wrong or missing type/audience: not a session token, so an embed token cannot be replayed as one.
  if (typ !== SESSION_TOKEN_TYP || aud !== SESSION_TOKEN_AUD) {
    return undefined;
  }
  if (
    typeof sessionId !== "string" ||
    sessionId.length === 0 ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt) ||
    typeof issuedAt !== "number" ||
    !Number.isFinite(issuedAt) ||
    typeof tokenId !== "string" ||
    tokenId.length === 0
  ) {
    return undefined;
  }
  return { typ, aud, sessionId, expiresAt, issuedAt, tokenId };
}
