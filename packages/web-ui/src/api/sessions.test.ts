// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { describe, expect, it, vi, beforeEach } from "vitest";
import type { SupportedRegion } from "@safebrowse/shared";
import { createApiClient } from "./client.js";
import {
  createEmbedSessionUrl,
  createSession,
  type CreateSessionResponse,
} from "./sessions.js";

vi.mock("../config.js", () => ({
  config: {
    apiEndpoint: "https://api.example.com",
    embedEndpoint: "https://embed.example.com",
  },
}));

describe("createSession", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("POSTs { region } to /sessions", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () =>
        ({
          sessionId: "abc",
          status: "ACTIVE",
          sessionToken: "tok",
          createdAt: "2026-01-01T00:00:00.000Z",
          expiresAt: 1_700_000_000_000,
        }) satisfies CreateSessionResponse,
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = createApiClient({ getToken: () => "jwt" });
    const region: SupportedRegion = "us-west-2";
    await createSession(client, { region });

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/sessions"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ region }),
      }),
    );
  });
});

describe("createEmbedSessionUrl", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("POSTs to the embed-token endpoint and returns a CloudFront embed URL", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        embedToken: "tok.with.dots",
        expiresAt: 1_700_000_000_000,
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = createApiClient({ getToken: () => "jwt" });
    const result = await createEmbedSessionUrl(client, "sess-1");

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/sessions/sess-1/embed-token"),
      expect.objectContaining({ method: "POST" }),
    );
    expect(result.embedUrl).toBe("https://embed.example.com/embed/tok.with.dots/");
  });
});
