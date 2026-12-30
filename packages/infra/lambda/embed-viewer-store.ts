// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * One-time embed tokens and hashed viewer cookies.
 *
 * - An embed token (5 min, HMAC) may be exchanged exactly once: the resolver
 *   writes `EMBEDTOK#<tokenId>` with `attribute_not_exists(pk)`, so a replay
 *   (curl, browser history, a leaked link) fails the conditional write.
 * - The exchange returns a fresh random viewer secret that the Edge sets as an
 *   HttpOnly cookie. Only `sha256(secret)` is stored (`EMBEDVIEW#<hash>`), so
 *   readers of the table cannot reuse it (same rule as the JWE).
 *
 * Both item types carry `ttl` so DynamoDB TTL removes them.
 */
import { createHash, randomBytes } from "node:crypto";

import type { DynamoDocumentClient } from "@safebrowse/control-plane";
import { isConditionalCheckFailed } from "@safebrowse/control-plane";

export const EMBED_TOKEN_USED_PREFIX = "EMBEDTOK#";
export const EMBED_VIEWER_PREFIX = "EMBEDVIEW#";
/** Viewer secret: 32 random bytes, base64url (43 chars). */
const VIEWER_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface ViewerGrant {
  readonly sessionId: string;
  readonly userId: string;
  /** Epoch seconds; never later than the Session's `expiresAt`. */
  readonly expiresAt: number;
}

export function hashViewerSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

export class EmbedViewerStore {
  constructor(
    private readonly client: DynamoDocumentClient,
    private readonly tableName: string,
  ) {}

  /**
   * Atomically mark `tokenId` as used. Returns false if it was already used.
   * `tokenExpiresAtMs` is the embed token's own expiry (ms).
   */
  async consumeEmbedToken(tokenId: string, tokenExpiresAtMs: number): Promise<boolean> {
    try {
      await this.client.put({
        TableName: this.tableName,
        Item: {
          pk: `${EMBED_TOKEN_USED_PREFIX}${tokenId}`,
          usedAt: new Date().toISOString(),
          // Keep the marker a little past the token's own expiry.
          ttl: Math.ceil(tokenExpiresAtMs / 1000) + 60,
        },
        ConditionExpression: "attribute_not_exists(pk)",
      });
      return true;
    } catch (error) {
      if (isConditionalCheckFailed(error)) return false;
      throw error;
    }
  }

  /** Create a viewer secret bound to the Session; returns the raw secret once. */
  async createViewerGrant(grant: ViewerGrant): Promise<string> {
    const secret = randomBytes(32).toString("base64url");
    await this.client.put({
      TableName: this.tableName,
      Item: {
        pk: `${EMBED_VIEWER_PREFIX}${hashViewerSecret(secret)}`,
        sessionId: grant.sessionId,
        userId: grant.userId,
        expiresAt: grant.expiresAt,
        ttl: grant.expiresAt,
      },
      ConditionExpression: "attribute_not_exists(pk)",
    });
    return secret;
  }

  /** Look up a viewer secret. Malformed, unknown or expired secrets → undefined. */
  async getViewerGrant(secret: string, nowMs: number): Promise<ViewerGrant | undefined> {
    if (!VIEWER_SECRET_PATTERN.test(secret)) return undefined;
    const item = await this.client.get({
      TableName: this.tableName,
      Key: { pk: `${EMBED_VIEWER_PREFIX}${hashViewerSecret(secret)}` },
    });
    if (item === undefined) return undefined;
    const { sessionId, userId, expiresAt } = item as Record<string, unknown>;
    if (
      typeof sessionId !== "string" ||
      typeof userId !== "string" ||
      typeof expiresAt !== "number" ||
      !Number.isFinite(expiresAt) ||
      nowMs >= expiresAt * 1000
    ) {
      return undefined;
    }
    return { sessionId, userId, expiresAt };
  }
}
