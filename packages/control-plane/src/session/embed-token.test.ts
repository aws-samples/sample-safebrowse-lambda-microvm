// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SESSION_TOKEN_AUD, SESSION_TOKEN_TYP, SessionTokenService } from "../session-token.js";
import { EMBED_TOKEN_AUD, EMBED_TOKEN_TYP, EmbedTokenService } from "./embed-token.js";

describe("EmbedTokenService", () => {
  it("issues and validates a session/user-bound embed token", () => {
    const service = new EmbedTokenService({ secret: "test-secret", ttlSec: 60 });
    const issued = service.issue({
      sessionId: "sess-1",
      userId: "user-1",
      now: () => 1_000,
    });

    const validation = service.validate(issued.token, { now: () => 2_000 });

    expect(validation).toEqual({
      ok: true,
      claims: expect.objectContaining({
        sessionId: "sess-1",
        userId: "user-1",
      }),
    });
  });

  it("rejects expired embed tokens", () => {
    const service = new EmbedTokenService({ secret: "test-secret", ttlSec: 60 });
    const issued = service.issue({
      sessionId: "sess-1",
      userId: "user-1",
      now: () => 1_000,
    });

    const validation = service.validate(issued.token, { now: () => 61_000 });

    expect(validation.ok).toBe(false);
  });

  it("rejects tampered embed tokens", () => {
    const service = new EmbedTokenService({ secret: "test-secret", ttlSec: 60 });
    const issued = service.issue({
      sessionId: "sess-1",
      userId: "user-1",
      now: () => Date.now(),
    });

    const validation = service.validate(`${issued.token}tampered`, { now: () => Date.now() });

    expect(validation.ok).toBe(false);
    if (!validation.ok) {
      expect(validation.error.errorCode).toBe("TOKEN_INVALID");
    }
  });
});

describe("token type and audience keep session and embed tokens apart", () => {
  const SHARED = "shared-secret-to-prove-claims-not-keys-separate-the-types";
  const now = () => 1_800_000_000_000;
  const sessionTokens = new SessionTokenService({ secret: SHARED });
  const embedTokens = new EmbedTokenService({ secret: SHARED });

  /** Sign arbitrary claims with the shared key, as either service would. */
  function forge(claims: Record<string, unknown>): string {
    const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
    const sig = createHmac("sha256", SHARED).update(payload, "utf8").digest("base64url");
    return `${payload}.${sig}`;
  }

  const base = {
    sessionId: "sess-1",
    userId: "user-1",
    issuedAt: now(),
    expiresAt: now() + 60_000,
    tokenId: "00000000-0000-4000-8000-000000000000",
  };

  it("issues each token type with its own typ and aud", () => {
    expect(sessionTokens.issue("sess-1", { now }).claims).toMatchObject({
      typ: SESSION_TOKEN_TYP,
      aud: SESSION_TOKEN_AUD,
    });
    expect(embedTokens.issue({ sessionId: "sess-1", userId: "user-1", now }).claims).toMatchObject({
      typ: EMBED_TOKEN_TYP,
      aud: EMBED_TOKEN_AUD,
    });
    expect(SESSION_TOKEN_TYP).not.toBe(EMBED_TOKEN_TYP);
    expect(SESSION_TOKEN_AUD).not.toBe(EMBED_TOKEN_AUD);
  });

  it("rejects a session token presented as an embed token, even with the same key", () => {
    const session = sessionTokens.issue("sess-1", { now }).token;
    const result = embedTokens.validate(session, { now });
    expect(result.ok).toBe(false);
  });

  it("rejects an embed token presented as a session token, even with the same key", () => {
    const embed = embedTokens.issue({ sessionId: "sess-1", userId: "user-1", now }).token;
    const result = sessionTokens.validate(embed, "sess-1", { now });
    expect(result.ok).toBe(false);
  });

  it("rejects a correctly signed embed token with the wrong audience", () => {
    expect(embedTokens.validate(forge({ ...base, typ: EMBED_TOKEN_TYP, aud: EMBED_TOKEN_AUD }), { now }).ok).toBe(true);
    expect(embedTokens.validate(forge({ ...base, typ: EMBED_TOKEN_TYP, aud: SESSION_TOKEN_AUD }), { now }).ok).toBe(false);
    expect(embedTokens.validate(forge({ ...base, typ: EMBED_TOKEN_TYP }), { now }).ok).toBe(false);
  });

  it("rejects a correctly signed session token with the wrong audience or type", () => {
    expect(sessionTokens.validate(forge({ ...base, typ: SESSION_TOKEN_TYP, aud: SESSION_TOKEN_AUD }), "sess-1", { now }).ok).toBe(true);
    expect(sessionTokens.validate(forge({ ...base, typ: SESSION_TOKEN_TYP, aud: EMBED_TOKEN_AUD }), "sess-1", { now }).ok).toBe(false);
    expect(sessionTokens.validate(forge({ ...base, typ: EMBED_TOKEN_TYP, aud: SESSION_TOKEN_AUD }), "sess-1", { now }).ok).toBe(false);
  });

  it("rejects tokens in the pre-change format (no typ/aud)", () => {
    expect(embedTokens.validate(forge(base), { now }).ok).toBe(false);
    expect(sessionTokens.validate(forge(base), "sess-1", { now }).ok).toBe(false);
  });
});
