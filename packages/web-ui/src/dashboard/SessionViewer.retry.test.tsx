// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/** The viewer retries with a fresh embed token when the proxy reports a failure. */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import { createEmbedSessionUrl } from "../api/sessions.js";
import {
  EMBED_ERROR_MESSAGE_TYPE,
  EMBED_RETRY_BUDGET_RESET_MS,
  EMBED_RETRY_DELAY_MS,
  MAX_EMBED_RETRIES,
  SessionViewer,
} from "./SessionViewer.js";

vi.mock("../config.js", () => ({
  config: { embedEndpoint: "https://d111.cloudfront.net" },
}));
vi.mock("../api/sessions.js", () => ({ createEmbedSessionUrl: vi.fn() }));
vi.mock("../auth/useAuth.js", () => ({ useAuth: () => ({ token: "jwt", logout: vi.fn() }) }));
vi.mock("../api/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client.js")>();
  return { ...actual, createApiClient: () => ({ request: vi.fn() }) };
});

const EMBED_ORIGIN = "https://d111.cloudfront.net";

async function renderViewer() {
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
  return screen.getByTitle("SafeBrowse session sess-1") as HTMLIFrameElement;
}

async function post(frame: HTMLIFrameElement, reason: string, opts: { origin?: string; source?: Window | null } = {}) {
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: EMBED_ERROR_MESSAGE_TYPE, reason },
        origin: opts.origin ?? EMBED_ORIGIN,
        source: opts.source === undefined ? frame.contentWindow : opts.source,
      }),
    );
  });
}

describe("SessionViewer retry", () => {
  let n = 0;
  beforeEach(() => {
    vi.useFakeTimers();
    n = 0;
    vi.mocked(createEmbedSessionUrl).mockReset();
    vi.mocked(createEmbedSessionUrl).mockImplementation(async () => ({
      embedUrl: `${EMBED_ORIGIN}/embed/t${++n}/`,
      expiresAt: Date.now() + 300_000,
    }));
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("re-mints the embed token after an 'expired' or 'unavailable' report, up to the retry limit", async () => {
    const frame = await renderViewer();
    expect(createEmbedSessionUrl).toHaveBeenCalledTimes(1);

    await post(frame, "unavailable");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EMBED_RETRY_DELAY_MS);
    });
    expect(createEmbedSessionUrl).toHaveBeenCalledTimes(2);
    expect(frame.getAttribute("src")).toBe(`${EMBED_ORIGIN}/embed/t2/`);

    await post(frame, "expired");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EMBED_RETRY_DELAY_MS * 2);
    });
    expect(createEmbedSessionUrl).toHaveBeenCalledTimes(1 + MAX_EMBED_RETRIES);

    await post(frame, "expired");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(createEmbedSessionUrl).toHaveBeenCalledTimes(1 + MAX_EMBED_RETRIES);
    expect(screen.getByText(/Could not connect to this session/)).toBeTruthy();
  });

  it("without errors no new token is minted; an error report triggers exactly one re-exchange", async () => {
    const frame = await renderViewer();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30 * 60_000);
    });
    expect(createEmbedSessionUrl).toHaveBeenCalledTimes(1);
    expect(frame.getAttribute("src")).toBe(`${EMBED_ORIGIN}/embed/t1/`);

    await post(frame, "expired");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EMBED_RETRY_DELAY_MS);
    });
    expect(createEmbedSessionUrl).toHaveBeenCalledTimes(2);
    expect(frame.getAttribute("src")).toBe(`${EMBED_ORIGIN}/embed/t2/`);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30 * 60_000);
    });
    expect(createEmbedSessionUrl).toHaveBeenCalledTimes(2);
  });

  it("restores the retry budget after a quiet period, but not before", async () => {
    const frame = await renderViewer();
    for (let i = 1; i <= MAX_EMBED_RETRIES; i++) {
      await post(frame, "unavailable");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(EMBED_RETRY_DELAY_MS * i);
      });
    }
    expect(createEmbedSessionUrl).toHaveBeenCalledTimes(1 + MAX_EMBED_RETRIES);

    // Shortly after: budget exhausted.
    await post(frame, "unavailable");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(createEmbedSessionUrl).toHaveBeenCalledTimes(1 + MAX_EMBED_RETRIES);

    // After a quiet period: a new isolated error is retried again.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EMBED_RETRY_BUDGET_RESET_MS);
    });
    await post(frame, "unavailable");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EMBED_RETRY_DELAY_MS);
    });
    expect(createEmbedSessionUrl).toHaveBeenCalledTimes(2 + MAX_EMBED_RETRIES);
  });

  it("does not retry 'unsupported' and explains the browser requirement", async () => {
    const frame = await renderViewer();
    await post(frame, "unsupported");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(createEmbedSessionUrl).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/This browser cannot open SafeBrowse sessions/)).toBeTruthy();
  });

  it("ignores messages from other origins, other windows, or with another type", async () => {
    const frame = await renderViewer();
    await post(frame, "expired", { origin: "https://evil.example" });
    await post(frame, "expired", { source: window });
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", { data: { type: "other", reason: "expired" }, origin: EMBED_ORIGIN, source: frame.contentWindow }),
      );
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(createEmbedSessionUrl).toHaveBeenCalledTimes(1);
  });

  it("uses the same message type as the embed proxy", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const edge = readFileSync(resolve(here, "../../../infra/lib/embed-proxy-construct.ts"), "utf8");
    expect(edge).toContain(`EMBED_ERROR_MESSAGE_TYPE = "${EMBED_ERROR_MESSAGE_TYPE}"`);
  });
});
