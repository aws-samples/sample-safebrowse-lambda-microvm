// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * SessionRow — renders an individual session with conditional actions.
 *
 * - "View in App" opens the embedded MicroVM viewer route
 * - "Terminate" action is shown for non-terminal statuses (PROVISIONING, ACTIVE, IDLE_SUSPENDED)
 *
 * _Requirements: 5.2, 5.4, 5.5_
 */

import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import type {
  SessionSummary,
  SessionStatus,
} from "../api/sessions.js";
import {
  canViewSession,
  getDisplayStatus,
  isInLaunchGracePeriod,
} from "./session-display-status.js";
import { t } from "../i18n/messages.js";

/** Statuses that allow termination (non-terminal). */
const TERMINABLE_STATUSES: ReadonlySet<SessionStatus> = new Set([
  "PROVISIONING",
  "ACTIVE",
  "IDLE_SUSPENDED",
]);

export interface SessionRowProps {
  readonly session: SessionSummary;
  /** Callback when the user clicks "Terminate". */
  readonly onTerminate: (sessionId: string) => void;
  /** Whether a terminate action is in progress for this session. */
  readonly isTerminating?: boolean;
}

export function SessionRow({
  session,
  onTerminate,
  isTerminating = false,
}: SessionRowProps) {
  const navigate = useNavigate();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!isInLaunchGracePeriod(session, now)) {
      return;
    }

    const intervalId = window.setInterval(() => {
      setNow(Date.now());
    }, 1000);

    return () => window.clearInterval(intervalId);
  }, [now, session.createdAt, session.sessionId, session.status]);

  const displayStatus = getDisplayStatus(session, now);
  const canView = canViewSession(session, now);
  const canTerminate = TERMINABLE_STATUSES.has(session.status);

  const handleView = useCallback(() => {
    navigate(`/sessions/${encodeURIComponent(session.sessionId)}/view`);
  }, [navigate, session.sessionId]);

  const handleTerminate = useCallback(() => {
    onTerminate(session.sessionId);
  }, [onTerminate, session.sessionId]);

  return (
    <tr>
      <td>
        <code style={{ fontSize: "0.85rem" }}>{session.sessionId}</code>
      </td>
      <td>
        <StatusBadge status={displayStatus} />
      </td>
      <td>{formatTimestamp(session.createdAt)}</td>
      <td>
        <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
          {canView && (
            <button
              type="button"
              className="sb-button sb-button-secondary"
              onClick={handleView}
            >
              {t("webui.sessions.viewInApp")}
            </button>
          )}
          {canTerminate && (
            <button
              type="button"
              className="sb-button sb-button-danger"
              onClick={handleTerminate}
              disabled={isTerminating}
            >
              {isTerminating ? "Terminating…" : "Terminate"}
            </button>
          )}
        </div>
      </td>
    </tr>
  );
}

function StatusBadge({ status }: { status: SessionStatus | "STARTING" }) {
  return (
    <span className={`sb-badge ${getStatusClassName(status)}`}>
      {status === "STARTING" ? "STARTING" : status}
    </span>
  );
}

function getStatusClassName(status: SessionStatus | "STARTING"): string {
  switch (status) {
    case "STARTING":
      return "sb-badge-starting";
    case "PROVISIONING":
      return "sb-badge-provisioning";
    case "ACTIVE":
      return "sb-badge-active";
    case "IDLE_SUSPENDED":
      return "sb-badge-idle";
    case "TERMINATING":
      return "sb-badge-terminating";
    case "TERMINATED":
      return "sb-badge-terminated";
    case "FAILED":
      return "sb-badge-failed";
    default:
      return "sb-badge-terminated";
  }
}

function formatTimestamp(iso: string): string {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}
