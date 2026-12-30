// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * `POST /sessions/{id}/embed-token` Lambda entrypoint.
 *
 * Mints a short-lived embed token for the authenticated owner of an ACTIVE
 * session. The SPA combines it with the configured CloudFront embed endpoint.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";

import { jsonResult, resolveCredential } from "./http.js";
import { getEmbedTokenService, getSessionRepository } from "./runtime.js";
import { isSessionExpired } from "./session-expiry.js";

export async function handler(
  event: APIGatewayProxyEvent,
): Promise<APIGatewayProxyResult> {
  const userId = resolveCredential(event);
  if (typeof userId !== "string" || userId.length === 0) {
    return jsonResult(401, {
      errorCode: "UNAUTHENTICATED",
      message: "Missing user identity",
    });
  }

  const sessionId = event.pathParameters?.["id"] ?? "";
  if (sessionId.length === 0) {
    return jsonResult(400, {
      errorCode: "INVALID_REQUEST",
      message: "Missing session ID",
    });
  }

  const repository = getSessionRepository();
  const session = await repository.getSession(sessionId);
  if (session === undefined) {
    return jsonResult(404, {
      errorCode: "SESSION_NOT_FOUND",
      message: "Session not found",
    });
  }
  if (session.userId !== userId) {
    return jsonResult(403, {
      errorCode: "UNAUTHORIZED",
      message: "Not authorized to access this session",
    });
  }
  if (
    session.status !== "ACTIVE" ||
    isSessionExpired(session, Date.now()) ||
    session.microVmEndpoint === null ||
    session.microVmId === null
  ) {
    return jsonResult(409, {
      errorCode: "SESSION_NOT_ACTIVE",
      message: "Session is not ready for embedded viewing",
    });
  }

  const tokenService = await getEmbedTokenService();
  const issued = tokenService.issue({
    sessionId,
    userId,
    now: () => Date.now(),
  });

  return jsonResult(201, {
    embedToken: issued.token,
    expiresAt: issued.expiresAt,
  });
}
