// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Short-lived embed tokens for in-app MicroVM viewing.
 *
 * These tokens authorize the serverless embed proxy to resolve one active
 * Session into its MicroVM endpoint and auth headers. The browser only sees the
 * signed token in the iframe URL; it never receives the MicroVM auth headers.
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { ERROR_CODES, createError } from "@safebrowse/shared";
import type { SafeBrowseErrorPayload } from "@safebrowse/shared";

/** Default embed URL lifetime. Short enough to limit URL sharing blast radius. */
export const EMBED_TOKEN_TTL_SEC = 5 * 60;

/**
 * Token type and audience of an embed token. Both are signed claims and are
 * checked exactly on validation, so a session token (or any other token signed
 * with the same scheme) is never accepted as an embed token.
 */
export const EMBED_TOKEN_TYP = "safebrowse-embed";
export const EMBED_TOKEN_AUD = "safebrowse:embed-resolve";

/** A source of the current time in epoch milliseconds. */
export type EmbedNowFn = () => number;

export interface EmbedTokenClaims {
  readonly typ: typeof EMBED_TOKEN_TYP;
  readonly aud: typeof EMBED_TOKEN_AUD;
  readonly sessionId: string;
  readonly userId: string;
  readonly expiresAt: number;
  readonly issuedAt: number;
  readonly tokenId: string;
}

export interface IssuedEmbedToken {
  readonly token: string;
  readonly expiresAt: number;
  readonly claims: EmbedTokenClaims;
}

export interface EmbedTokenConfig {
  readonly secret: string | Buffer;
  readonly ttlSec?: number;
}

export interface IssueEmbedTokenOptions {
  readonly sessionId: string;
  readonly userId: string;
  readonly now: EmbedNowFn;
  readonly ttlSec?: number;
}

export interface ValidateEmbedTokenOptions {
  readonly now: EmbedNowFn;
}

export type EmbedTokenValidation =
  | { readonly ok: true; readonly claims: EmbedTokenClaims }
  | { readonly ok: false; readonly error: SafeBrowseErrorPayload };

const HMAC_ALGORITHM = "sha256";

function toBase64Url(bytes: Buffer): string {
  return bytes.toString("base64url");
}

function clampTtlSec(ttlSec: number): number {
  if (!Number.isFinite(ttlSec) || ttlSec <= 0) {
    return EMBED_TOKEN_TTL_SEC;
  }
  return Math.min(Math.floor(ttlSec), EMBED_TOKEN_TTL_SEC);
}

export class EmbedTokenService {
  private readonly secret: string | Buffer;
  private readonly defaultTtlSec: number;

  constructor(config: EmbedTokenConfig) {
    if (
      config.secret === undefined ||
      config.secret === null ||
      config.secret.length === 0
    ) {
      throw new Error("EmbedTokenService requires a non-empty signing secret");
    }
    this.secret = config.secret;
    this.defaultTtlSec = clampTtlSec(config.ttlSec ?? EMBED_TOKEN_TTL_SEC);
  }

  issue(options: IssueEmbedTokenOptions): IssuedEmbedToken {
    if (options.sessionId.length === 0 || options.userId.length === 0) {
      throw new Error("issue requires non-empty sessionId and userId");
    }
    const issuedAt = options.now();
    const ttlSec = clampTtlSec(options.ttlSec ?? this.defaultTtlSec);
    const expiresAt = issuedAt + ttlSec * 1000;
    const claims: EmbedTokenClaims = {
      typ: EMBED_TOKEN_TYP,
      aud: EMBED_TOKEN_AUD,
      sessionId: options.sessionId,
      userId: options.userId,
      expiresAt,
      issuedAt,
      tokenId: randomUUID(),
    };
    const encodedPayload = toBase64Url(Buffer.from(JSON.stringify(claims), "utf8"));
    const token = `${encodedPayload}.${this.sign(encodedPayload)}`;
    return { token, expiresAt, claims };
  }

  validate(token: unknown, options: ValidateEmbedTokenOptions): EmbedTokenValidation {
    if (typeof token !== "string" || token.length === 0) {
      return invalid("embed token is missing or malformed");
    }
    const parts = token.split(".");
    if (parts.length !== 2) {
      return invalid("embed token is malformed");
    }
    const [encodedPayload, presentedSignature] = parts;
    if (
      encodedPayload === undefined ||
      presentedSignature === undefined ||
      encodedPayload.length === 0 ||
      presentedSignature.length === 0
    ) {
      return invalid("embed token is malformed");
    }
    if (!constantTimeEquals(presentedSignature, this.sign(encodedPayload))) {
      return invalid("embed token signature does not verify");
    }
    const claims = decodeClaims(encodedPayload);
    if (claims === undefined) {
      return invalid("embed token payload is malformed");
    }
    if (options.now() >= claims.expiresAt) {
      return invalid("embed token has expired");
    }
    return { ok: true, claims };
  }

  private sign(encodedPayload: string): string {
    return toBase64Url(
      createHmac(HMAC_ALGORITHM, this.secret).update(encodedPayload, "utf8").digest(),
    );
  }
}

function invalid(reason: string): { ok: false; error: SafeBrowseErrorPayload } {
  return { ok: false, error: createError(ERROR_CODES.TOKEN_INVALID, reason) };
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function decodeClaims(encodedPayload: string): EmbedTokenClaims | undefined {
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
  const { typ, aud, sessionId, userId, expiresAt, issuedAt, tokenId } = record;
  // Wrong or missing type/audience: not an embed token, so a session token cannot be replayed as one.
  if (typ !== EMBED_TOKEN_TYP || aud !== EMBED_TOKEN_AUD) {
    return undefined;
  }
  if (
    typeof sessionId !== "string" ||
    sessionId.length === 0 ||
    typeof userId !== "string" ||
    userId.length === 0 ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt) ||
    typeof issuedAt !== "number" ||
    !Number.isFinite(issuedAt) ||
    typeof tokenId !== "string" ||
    tokenId.length === 0
  ) {
    return undefined;
  }
  return { typ, aud, sessionId, userId, expiresAt, issuedAt, tokenId };
}
