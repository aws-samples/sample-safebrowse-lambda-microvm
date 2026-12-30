// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * `DELETE /sessions/{id}` Lambda entrypoint.
 *
 * With JWT authentication, the handler verifies the authenticated user owns
 * the session and transitions it to TERMINATING state directly.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import type { SessionRecord } from "@safebrowse/control-plane";
import {
  LambdaMicrovmsClient,
  TerminateMicrovmCommand,
} from "@aws-sdk/client-lambda-microvms";

import { jsonResult, resolveCredential } from "./http.js";
import { getSessionRepository } from "./runtime.js";
import { flushAudit, getAuditEmitter } from "./audit-log.js";

const microvmsClients = new Map<string, LambdaMicrovmsClient>();

function getMicrovmsClient(region: string): LambdaMicrovmsClient {
  let client = microvmsClients.get(region);
  if (client === undefined) {
    client = new LambdaMicrovmsClient({ region });
    microvmsClients.set(region, client);
  }
  return client;
}

async function terminateBoundMicroVm(session: {
  readonly microVmId: string | null;
  readonly launchRegion: string;
}): Promise<void> {
  if (session.microVmId === null) {
    return;
  }
  await getMicrovmsClient(session.launchRegion).send(
    new TerminateMicrovmCommand({ microvmIdentifier: session.microVmId }),
  );
}

export async function handler(
  event: APIGatewayProxyEvent,
): Promise<APIGatewayProxyResult> {
  try {
    return await deleteSession(event);
  } finally {
    await flushAudit();
  }
}

async function deleteSession(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const repository = getSessionRepository();

  const userId = resolveCredential(event);

  if (userId) {
    // JWT-authenticated path: verify ownership and terminate
    const sessionId = event.pathParameters?.["id"] ?? "";
    if (!sessionId) {
      return jsonResult(400, { errorCode: "INVALID_REQUEST", message: "Missing session ID" });
    }

    const session = await repository.getSession(sessionId);
    if (!session) {
      return jsonResult(404, { errorCode: "SESSION_NOT_FOUND", message: "Session not found" });
    }

    if (session.userId !== userId) {
      getAuditEmitter().emitSessionAccessDenied({ sessionId, userId, action: "delete-session" });
      return jsonResult(403, { errorCode: "FORBIDDEN", message: "Not authorized to access this session" });
    }

    if (session.status === "TERMINATED") {
      return jsonResult(200, { status: session.status });
    }

    // 1. Mark TERMINATING (no slot release) and use the latest record: the
    //    snapshot above may predate a concurrent bindMicroVm.
    let current: SessionRecord = session;
    try {
      if (session.status !== "TERMINATING") {
        current = await repository.terminateSession(sessionId, {
          reason: "user-initiated",
        });
      }
      if (current.microVmId === null) {
        current = (await repository.getSession(sessionId)) ?? current;
      }
    } catch (error) {
      console.error("[delete-session] mark terminating failed:", (error as Error)?.name);
      return jsonResult(500, { errorCode: "TERMINATE_FAILED", message: "Failed to terminate session" });
    }

    if (current.status === "TERMINATED" || current.status === "FAILED") {
      return jsonResult(200, { status: current.status });
    }

    // 2. Still provisioning with no VM bound: bindMicroVm/activateSession will
    //    now fail, and the create flow terminates its VM before it releases
    //    the slot. Releasing it here could leave a running VM uncounted.
    if (current.microVmId === null) {
      return jsonResult(200, { status: "TERMINATING" });
    }

    // 3. Terminate the VM. If that fails the VM may still be running, so the
    //    slot is NOT released; the session stays TERMINATING for a retry.
    try {
      await terminateBoundMicroVm(current);
    } catch (error) {
      console.error("[delete-session] TerminateMicrovm failed:", (error as Error)?.name);
      getAuditEmitter().emitSessionFailure({
        sessionId,
        userId,
        failureReason: "TERMINATE_FAILED",
      });
      return jsonResult(500, { errorCode: "TERMINATE_FAILED", message: "Failed to terminate session" });
    }

    // 4. The VM is gone: release the slot.
    try {
      const completed = await repository.completeTermination(sessionId);
      getAuditEmitter().emitSessionTerminated({
        sessionId,
        userId,
        terminationReason: completed.terminationReason ?? "user-initiated",
      });
      return jsonResult(200, { status: completed.status });
    } catch (error) {
      console.error("[delete-session] complete termination failed:", (error as Error)?.name);
      // The VM is already terminated, so releasing the slot via FAILED is safe.
      try {
        await repository.failSession(sessionId);
        getAuditEmitter().emitSessionFailure({
          sessionId,
          userId,
          failureReason: "TERMINATE_FAILED",
        });
        return jsonResult(200, { status: "FAILED" });
      } catch {
        return jsonResult(500, { errorCode: "TERMINATE_FAILED", message: "Failed to terminate session" });
      }
    }
  }

  // No session-token fallback: a request without a JWT subject fails closed.
  return jsonResult(401, { errorCode: "UNAUTHENTICATED", message: "Missing user identity" });
}
