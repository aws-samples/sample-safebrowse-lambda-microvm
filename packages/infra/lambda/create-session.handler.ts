// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * `POST /sessions` Lambda entrypoint (infra-owned adapter).
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { CreateSessionService } from "@safebrowse/control-plane";
import type { CredentialVerifier } from "@safebrowse/control-plane";
import { BROWSER_READY_TIMEOUT_SEC, PROVISION_TIMEOUT_SEC } from "@safebrowse/shared";
import { SystemClock } from "@safebrowse/shared/testing";

import { readMicroVmLaunchConfig } from "./env.js";
import { createMicroVmOperations } from "./microvm-operations.js";
import { getSessionRepository, getSessionTokenService } from "./runtime.js";
import { jsonResult, resolveCredential } from "./http.js";
import { flushAudit, getAuditEmitter } from "./audit-log.js";

const clock = new SystemClock();

const trustAuthorizerPrincipal: CredentialVerifier = (credential) =>
  typeof credential === "string" && credential.trim().length > 0
    ? credential.trim()
    : null;

function parseCreateSessionBody(
  event: APIGatewayProxyEvent,
): { readonly region?: unknown } {
  const raw = event.body;
  if (raw === null || raw === undefined || raw.length === 0) {
    return {};
  }
  const decoded = event.isBase64Encoded ? Buffer.from(raw, "base64").toString("utf8") : raw;
  try {
    const parsed: unknown = JSON.parse(decoded);
    if (typeof parsed === "object" && parsed !== null && "region" in parsed) {
      return { region: (parsed as { region?: unknown }).region };
    }
    return {};
  } catch {
    return {};
  }
}

export async function handler(
  event: APIGatewayProxyEvent,
): Promise<APIGatewayProxyResult> {
  try {
    return await createSession(event);
  } finally {
    await flushAudit();
  }
}

async function createSession(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const tokenService = await getSessionTokenService();
  const microVm = createMicroVmOperations(readMicroVmLaunchConfig());

  const service = new CreateSessionService({
    repository: getSessionRepository(),
    tokenService,
    clock,
    verifyCredential: trustAuthorizerPrincipal,
    runMicroVm: microVm.runMicroVm,
    createMicroVmAuthToken: microVm.createMicroVmAuthToken,
    waitForBrowserReady: microVm.waitForBrowserReady,
    terminateMicroVm: microVm.terminateMicroVm,
    audit: getAuditEmitter(),
    // The function timeout (CREATE_SESSION_TIMEOUT_SEC) is derived from these.
    provisionTimeoutMs: PROVISION_TIMEOUT_SEC * 1000,
    browserReadyTimeoutMs: BROWSER_READY_TIMEOUT_SEC * 1000,
  });

  const result = await service.handle({
    credential: resolveCredential(event),
    region: parseCreateSessionBody(event).region,
  });
  return jsonResult(result.status, result.body);
}
