// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { AuthProvider } from "./AuthProvider.js";
import { clearTokens, storeTokens } from "./token-store.js";
import { useAuth } from "./useAuth.js";

vi.mock("../config.js", () => ({
  config: {
    cognitoClientId: "client-id",
    cognitoDomain: "auth.example.com",
  },
}));

const TOKEN_ENDPOINT = "https://auth.example.com/oauth2/token";
const STATE = "state-abc";
const NONCE = "nonce-xyz";
const LOGIN_KEYS = ["safebrowse_pkce_verifier", "safebrowse_oauth_state", "safebrowse_oauth_nonce"];

function tokenResponse(idToken: string): Response {
  return new Response(
    JSON.stringify({
      id_token: idToken,
      access_token: "access-token",
      refresh_token: "refresh-token",
      expires_in: 3600,
    }),
    { status: 200 },
  );
}

function expectLoginStateCleared(): void {
  for (const key of LOGIN_KEYS) {
    expect(sessionStorage.getItem(key)).toBeNull();
  }
}

function makeJwt(payload: Record<string, string>): string {
  const header = btoa(JSON.stringify({ alg: "none", typ: "JWT" }));
  const body = btoa(JSON.stringify(payload));
  return `${header}.${body}.sig`;
}

function renderAuthRoute(initialEntry: string) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <AuthProvider>
        <Routes>
          <Route path="/callback" element={<p>{"callback route"}</p>} />
          <Route path="/login" element={<p>{"login route"}</p>} />
          <Route path="/dashboard" element={<p>{"dashboard route"}</p>} />
        </Routes>
      </AuthProvider>
    </MemoryRouter>,
  );
}

describe("AuthProvider callback handling", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    sessionStorage.setItem("safebrowse_pkce_verifier", "verifier-123");
    sessionStorage.setItem("safebrowse_oauth_state", STATE);
    sessionStorage.setItem("safebrowse_oauth_nonce", NONCE);
    clearTokens();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    sessionStorage.clear();
    clearTokens();
  });

  it("redirects to the dashboard after a successful OAuth callback", async () => {
    const idToken = makeJwt({ sub: "user-1", email: "user@example.com", nonce: NONCE });

    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id_token: idToken,
          access_token: "access-token",
          refresh_token: "refresh-token",
          expires_in: 3600,
        }),
        { status: 200 },
      ),
    );

    renderAuthRoute(`/callback?code=auth-code&state=${STATE}`);

    await waitFor(() => {
      expect(screen.getByText("dashboard route")).toBeTruthy();
    });

    expect(fetch).toHaveBeenCalledWith(
      TOKEN_ENDPOINT,
      expect.objectContaining({ method: "POST" }),
    );
    expectLoginStateCleared();
  });

  it("does not send users to the login placeholder when callback handling runs twice", async () => {
    const idToken = makeJwt({ sub: "user-1", email: "user@example.com", nonce: NONCE });

    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id_token: idToken,
          access_token: "access-token",
          refresh_token: "refresh-token",
          expires_in: 3600,
        }),
        { status: 200 },
      ),
    );

    const firstRender = renderAuthRoute(`/callback?code=auth-code&state=${STATE}`);

    await waitFor(() => {
      expect(screen.getByText("dashboard route")).toBeTruthy();
    });

    firstRender.unmount();
    cleanup();

    storeTokens({
      idToken,
      accessToken: "access-token",
      refreshToken: "refresh-token",
      expiresAt: Date.now() + 3_600_000,
    });

    renderAuthRoute(`/callback?code=auth-code&state=${STATE}`);

    await waitFor(() => {
      expect(screen.getByText("dashboard route")).toBeTruthy();
    });
    expect(screen.queryByText("login route")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("redirects authenticated users away from /login", async () => {
    const idToken = makeJwt({ sub: "user-1", email: "user@example.com", nonce: NONCE });
    storeTokens({
      idToken,
      accessToken: "access-token",
      refreshToken: "refresh-token",
      expiresAt: Date.now() + 3_600_000,
    });

    renderAuthRoute("/login");

    await waitFor(() => {
      expect(screen.getByText("dashboard route")).toBeTruthy();
    });
  });

  it("does not exchange the code when the callback has no state", async () => {
    renderAuthRoute("/callback?code=auth-code");

    await waitFor(() => {
      expect(screen.getByText("login route")).toBeTruthy();
    });
    expect(fetch).not.toHaveBeenCalled();
    expectLoginStateCleared();
  });

  it("does not exchange the code and clears login state when state does not match, which blocks login CSRF", async () => {
    renderAuthRoute("/callback?code=auth-code&state=attacker-state");

    await waitFor(() => {
      expect(screen.getByText("login route")).toBeTruthy();
    });
    expect(fetch).not.toHaveBeenCalled();
    expectLoginStateCleared();
  });

  it("does not treat /login?code=... as an OAuth callback", async () => {
    renderAuthRoute(`/login?code=auth-code&state=${STATE}`);

    await waitFor(() => {
      expect(screen.getByText("login route")).toBeTruthy();
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("clears the verifier and state when the token exchange fails", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response("{}", { status: 400 }));

    renderAuthRoute(`/callback?code=auth-code&state=${STATE}`);

    await waitFor(() => {
      expect(screen.getByText("login route")).toBeTruthy();
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expectLoginStateCleared();
  });

  it("rejects an ID token whose nonce does not match, which blocks ID token replay", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      tokenResponse(makeJwt({ sub: "user-1", email: "user@example.com", nonce: "other" })),
    );

    renderAuthRoute(`/callback?code=auth-code&state=${STATE}`);

    await waitFor(() => {
      expect(screen.getByText("login route")).toBeTruthy();
    });
    expect(screen.queryByText("dashboard route")).toBeNull();
    expectLoginStateCleared();
  });

  it("login() sends state and nonce and stores them for the callback", async () => {
    sessionStorage.clear();
    const original = window.location;
    const fakeLocation = { href: "", origin: "https://app.example.com" };
    Object.defineProperty(window, "location", { configurable: true, value: fakeLocation });
    try {
      function LoginButton() {
        const { login } = useAuth();
        return (
          <button type="button" onClick={login}>
            {"sign in"}
          </button>
        );
      }
      render(
        <MemoryRouter initialEntries={["/"]}>
          <AuthProvider>
            <LoginButton />
          </AuthProvider>
        </MemoryRouter>,
      );
      screen.getByText("sign in").click();

      await waitFor(() => {
        expect(fakeLocation.href).toContain("/oauth2/authorize");
      });
      const url = new URL(fakeLocation.href);
      const state = url.searchParams.get("state");
      const nonce = url.searchParams.get("nonce");
      expect(state).toMatch(/^[0-9a-f]{64}$/);
      expect(nonce).toMatch(/^[0-9a-f]{64}$/);
      expect(sessionStorage.getItem("safebrowse_oauth_state")).toBe(state);
      expect(sessionStorage.getItem("safebrowse_oauth_nonce")).toBe(nonce);
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: original });
    }
  });
});
