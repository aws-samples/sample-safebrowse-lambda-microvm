// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * SessionList — renders a table of sessions with columns: session ID, status, created at, and actions.
 *
 * _Requirements: 5.1, 5.2_
 */

import type { SessionSummary } from "../api/sessions.js";
import { SessionRow } from "./SessionRow.js";
import { t } from "../i18n/messages.js";

export interface SessionListProps {
  readonly sessions: SessionSummary[];
  /** Callback when a session's "Terminate" action is clicked. */
  readonly onTerminate: (sessionId: string) => void;
  /** Set of session IDs currently being terminated. */
  readonly terminatingIds?: ReadonlySet<string>;
}

export function SessionList({
  sessions,
  onTerminate,
  terminatingIds = new Set(),
}: SessionListProps) {
  if (sessions.length === 0) {
    return <p className="sb-empty">{t("webui.sessions.empty")}</p>;
  }

  return (
    <div style={{ overflowX: "auto" }}>
      <table className="sb-table">
        <thead>
          <tr>
            <th>{t("webui.sessions.colId")}</th>
            <th>{t("webui.sessions.colStatus")}</th>
            <th>{t("webui.sessions.colCreated")}</th>
            <th>{t("webui.sessions.colActions")}</th>
          </tr>
        </thead>
        <tbody>
          {sessions.map((session) => (
            <SessionRow
              key={session.sessionId}
              session={session}
              onTerminate={onTerminate}
              isTerminating={terminatingIds.has(session.sessionId)}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}
