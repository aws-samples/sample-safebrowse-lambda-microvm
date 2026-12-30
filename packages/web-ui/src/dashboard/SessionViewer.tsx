// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ApiRequestError, createApiClient } from "../api/client.js";
import { createEmbedSessionUrl } from "../api/sessions.js";
import { useAuth } from "../auth/useAuth.js";
import { ErrorBanner } from "../shared/ErrorBanner.js";
import { config } from "../config.js";
import { t } from "../i18n/messages.js";

/**
 * The embed proxy's error pages post `{ type, reason }` to this window.
 * "expired" / "unavailable" are retried with a freshly minted embed token;
 * "unsupported" (no Fetch Metadata) is not retryable.
 */
export const EMBED_ERROR_MESSAGE_TYPE = "safebrowse-embed-error";
export const MAX_EMBED_RETRIES = 2;
export const EMBED_RETRY_DELAY_MS = 1_000;
/**
 * The retry budget is restored once no error has been reported for this
 * long, so a long session that hits two isolated hiccups hours apart still
 * recovers. There is no periodic token refresh any more: after the one-time
 * exchange the viewer cookie lives as long as the session.
 */
export const EMBED_RETRY_BUDGET_RESET_MS = 5 * 60_000;

function embedOrigin(): string | null {
  try {
    return new URL(config.embedEndpoint).origin;
  } catch {
    return null;
  }
}

function embedErrorMessage(error: unknown): string {
  if (error instanceof ApiRequestError) {
    switch (error.errorCode) {
      case "UNAUTHENTICATED":
        return "Your sign-in expired. Sign in again, then retry.";
      case "UNAUTHORIZED":
        return "You do not have access to this session.";
      case "SESSION_NOT_FOUND":
        return "This session no longer exists.";
      case "SESSION_NOT_ACTIVE":
        return "This session is not ready for viewing yet.";
      default:
        break;
    }
    if (error.status === 401) {
      return "Your sign-in expired. Sign in again, then retry.";
    }
    if (error.status === 403) {
      return "You do not have access to this session.";
    }
    if (error.status === 404) {
      return "This session no longer exists.";
    }
    if (error.status === 409) {
      return "This session is not ready for viewing yet.";
    }
  }
  if (error instanceof Error && error.message.includes("VITE_EMBED_ENDPOINT")) {
    return "In-app browser viewing is not configured. Set VITE_EMBED_ENDPOINT to the CloudFront proxy URL.";
  }
  return "Failed to open this session in the browser.";
}

export function SessionViewer() {
  const { sessionId = "" } = useParams();
  const { token, logout } = useAuth();
  const [embedUrl, setEmbedUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  const tokenRef = useRef(token);
  tokenRef.current = token;

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const retriesRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastErrorAtRef = useRef<number | null>(null);

  const apiClient = useMemo(
    () =>
      createApiClient({
        getToken: () => tokenRef.current,
        onUnauthorized: logout,
      }),
    [logout],
  );

  const loadEmbedUrlRef = useRef<
    (options?: { silent?: boolean }) => Promise<void>
  >(async () => undefined);

  const loadEmbedUrl = useCallback(
    async (options: { silent?: boolean } = {}) => {
      if (sessionId.length === 0) {
        setError("Missing session ID.");
        setIsLoading(false);
        return;
      }
      if (!options.silent) {
        setIsLoading(true);
        setError(null);
      }
      try {
        const response = await createEmbedSessionUrl(apiClient, sessionId);
        // No periodic refresh. The embed token is used once for the
        // exchange; afterwards the viewer cookie (session lifetime) is used.
        setEmbedUrl(response.embedUrl);
      } catch (caught) {
        setEmbedUrl(null);
        if (!options.silent) {
          setError(embedErrorMessage(caught));
        }
      } finally {
        if (!options.silent) {
          setIsLoading(false);
        }
      }
    },
    [apiClient, sessionId],
  );

  loadEmbedUrlRef.current = loadEmbedUrl;

  useEffect(() => {
    retriesRef.current = 0;
    lastErrorAtRef.current = null;
    void loadEmbedUrlRef.current();
  }, [sessionId]);

  // React to the embed proxy's error page inside the iframe. Only messages
  // from the configured embed origin *and* from our own iframe are trusted.
  useEffect(() => {
    const expectedOrigin = embedOrigin();
    const onMessage = (event: MessageEvent) => {
      if (expectedOrigin === null || event.origin !== expectedOrigin) return;
      if (iframeRef.current === null || event.source !== iframeRef.current.contentWindow) return;
      const data = event.data as { type?: unknown; reason?: unknown } | null;
      if (data === null || typeof data !== "object" || data.type !== EMBED_ERROR_MESSAGE_TYPE) return;

      if (data.reason === "unsupported") {
        setError(
          "This browser cannot open SafeBrowse sessions. Use a current version of Chrome, Edge, Firefox or Safari.",
        );
        return;
      }
      if (data.reason !== "expired" && data.reason !== "unavailable") return;
      const now = Date.now();
      if (lastErrorAtRef.current !== null && now - lastErrorAtRef.current >= EMBED_RETRY_BUDGET_RESET_MS) {
        retriesRef.current = 0;
      }
      lastErrorAtRef.current = now;
      if (retriesRef.current >= MAX_EMBED_RETRIES) {
        setError("Could not connect to this session. Go back to the session list and open it again.");
        return;
      }
      retriesRef.current += 1;
      if (retryTimerRef.current !== null) clearTimeout(retryTimerRef.current);
      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = null;
        void loadEmbedUrlRef.current({ silent: true });
      }, EMBED_RETRY_DELAY_MS * retriesRef.current);
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      if (retryTimerRef.current !== null) clearTimeout(retryTimerRef.current);
    };
  }, []);

  return (
    <div className="sb-viewer-shell">
      <header className="sb-viewer-header">
        <div>
          <Link to="/dashboard" style={{ color: "#93c5fd", textDecoration: "none" }}>
            {t("webui.viewer.back")}
          </Link>
          <h1 style={{ fontSize: "1rem", margin: "0.35rem 0 0", fontWeight: 600 }}>
            {t("webui.viewer.title")} {sessionId}
          </h1>
        </div>
        <button
          type="button"
          className="sb-button sb-button-secondary"
          onClick={() => void loadEmbedUrl()}
          disabled={isLoading}
        >
          {isLoading ? "Loading..." : "Refresh Browser"}
        </button>
      </header>

      <ErrorBanner message={error} onDismiss={() => setError(null)} />

      <main className="sb-viewer-main">
        {isLoading && (
          <p style={{ color: "#f9fafb", padding: "1rem", margin: 0 }}>
            {t("webui.viewer.preparing")}
          </p>
        )}
        {!isLoading && embedUrl !== null && (
          <iframe
            ref={iframeRef}
            src={embedUrl}
            title={`SafeBrowse session ${sessionId}`}
            className="sb-viewer-frame"
            // Only fullscreen is delegated: no clipboard access, no downloads.
            // allow-modals / allow-popups stay until the Chromium web client is
            // verified without them.
            allow="fullscreen"
            sandbox="allow-forms allow-modals allow-popups allow-same-origin allow-scripts"
          />
        )}
      </main>
    </div>
  );
}
