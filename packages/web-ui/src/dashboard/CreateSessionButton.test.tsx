// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { CreateSessionButton } from "./CreateSessionButton.js";
import type { ApiClient } from "../api/client.js";
import * as sessionsApi from "../api/sessions.js";

describe("CreateSessionButton", () => {
  const apiClient = { request: vi.fn() } as unknown as ApiClient;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("requires region selection before launch", async () => {
    render(
      <CreateSessionButton
        apiClient={apiClient}
        onSessionCreated={vi.fn()}
        onError={vi.fn()}
      />,
    );

    const launchButton = screen.getByRole("button", { name: "Launch Session" });
    expect(launchButton).toBeDisabled();
  });

  it("sends selected region and notifies dashboard with the new session", async () => {
    const onSessionCreated = vi.fn();
    vi.spyOn(sessionsApi, "createSession").mockResolvedValue({
      sessionId: "sess-1",
      status: "ACTIVE",
      sessionToken: "tok",
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: 1_700_000_000_000,
    });

    render(
      <CreateSessionButton
        apiClient={apiClient}
        onSessionCreated={onSessionCreated}
        onError={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText("Region"), {
      target: { value: "eu-west-1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Launch Session" }));

    await waitFor(() => {
      expect(sessionsApi.createSession).toHaveBeenCalledWith(apiClient, {
        region: "eu-west-1",
      });
    });
    expect(onSessionCreated).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "sess-1", status: "ACTIVE" }),
    );
  });
});
