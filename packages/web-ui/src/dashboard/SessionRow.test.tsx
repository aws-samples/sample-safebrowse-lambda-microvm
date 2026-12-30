// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { SessionRow } from "./SessionRow.js";
import { LAUNCH_GRACE_MS } from "./session-display-status.js";

describe("SessionRow", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("routes ACTIVE sessions to the embedded viewer", () => {
    renderSessionRow("ACTIVE", new Date(Date.now() - LAUNCH_GRACE_MS).toISOString());

    fireEvent.click(screen.getByRole("button", { name: "View in App" }));

    expect(screen.getByText("viewer route")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Copy Headers" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy Extension Config" })).toBeNull();
  });

  it("hides View in App when the session is not ACTIVE", () => {
    renderSessionRow("PROVISIONING");

    expect(screen.queryByRole("button", { name: "View in App" })).toBeNull();
  });

  it("shows STARTING and hides View in App during the launch grace window", () => {
    renderSessionRow("ACTIVE", new Date().toISOString());

    expect(screen.getByText("STARTING")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "View in App" })).toBeNull();
  });
});

function renderSessionRow(
  status: "ACTIVE" | "PROVISIONING",
  createdAt = "2026-01-01T00:00:00.000Z",
) {
  return render(
    <MemoryRouter initialEntries={["/dashboard"]}>
      <Routes>
        <Route
          path="/dashboard"
          element={
            <table>
              <tbody>
                <SessionRow
                  session={{
                    sessionId: "sess-1",
                    status,
                    createdAt,
                    terminatedAt: null,
                  }}
                  onTerminate={vi.fn()}
                />
              </tbody>
            </table>
          }
        />
        <Route path="/sessions/:sessionId/view" element={<p>{"viewer route"}</p>} />
      </Routes>
    </MemoryRouter>,
  );
}
