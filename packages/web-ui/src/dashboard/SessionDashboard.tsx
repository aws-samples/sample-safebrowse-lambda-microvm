// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * SessionDashboard — fetches sessions on mount, polls every 10 seconds for status updates.
 *
 * Provides:
 * - Session list display (via SessionList)
 * - Create session action (via CreateSessionButton)
 * - Terminate session action
 * - Error banner on API failures
 *
 * _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7_
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "../auth/useAuth.js";
import { createApiClient } from "../api/client.js";
import {
  listSessions,
  deleteSession,
  type SessionSummary,
} from "../api/sessions.js";
import { SessionList } from "./SessionList.js";
import { CreateSessionButton } from "./CreateSessionButton.js";
import { ErrorBanner } from "../shared/ErrorBanner.js";
import { AppShell } from "../shared/AppShell.js";
import { LoadingScreen } from "../shared/LoadingScreen.js";
import { t } from "../i18n/messages.js";

const POLL_INTERVAL_MS = 10_000;

export function SessionDashboard() {
  const { token, logout, user } = useAuth();
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [terminatingIds, setTerminatingIds] = useState<Set<string>>(new Set());
  const [isLoading, setIsLoading] = useState(true);

  const tokenRef = useRef(token);
  tokenRef.current = token;

  const apiClient = useMemo(
    () =>
      createApiClient({
        getToken: () => tokenRef.current,
        onUnauthorized: logout,
      }),
    [logout],
  );

  const fetchSessions = useCallback(async () => {
    try {
      const response = await listSessions(apiClient);
      setSessions(response.sessions);
    } catch {
      setSessions((prev) => {
        if (prev.length === 0) {
          setError("Failed to load sessions. Please try again.");
        }
        return prev;
      });
    } finally {
      setIsLoading(false);
    }
  }, [apiClient]);

  useEffect(() => {
    void fetchSessions();

    const intervalId = setInterval(() => {
      void fetchSessions();
    }, POLL_INTERVAL_MS);

    return () => clearInterval(intervalId);
  }, [fetchSessions]);

  const handleSessionCreated = useCallback((newSession: SessionSummary) => {
    setSessions((prev) => [newSession, ...prev]);
    setError(null);
  }, []);

  const handleTerminate = useCallback(
    async (sessionId: string) => {
      setTerminatingIds((prev) => new Set(prev).add(sessionId));
      try {
        await deleteSession(apiClient, sessionId);
        setSessions((prev) =>
          prev.map((s) =>
            s.sessionId === sessionId ? { ...s, status: "TERMINATING" } : s,
          ),
        );
      } catch {
        setError(`Failed to terminate session ${sessionId}.`);
      } finally {
        setTerminatingIds((prev) => {
          const next = new Set(prev);
          next.delete(sessionId);
          return next;
        });
      }
    },
    [apiClient],
  );

  const handleDismissError = useCallback(() => {
    setError(null);
  }, []);

  const handleError = useCallback((message: string) => {
    setError(message);
  }, []);

  return (
    <AppShell
      title="Sessions"
      subtitle={
        user?.email
          ? `Signed in as ${user.email}`
          : "Launch isolated Chromium browsers in Lambda MicroVMs"
      }
      actions={
        <button type="button" className="sb-button sb-button-secondary" onClick={logout}>
          {t("webui.auth.signOut")}
        </button>
      }
    >
      <div className="sb-card-header" style={{ marginTop: "-0.5rem" }}>
        <div />
        <CreateSessionButton
          apiClient={apiClient}
          onSessionCreated={handleSessionCreated}
          onError={handleError}
        />
      </div>

      <ErrorBanner message={error} onDismiss={handleDismissError} />

      {isLoading ? (
        <LoadingScreen message="Loading sessions…" />
      ) : (
        <SessionList
          sessions={sessions}
          onTerminate={(id) => void handleTerminate(id)}
          terminatingIds={terminatingIds}
        />
      )}
    </AppShell>
  );
}
