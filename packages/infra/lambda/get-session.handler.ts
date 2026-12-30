// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * `GET /sessions/{id}` Lambda entrypoint.
 *
 * With JWT authentication (HTTP API + Cognito JWT authorizer), the userId is
 * available from the authorizer context. The handler verifies ownership and
 * returns session details directly without requiring a session token.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";

import { flushAudit, getAuditEmitter } from "./audit-log.js";
import { jsonResult, resolveCredential } from "./http.js";
import { getSessionRepository } from "./runtime.js";

export async function handler(
  event: APIGatewayProxyEvent,
): Promise<APIGatewayProxyResult> {
  try {
    return await getSession(event);
  } finally {
    await flushAudit();
  }
}

async function getSession(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const repository = getSessionRepository();

  const userId = resolveCredential(event);

  if (userId) {
    // JWT-authenticated path: verify the user owns the session
    const sessionId = event.pathParameters?.["id"] ?? "";
    if (!sessionId) {
      return jsonResult(400, { errorCode: "INVALID_REQUEST", message: "Missing session ID" });
    }

    const session = await repository.getSession(sessionId);
    if (!session) {
      return jsonResult(404, { errorCode: "SESSION_NOT_FOUND", message: "Session not found" });
    }

    if (session.userId !== userId) {
      getAuditEmitter().emitSessionAccessDenied({ sessionId, userId, action: "get-session" });
      return jsonResult(403, { errorCode: "FORBIDDEN", message: "Not authorized to access this session" });
    }

    return jsonResult(200, {
      status: session.status,
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
      microVmEndpoint: session.microVmEndpoint ?? undefined,
    });
  }

  // No legacy session-token fallback — fail closed.
  return jsonResult(401, { errorCode: "UNAUTHENTICATED", message: "Missing user identity" });
}
