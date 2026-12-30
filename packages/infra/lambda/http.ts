// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * API Gateway event/result mapping helpers for the infra-owned Lambda adapters
 * (task 6.1).
 *
 * The `control-plane` use-case classes return a transport-agnostic
 * `{ ok, status, body }` result (design.md → "Handler adapters"); these helpers
 * translate an `APIGatewayProxyEvent` into the use-case's request shape and the
 * result back into an `APIGatewayProxyResult`, so each handler file stays thin.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";

/** Map a use-case `{ status, body }` result to a JSON `APIGatewayProxyResult`. */
export function jsonResult(statusCode: number, body: unknown): APIGatewayProxyResult {
  return {
    statusCode,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

/**
 * Case-insensitive lookup of a single header value, tolerating the `null`
 * `headers` map API Gateway can supply. Returns `undefined` when absent/empty.
 */
export function headerValue(
  headers: Record<string, string | undefined> | null | undefined,
  name: string,
): string | undefined {
  if (headers === null || headers === undefined) {
    return undefined;
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

/**
 * Resolve the authenticated caller's `userId` from the HTTP API JWT authorizer
 * (`requestContext.authorizer.jwt.claims.sub`). Fails closed — there is no
 * fallback to `principalId` or to the raw `Authorization` header, so a route
 * that is accidentally left without an authorizer yields `undefined` (401)
 * instead of trusting caller-supplied input.
 */
export function resolveCredential(event: APIGatewayProxyEvent): string | undefined {
  const authorizer = event.requestContext?.authorizer as Record<string, unknown> | null | undefined;
  const jwt = authorizer?.["jwt"] as { claims?: Record<string, unknown> } | undefined;
  const sub = jwt?.claims?.["sub"];
  return typeof sub === "string" && sub.length > 0 ? sub : undefined;
}
