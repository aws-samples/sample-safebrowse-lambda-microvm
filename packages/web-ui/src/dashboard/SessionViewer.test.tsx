// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import { createEmbedSessionUrl } from "../api/sessions.js";
import { SessionViewer } from "./SessionViewer.js";

vi.mock("../api/sessions.js", () => ({
  createEmbedSessionUrl: vi.fn(),
}));

vi.mock("../auth/useAuth.js", () => ({
  useAuth: () => ({
    token: "jwt-token",
    logout: vi.fn(),
  }),
}));

vi.mock("../api/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client.js")>();
  return {
    ...actual,
    createApiClient: () => ({ request: vi.fn() }),
  };
});

describe("SessionViewer", () => {
  beforeEach(() => {
    vi.mocked(createEmbedSessionUrl).mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows a clearer error when embed endpoint is not configured", async () => {
    vi.mocked(createEmbedSessionUrl).mockRejectedValue(
      new Error("VITE_EMBED_ENDPOINT is required for embedded sessions"),
    );

    render(
      <MemoryRouter initialEntries={["/sessions/sess-1/view"]}>
        <Routes>
          <Route path="/sessions/:sessionId/view" element={<SessionViewer />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(
        screen.getByText(
          "In-app browser viewing is not configured. Set VITE_EMBED_ENDPOINT to the CloudFront proxy URL.",
        ),
      ).toBeTruthy();
    });
  });

  it("never re-points the iframe at /embed/ during a session (no periodic refresh)", async () => {
    vi.useFakeTimers();
    vi.mocked(createEmbedSessionUrl).mockResolvedValue({
      embedUrl: "https://embed.example.com/embed/first/",
      expiresAt: Date.now() + 300_000,
    });

    render(
      <MemoryRouter initialEntries={["/sessions/sess-1/view"]}>
        <Routes>
          <Route path="/sessions/:sessionId/view" element={<SessionViewer />} />
        </Routes>
      </MemoryRouter>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    const frame = screen.getByTitle("SafeBrowse session sess-1");
    expect(frame.getAttribute("src")).toBe("https://embed.example.com/embed/first/");
    // Only fullscreen is delegated; no clipboard or download permission reaches the embedded session.
    expect(frame.getAttribute("allow")).toBe("fullscreen");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-downloads");
    expect(frame.getAttribute("allow")).not.toContain("clipboard");
    expect(createEmbedSessionUrl).toHaveBeenCalledTimes(1);

    // A full session (SESSION_TTL_SEC = 3600) passes well beyond the 300 s
    // embed-token lifetime: no new token, no new /embed/ exchange.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60 * 60_000);
    });
    expect(createEmbedSessionUrl).toHaveBeenCalledTimes(1);
    expect(frame.getAttribute("src")).toBe("https://embed.example.com/embed/first/");
    expect(vi.getTimerCount()).toBe(0);
  }, 10_000);
});
