// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Region picker + launch action — calls POST /sessions with `{ region }`,
 * adds the session to the list.
 *
 * _Requirements: 5.3, 5.7_
 */

import { useCallback, useState } from "react";
import { SUPPORTED_REGIONS, type SupportedRegion } from "@safebrowse/shared";
import type { ApiClient } from "../api/client.js";
import {
  createSession,
  type SessionSummary,
} from "../api/sessions.js";
import { ApiRequestError } from "../api/client.js";
import { t } from "../i18n/messages.js";

export interface CreateSessionButtonProps {
  /** The API client instance for making authenticated requests. */
  readonly apiClient: ApiClient;
  /** Callback invoked with the new session after creation. */
  readonly onSessionCreated: (session: SessionSummary) => void;
  /** Callback invoked when the create call fails. */
  readonly onError: (message: string) => void;
}

export function CreateSessionButton({
  apiClient,
  onSessionCreated,
  onError,
}: CreateSessionButtonProps) {
  const [isCreating, setIsCreating] = useState(false);
  const [selectedRegion, setSelectedRegion] = useState<SupportedRegion | "">("");

  const handleCreate = useCallback(async () => {
    if (selectedRegion === "") {
      onError("Select a region before launching a session.");
      return;
    }

    setIsCreating(true);
    try {
      const response = await createSession(apiClient, { region: selectedRegion });
      const newSession: SessionSummary = {
        sessionId: response.sessionId,
        status: response.status,
        createdAt: response.createdAt,
        terminatedAt: null,
      };
      onSessionCreated(newSession);
    } catch (err: unknown) {
      if (err instanceof ApiRequestError) {
        const body = err.body as { message?: string } | null;
        const message =
          body?.message ??
          `Failed to create session (HTTP ${err.status})`;
        onError(message);
      } else {
        onError("Failed to create session. Please try again.");
      }
    } finally {
      setIsCreating(false);
    }
  }, [apiClient, onSessionCreated, onError, selectedRegion]);

  return (
    <div style={{ display: "flex", gap: "0.75rem", alignItems: "center", flexWrap: "wrap" }}>
      <label htmlFor="launch-region" style={{ fontSize: "0.875rem", color: "var(--sb-muted)" }}>
        {t("webui.launch.regionLabel")}
      </label>
      <select
        id="launch-region"
        className="sb-select"
        value={selectedRegion}
        onChange={(event) =>
          setSelectedRegion(event.target.value as SupportedRegion | "")
        }
        disabled={isCreating}
      >
        <option value="">{t("webui.launch.regionPlaceholder")}</option>
        {SUPPORTED_REGIONS.map((region) => (
          <option key={region} value={region}>
            {region}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="sb-button sb-button-primary"
        onClick={() => void handleCreate()}
        disabled={isCreating || selectedRegion === ""}
      >
        {isCreating ? "Launching…" : "Launch Session"}
      </button>
    </div>
  );
}
