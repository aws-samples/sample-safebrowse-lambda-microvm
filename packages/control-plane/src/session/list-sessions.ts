// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * List-sessions use case / endpoint handler (Control_Plane / Session API,
 * `GET /sessions`).
 *
 * Returns all sessions owned by the authenticated user, identified by the `sub`
 * claim from the JWT authorizer. The handler queries the Session_Table using the
 * `userId-index` GSI (partition key = `userId`) and maps each record to a
 * compact `SessionSummary` containing only the fields the dashboard needs.
 *
 * The handler receives an API Gateway HTTP API (v2) event where the JWT
 * authorizer has already validated the token and extracted claims into
 * `event.requestContext.authorizer.jwt.claims`. The `sub` claim provides the
 * authenticated user identity.
 *
 * Returns HTTP 200 with `{ sessions: SessionSummary[] }` — an empty array when
 * the user has no sessions (Req 11.5).
 *
 * _Requirements: 11.1, 11.2, 11.3, 11.5_
 */

import type { SessionStatus } from "./record.js";
import type { DynamoDocumentClient, QueryInput } from "./dynamo-client.js";

// --- Response types ---------------------------------------------------------

/**
 * A single session entry in the list-sessions response. Contains only the
 * fields the dashboard needs for display (Req 11.3).
 */
export interface SessionSummary {
  /** The unique Session id. */
  readonly sessionId: string;
  /** The current lifecycle status. */
  readonly status: SessionStatus;
  /** Session creation timestamp, UTC ISO-8601. */
  readonly createdAt: string;
  /** Termination timestamp (ISO-8601), or `null` if the session has not been terminated. */
  readonly terminatedAt: string | null;
}

/** The `200` success body for `GET /sessions` (Req 11.3, 11.5). */
export interface ListSessionsResponse {
  readonly sessions: SessionSummary[];
}

// --- Service ----------------------------------------------------------------

/** Dependencies for a {@link ListSessionsService}. */
export interface ListSessionsServiceConfig {
  /** The DynamoDB document-client adapter. */
  readonly client: DynamoDocumentClient;
  /** The DynamoDB table name holding Session records. */
  readonly tableName: string;
  /** The name of the GSI used to query by userId. */
  readonly userIdIndexName: string;
}

/** The handler outcome, shaped for an HTTP adapter. */
export type ListSessionsResult = {
  readonly ok: true;
  readonly status: 200;
  readonly body: ListSessionsResponse;
};

/**
 * Handles `GET /sessions`: query all sessions for the authenticated user via
 * the `userId-index` GSI and return a summarized list. Construct once with the
 * injected dependencies and call {@link handle} per request.
 */
export class ListSessionsService {
  private readonly client: DynamoDocumentClient;
  private readonly tableName: string;
  private readonly userIdIndexName: string;

  constructor(config: ListSessionsServiceConfig) {
    this.client = config.client;
    this.tableName = config.tableName;
    this.userIdIndexName = config.userIdIndexName;
  }

  /**
   * Handle one list-sessions request. Never rejects: an empty result set is a
   * valid outcome (Req 11.5). The `userId` is extracted by the caller (the
   * infra adapter) from the JWT authorizer claims.
   */
  async handle(userId: string): Promise<ListSessionsResult> {
    const queryInput: QueryInput = {
      TableName: this.tableName,
      IndexName: this.userIdIndexName,
      KeyConditionExpression: "#uid = :uid",
      ExpressionAttributeNames: { "#uid": "userId" },
      ExpressionAttributeValues: { ":uid": userId },
      ScanIndexForward: false, // most recent first
    };

    const items = await this.client.query(queryInput);
    const sessions = items.map((item) => this.toSessionSummary(item));

    return {
      ok: true,
      status: 200,
      body: { sessions },
    };
  }

  /** Map a raw DynamoDB item to a {@link SessionSummary}. */
  private toSessionSummary(item: Record<string, unknown>): SessionSummary {
    return {
      sessionId: item["sessionId"] as string,
      status: item["status"] as SessionStatus,
      createdAt: item["createdAt"] as string,
      terminatedAt: (item["terminatedAt"] as string) ?? null,
    };
  }
}
