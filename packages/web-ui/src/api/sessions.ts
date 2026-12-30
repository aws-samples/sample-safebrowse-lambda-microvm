// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Session API client functions.
 *
 * Provides typed wrappers around the SafeBrowse REST API session endpoints.
 * Each function accepts an ApiClient instance (which handles auth header
 * injection) and returns strongly-typed responses.
 *
 * _Requirements: 5.1, 5.3, 5.5, 11.1_
 */

import type { SupportedRegion } from "@safebrowse/shared";
import type { ApiClient } from "./client.js";
import { config } from "../config.js";

// --- Types ------------------------------------------------------------------

/** Session lifecycle status matching the control-plane model. */
export type SessionStatus =
  | "PROVISIONING"
  | "ACTIVE"
  | "IDLE_SUSPENDED"
  | "TERMINATING"
  | "TERMINATED"
  | "FAILED";

/** A session summary as returned by GET /sessions. */
export interface SessionSummary {
  readonly sessionId: string;
  readonly status: SessionStatus;
  readonly createdAt: string;
  readonly terminatedAt: string | null;
}

/** Response body for GET /sessions (list all user sessions). */
export interface ListSessionsResponse {
  readonly sessions: SessionSummary[];
}

/** Response body for GET /sessions/{id}. */
export interface GetSessionResponse {
  readonly status: SessionStatus;
  readonly createdAt: string;
  readonly expiresAt: number;
}

/** Request body for POST /sessions. */
export interface CreateSessionRequest {
  readonly region: SupportedRegion;
}

/** Response body for POST /sessions. */
export interface CreateSessionResponse {
  readonly sessionId: string;
  readonly status: SessionStatus;
  readonly sessionToken: string;
  readonly createdAt: string;
  readonly expiresAt: number;
}

/** Response body for DELETE /sessions/{id}. */
export interface DeleteSessionResponse {
  readonly status: string;
}

export interface CreateEmbedTokenResponse {
  readonly embedToken: string;
  readonly expiresAt: number;
}

export interface EmbedSessionUrl {
  readonly embedUrl: string;
  readonly expiresAt: number;
}

// --- API Functions ----------------------------------------------------------

/**
 * Fetch all sessions for the authenticated user.
 * GET /sessions
 *
 * _Requirements: 5.1, 11.1_
 */
export async function listSessions(
  client: ApiClient,
): Promise<ListSessionsResponse> {
  return client.request<ListSessionsResponse>("/sessions", {
    method: "GET",
  });
}

/**
 * Create a new browsing session in the selected region.
 * POST /sessions
 *
 * _Requirements: 5.3_
 */
export async function createSession(
  client: ApiClient,
  request: CreateSessionRequest,
): Promise<CreateSessionResponse> {
  return client.request<CreateSessionResponse>("/sessions", {
    method: "POST",
    body: JSON.stringify(request),
  });
}

/**
 * Mint an embedded viewer URL for a session.
 * POST /sessions/{id}/embed-token
 */
export async function createEmbedSessionUrl(
  client: ApiClient,
  sessionId: string,
): Promise<EmbedSessionUrl> {
  const response = await client.request<CreateEmbedTokenResponse>(
    `/sessions/${encodeURIComponent(sessionId)}/embed-token`,
    { method: "POST" },
  );
  return {
    embedUrl: buildEmbedUrl(response.embedToken),
    expiresAt: response.expiresAt,
  };
}

function buildEmbedUrl(embedToken: string): string {
  const endpoint = config.embedEndpoint.replace(/\/+$/, "");
  if (endpoint.length === 0) {
    throw new Error("VITE_EMBED_ENDPOINT is required for embedded sessions");
  }
  return `${endpoint}/embed/${encodeURIComponent(embedToken)}/`;
}

/**
 * Get details for a specific session.
 * GET /sessions/{id}
 *
 * _Requirements: 5.1_
 */
export async function getSession(
  client: ApiClient,
  sessionId: string,
): Promise<GetSessionResponse> {
  return client.request<GetSessionResponse>(`/sessions/${encodeURIComponent(sessionId)}`, {
    method: "GET",
  });
}

/**
 * Delete (terminate) a session.
 * DELETE /sessions/{id}
 *
 * _Requirements: 5.5_
 */
export async function deleteSession(
  client: ApiClient,
  sessionId: string,
): Promise<DeleteSessionResponse> {
  return client.request<DeleteSessionResponse>(`/sessions/${encodeURIComponent(sessionId)}`, {
    method: "DELETE",
  });
}
