// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * AuthProvider — React context providing authentication state and PKCE flow orchestration.
 *
 * Handles:
 * - Redirect to Cognito hosted UI for login (PKCE authorization code flow)
 * - Callback handling: exchange authorization code for tokens
 * - Token refresh before expiry using refresh token
 * - Logout: revoke refresh token, clear tokens, redirect to Cognito logout endpoint
 *
 * _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5_
 */

import {
  createContext,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useNavigate, useLocation } from "react-router-dom";
import { config } from "../config.js";
import {
  storeTokens,
  getIdToken,
  getRefreshToken,
  clearTokens,
  hasValidTokens,
  decodeUser,
  type DecodedUser,
  type TokenSet,
} from "./token-store.js";

export interface AuthContextValue {
  /** Decoded user info from the ID token */
  readonly user: DecodedUser | null;
  /** Current ID token for API calls */
  readonly token: string | null;
  /** Whether the user is authenticated with valid tokens */
  readonly isAuthenticated: boolean;
  /** Whether the auth state is still loading (e.g., processing callback) */
  readonly isLoading: boolean;
  /** Initiate login by redirecting to Cognito hosted UI */
  readonly login: () => void;
  /** Logout: revoke refresh token, clear tokens, redirect to Cognito logout */
  readonly logout: () => void;
}

export const AuthContext = createContext<AuthContextValue | null>(null);

// PKCE helpers
function generateRandomString(length: number): string {
  const array = new Uint8Array(length);
  crypto.getRandomValues(array);
  return Array.from(array, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function generateCodeChallenge(codeVerifier: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(codeVerifier);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

const PKCE_VERIFIER_KEY = "safebrowse_pkce_verifier";
const OAUTH_STATE_KEY = "safebrowse_oauth_state";
const OAUTH_NONCE_KEY = "safebrowse_oauth_nonce";

/** Remove every per-login value, whatever the outcome of the callback. */
function clearLoginState(): void {
  sessionStorage.removeItem(PKCE_VERIFIER_KEY);
  sessionStorage.removeItem(OAUTH_STATE_KEY);
  sessionStorage.removeItem(OAUTH_NONCE_KEY);
}

/** Read the `nonce` claim of an ID token (the API's JWT authorizer still verifies the signature). */
function readIdTokenNonce(idToken: string): string | undefined {
  try {
    const payload = idToken.split(".")[1];
    if (payload === undefined) return undefined;
    const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as { nonce?: unknown };
    return typeof claims.nonce === "string" ? claims.nonce : undefined;
  } catch {
    return undefined;
  }
}

interface AuthProviderProps {
  readonly children: ReactNode;
}

export function AuthProvider({ children }: AuthProviderProps) {
  const [user, setUser] = useState<DecodedUser | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const callbackHandledRef = useRef(false);
  const navigate = useNavigate();
  const location = useLocation();

  const isAuthenticated = token !== null && user !== null;

  const buildCognitoBaseUrl = useCallback(() => {
    return `https://${config.cognitoDomain}`;
  }, []);

  const getRedirectUri = useCallback(() => {
    return `${window.location.origin}/callback`;
  }, []);

  /**
   * Exchange an authorization code for tokens using the Cognito token endpoint.
   */
  const exchangeCodeForTokens = useCallback(
    async (code: string, codeVerifier: string): Promise<TokenSet> => {
      const tokenEndpoint = `${buildCognitoBaseUrl()}/oauth2/token`;

      const body = new URLSearchParams({
        grant_type: "authorization_code",
        client_id: config.cognitoClientId,
        redirect_uri: getRedirectUri(),
        code,
        code_verifier: codeVerifier,
      });

      const response = await fetch(tokenEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });

      if (!response.ok) {
        throw new Error(`Token exchange failed: ${response.status}`);
      }

      const data = (await response.json()) as {
        id_token: string;
        access_token: string;
        refresh_token: string;
        expires_in: number;
      };

      return {
        idToken: data.id_token,
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresAt: Date.now() + data.expires_in * 1000,
      };
    },
    [buildCognitoBaseUrl, getRedirectUri],
  );

  /**
   * Refresh tokens using the refresh token grant.
   */
  const refreshTokens = useCallback(async (): Promise<void> => {
    const refreshToken = getRefreshToken();
    if (!refreshToken) {
      // No refresh token available — force re-login
      clearTokens();
      setUser(null);
      setToken(null);
      return;
    }

    const tokenEndpoint = `${buildCognitoBaseUrl()}/oauth2/token`;

    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: config.cognitoClientId,
      refresh_token: refreshToken,
    });

    try {
      const response = await fetch(tokenEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });

      if (!response.ok) {
        // Refresh token expired or revoked — force re-login
        clearTokens();
        setUser(null);
        setToken(null);
        return;
      }

      const data = (await response.json()) as {
        id_token: string;
        access_token: string;
        expires_in: number;
      };

      // Refresh token grant does not return a new refresh token — keep the existing one
      const newTokens: TokenSet = {
        idToken: data.id_token,
        accessToken: data.access_token,
        refreshToken,
        expiresAt: Date.now() + data.expires_in * 1000,
      };

      storeTokens(newTokens, () => void refreshTokens());
      setToken(newTokens.idToken);

      const decoded = decodeUser(newTokens.idToken);
      setUser(decoded);
    } catch {
      // Network error during refresh — clear and force re-login
      clearTokens();
      setUser(null);
      setToken(null);
    }
  }, [buildCognitoBaseUrl]);

  /**
   * Redirect to Cognito hosted UI for login (PKCE flow).
   */
  const login = useCallback(async () => {
    const codeVerifier = generateRandomString(64);
    const codeChallenge = await generateCodeChallenge(codeVerifier);
    // state binds the callback to this browser (CSRF); nonce binds the ID token.
    const state = generateRandomString(32);
    const nonce = generateRandomString(32);

    // Store per-login values in sessionStorage (needed to survive the redirect)
    sessionStorage.setItem(PKCE_VERIFIER_KEY, codeVerifier);
    sessionStorage.setItem(OAUTH_STATE_KEY, state);
    sessionStorage.setItem(OAUTH_NONCE_KEY, nonce);

    const authorizeUrl = new URL(`${buildCognitoBaseUrl()}/oauth2/authorize`);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("client_id", config.cognitoClientId);
    authorizeUrl.searchParams.set("redirect_uri", getRedirectUri());
    authorizeUrl.searchParams.set("scope", "openid email profile");
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    authorizeUrl.searchParams.set("code_challenge", codeChallenge);
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("nonce", nonce);

    window.location.href = authorizeUrl.toString();
  }, [buildCognitoBaseUrl, getRedirectUri]);

  /**
   * Logout: revoke refresh token, clear all stored tokens, redirect to Cognito logout.
   */
  const logout = useCallback(async () => {
    const refreshToken = getRefreshToken();

    // Attempt to revoke the refresh token
    if (refreshToken) {
      const revokeEndpoint = `${buildCognitoBaseUrl()}/oauth2/revoke`;
      const body = new URLSearchParams({
        token: refreshToken,
        client_id: config.cognitoClientId,
      });

      // Fire-and-forget: don't block logout on revocation success
      void fetch(revokeEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      }).catch(() => {
        // Ignore revocation errors — tokens are cleared locally regardless
      });
    }

    clearTokens();
    setUser(null);
    setToken(null);

    // Redirect to Cognito logout endpoint
    const logoutUrl = new URL(`${buildCognitoBaseUrl()}/logout`);
    logoutUrl.searchParams.set("client_id", config.cognitoClientId);
    logoutUrl.searchParams.set("logout_uri", window.location.origin + "/");

    window.location.href = logoutUrl.toString();
  }, [buildCognitoBaseUrl]);

  const hydrateFromStoredTokens = useCallback(() => {
    if (!hasValidTokens()) {
      return false;
    }

    const currentToken = getIdToken();
    if (!currentToken) {
      return false;
    }

    setToken(currentToken);
    setUser(decodeUser(currentToken));
    return true;
  }, []);

  /**
   * Handle the OAuth callback: extract code from URL, exchange for tokens.
   */
  useEffect(() => {
    const handleCallback = async () => {
      const params = new URLSearchParams(location.search);
      const code = params.get("code");
      // Only the registered redirect path handles an authorization code.
      const isOAuthCallback = location.pathname === "/callback" && code;

      if (isOAuthCallback) {
        if (callbackHandledRef.current) {
          return;
        }
        callbackHandledRef.current = true;

        const codeVerifier = sessionStorage.getItem(PKCE_VERIFIER_KEY);
        const expectedState = sessionStorage.getItem(OAUTH_STATE_KEY);
        const expectedNonce = sessionStorage.getItem(OAUTH_NONCE_KEY);

        if (!codeVerifier) {
          clearLoginState();
          if (hydrateFromStoredTokens()) {
            setIsLoading(false);
            navigate("/dashboard", { replace: true });
            return;
          }

          setIsLoading(false);
          navigate("/login", { replace: true });
          return;
        }

        // The callback must carry the state this browser generated; otherwise
        // the code is not exchanged (login CSRF / code injection).
        const returnedState = params.get("state");
        if (!expectedState || !expectedNonce || returnedState !== expectedState) {
          clearLoginState();
          setIsLoading(false);
          navigate("/login", { replace: true });
          return;
        }
        clearLoginState();

        try {
          const tokens = await exchangeCodeForTokens(code, codeVerifier);
          if (readIdTokenNonce(tokens.idToken) !== expectedNonce) {
            throw new Error("ID token nonce mismatch");
          }
          storeTokens(tokens, () => void refreshTokens());
          setToken(tokens.idToken);

          const decoded = decodeUser(tokens.idToken);
          setUser(decoded);
          setIsLoading(false);
          navigate("/dashboard", { replace: true });
        } catch {
          callbackHandledRef.current = false;
          setIsLoading(false);
          navigate("/login", { replace: true });
        }
        return;
      }

      if (location.pathname === "/login" && hydrateFromStoredTokens()) {
        setIsLoading(false);
        navigate("/dashboard", { replace: true });
        return;
      }

      hydrateFromStoredTokens();
      setIsLoading(false);
    };

    void handleCallback();
  }, [
    exchangeCodeForTokens,
    hydrateFromStoredTokens,
    location.pathname,
    location.search,
    navigate,
    refreshTokens,
  ]);

  const value: AuthContextValue = useMemo(
    () => ({
      user,
      token,
      isAuthenticated,
      isLoading,
      login: () => void login(),
      logout: () => void logout(),
    }),
    [user, token, isAuthenticated, isLoading, login, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
