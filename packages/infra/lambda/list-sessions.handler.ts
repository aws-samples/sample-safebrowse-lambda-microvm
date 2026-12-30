// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * `GET /sessions` Lambda entrypoint (infra-owned adapter).
 *
 * A thin adapter over `@safebrowse/control-plane`'s `ListSessionsService`: it
 * extracts the `userId` from the JWT authorizer context (`event.requestContext.
 * authorizer.jwt.claims.sub`) and delegates to the service for the GSI query
 * and response mapping.
 *
 * Uses the HTTP API v2 event format since the API is migrated to an HTTP API
 * with a native JWT authorizer (design.md → ApiConstruct migration).
 */
import type { APIGatewayProxyResultV2 } from "aws-lambda";
import { ListSessionsService } from "@safebrowse/control-plane";

import { requireEnv } from "./env.js";
import { getSessionDynamoClient } from "./runtime.js";

const tableName = requireEnv("TABLE_NAME");
const userIdIndexName = requireEnv("USER_ID_INDEX_NAME");

/**
 * HTTP API v2 event shape with JWT authorizer context. The standard
 * `APIGatewayProxyEventV2` type doesn't include the `authorizer.jwt` path,
 * so we define the minimal structure we need.
 */
interface HttpApiV2EventWithJwt {
  readonly requestContext: {
    readonly authorizer?: {
      readonly jwt?: {
        readonly claims?: Record<string, string>;
      };
    };
  };
}

export async function handler(
  event: HttpApiV2EventWithJwt,
): Promise<APIGatewayProxyResultV2> {
  // Extract userId from the JWT authorizer context (Cognito sub claim).
  const userId = event.requestContext?.authorizer?.jwt?.claims?.["sub"];

  if (!userId) {
    return {
      statusCode: 401,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Unauthorized: missing user identity" }),
    };
  }

  const service = new ListSessionsService({
    client: getSessionDynamoClient(),
    tableName,
    userIdIndexName,
  });

  const result = await service.handle(userId);

  return {
    statusCode: result.status,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(result.body),
  };
}
