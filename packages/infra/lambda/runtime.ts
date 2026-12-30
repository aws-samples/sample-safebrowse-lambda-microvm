// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Shared SDK-client construction for the infra-owned Lambda service adapters.
 *
 * The create-session, get-session, and delete-session functions all need the
 * same two SDK-backed dependencies from `@safebrowse/control-plane`: a
 * DynamoDB-backed `SessionRepository` over the `Session_Table` and a
 * `SessionTokenService` whose HMAC key is the `Signing_Secret`. This module
 * provides the production wiring by implementing the narrow
 * `DynamoDocumentClient` interface over `@aws-sdk/lib-dynamodb` and resolving
 * the signing secret from Secrets Manager at cold-start.
 *
 * Both dependencies are cached at module scope so a warm Lambda invocation
 * reuses the already-constructed clients (and resolves the secret only once, on
 * cold start).
 */
import type {
  DynamoDbSessionRepository,
  EmbedTokenService,
  SessionTokenService,
} from "@safebrowse/control-plane";

import {
  DynamoDBClient,
  TransactionCanceledException,
} from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  SSMClient,
  GetParameterCommand,
} from "@aws-sdk/client-ssm";
import {
  DynamoDbSessionRepository as DynamoDbSessionRepositoryImpl,
  EmbedTokenService as EmbedTokenServiceImpl,
  SessionTokenService as SessionTokenServiceImpl,
} from "@safebrowse/control-plane";
import type {
  DynamoDocumentClient,
  GetInput,
  PutInput,
  QueryInput,
  TransactWriteItem,
  UpdateInput,
} from "@safebrowse/control-plane";

import { requireEnv } from "./env.js";
import { EmbedViewerStore } from "./embed-viewer-store.js";
import { getAuditEmitter } from "./audit-log.js";

// ---------------------------------------------------------------------------
// AwsSdkDynamoDocumentClient — adapts @aws-sdk/lib-dynamodb to the
// dependency-free DynamoDocumentClient interface from @safebrowse/control-plane.
// ---------------------------------------------------------------------------

class AwsSdkDynamoDocumentClient implements DynamoDocumentClient {
  private readonly doc: DynamoDBDocumentClient;

  constructor(client: DynamoDBClient = new DynamoDBClient({})) {
    this.doc = DynamoDBDocumentClient.from(client);
  }

  async put(input: PutInput): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: input.TableName,
        Item: input.Item as Record<string, unknown>,
        ...(input.ConditionExpression !== undefined
          ? { ConditionExpression: input.ConditionExpression }
          : {}),
        ...(input.ExpressionAttributeNames !== undefined
          ? { ExpressionAttributeNames: input.ExpressionAttributeNames as Record<string, string> }
          : {}),
        ...(input.ExpressionAttributeValues !== undefined
          ? { ExpressionAttributeValues: input.ExpressionAttributeValues as Record<string, unknown> }
          : {}),
      }),
    );
  }

  async update(input: UpdateInput): Promise<Record<string, unknown> | undefined> {
    const result = await this.doc.send(
      new UpdateCommand({
        TableName: input.TableName,
        Key: input.Key as Record<string, unknown>,
        UpdateExpression: input.UpdateExpression,
        ReturnValues: "ALL_NEW",
        ...(input.ConditionExpression !== undefined
          ? { ConditionExpression: input.ConditionExpression }
          : {}),
        ...(input.ExpressionAttributeNames !== undefined
          ? { ExpressionAttributeNames: input.ExpressionAttributeNames as Record<string, string> }
          : {}),
        ...(input.ExpressionAttributeValues !== undefined
          ? { ExpressionAttributeValues: input.ExpressionAttributeValues as Record<string, unknown> }
          : {}),
      }),
    );
    return result.Attributes as Record<string, unknown> | undefined;
  }

  async get(input: GetInput): Promise<Record<string, unknown> | undefined> {
    const result = await this.doc.send(
      new GetCommand({
        TableName: input.TableName,
        Key: input.Key as Record<string, unknown>,
        ConsistentRead: true,
      }),
    );
    return result.Item as Record<string, unknown> | undefined;
  }

  async query(input: QueryInput): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;

    do {
      const result = await this.doc.send(
        new QueryCommand({
          TableName: input.TableName,
          KeyConditionExpression: input.KeyConditionExpression,
          ...(input.IndexName !== undefined ? { IndexName: input.IndexName } : {}),
          ...(input.ScanIndexForward !== undefined
            ? { ScanIndexForward: input.ScanIndexForward }
            : {}),
          ...(input.ExpressionAttributeNames !== undefined
            ? { ExpressionAttributeNames: input.ExpressionAttributeNames as Record<string, string> }
            : {}),
          ...(input.ExpressionAttributeValues !== undefined
            ? { ExpressionAttributeValues: input.ExpressionAttributeValues as Record<string, unknown> }
            : {}),
          ...(exclusiveStartKey !== undefined
            ? { ExclusiveStartKey: exclusiveStartKey }
            : {}),
        }),
      );
      if (result.Items) {
        items.push(...(result.Items as Record<string, unknown>[]));
      }
      exclusiveStartKey = result.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (exclusiveStartKey !== undefined);

    return items;
  }

  async transactWrite(items: readonly TransactWriteItem[]): Promise<void> {
    try {
      await this.doc.send(
        new TransactWriteCommand({
          TransactItems: items.map((item) => {
            if ("Put" in item) {
              return {
                Put: {
                  TableName: item.Put.TableName,
                  Item: item.Put.Item as Record<string, unknown>,
                  ...(item.Put.ConditionExpression !== undefined
                    ? { ConditionExpression: item.Put.ConditionExpression }
                    : {}),
                  ...(item.Put.ExpressionAttributeNames !== undefined
                    ? { ExpressionAttributeNames: item.Put.ExpressionAttributeNames as Record<string, string> }
                    : {}),
                  ...(item.Put.ExpressionAttributeValues !== undefined
                    ? { ExpressionAttributeValues: item.Put.ExpressionAttributeValues as Record<string, unknown> }
                    : {}),
                },
              };
            }
            return {
              Update: {
                TableName: item.Update.TableName,
                Key: item.Update.Key as Record<string, unknown>,
                UpdateExpression: item.Update.UpdateExpression,
                ...(item.Update.ConditionExpression !== undefined
                  ? { ConditionExpression: item.Update.ConditionExpression }
                  : {}),
                ...(item.Update.ExpressionAttributeNames !== undefined
                  ? { ExpressionAttributeNames: item.Update.ExpressionAttributeNames as Record<string, string> }
                  : {}),
                ...(item.Update.ExpressionAttributeValues !== undefined
                  ? { ExpressionAttributeValues: item.Update.ExpressionAttributeValues as Record<string, unknown> }
                  : {}),
              },
            };
          }),
        }),
      );
    } catch (error) {
      if (error instanceof TransactionCanceledException) {
        // Re-throw with the `name` the repository's `isConditionalCheckFailed`
        // guard recognizes, preserving the SDK error as the cause for debugging.
        const wrapped = new Error(error.message);
        wrapped.name = "TransactionCanceledException";
        throw wrapped;
      }
      throw error;
    }
  }
}

// ---------------------------------------------------------------------------
// Cached singletons
// ---------------------------------------------------------------------------

let repository: DynamoDbSessionRepository | undefined;

/** Cached DynamoDB document-client adapter (reused across invocations). */
let dynamoClient: AwsSdkDynamoDocumentClient | undefined;

/**
 * The process-wide `DynamoDocumentClient` adapter for direct queries (e.g.
 * list-sessions GSI query). Constructed once, then reused across invocations.
 */
export function getSessionDynamoClient(): DynamoDocumentClient {
  if (dynamoClient === undefined) {
    dynamoClient = new AwsSdkDynamoDocumentClient();
  }
  return dynamoClient;
}

let embedViewerStore: EmbedViewerStore | undefined;

/** One-time embed-token markers and hashed viewer cookies (Session_Table). */
export function getEmbedViewerStore(): EmbedViewerStore {
  if (embedViewerStore === undefined) {
    embedViewerStore = new EmbedViewerStore(
      getSessionDynamoClient(),
      requireEnv("SESSION_TABLE_NAME"),
    );
  }
  return embedViewerStore;
}

/** The process-wide `Session_Table` repository (constructed once, then reused). */
export function getSessionRepository(): DynamoDbSessionRepository {
  if (repository === undefined) {
    const userIdIndexName = process.env["USER_ID_INDEX_NAME"];
    repository = new DynamoDbSessionRepositoryImpl({
      client: getSessionDynamoClient(),
      tableName: requireEnv("SESSION_TABLE_NAME"),
      // Lets a create at the per-user cap release slots of expired sessions.
      ...(userIdIndexName !== undefined && userIdIndexName.length > 0 ? { userIdIndexName } : {}),
      onSessionExpired: (record) =>
        getAuditEmitter().emitSessionTerminated({
          sessionId: record.sessionId,
          userId: record.userId,
          terminationReason: "session-TTL-expiry",
        }),
    });
  }
  return repository;
}

let tokenServicePromise: Promise<SessionTokenService> | undefined;
let signingSecretPromise: Promise<string> | undefined;

/**
 * The process-wide `SessionTokenService`, resolving the signing secret value
 * from SSM Parameter Store on first use. The resolved secret is held only
 * inside the service's closure and never re-exposed.
 */
export function getSessionTokenService(): Promise<SessionTokenService> {
  if (tokenServicePromise === undefined) {
    tokenServicePromise = getSigningSecretValue().then(
      (secret) =>
        new SessionTokenServiceImpl({
          secret,
        }),
    );
  }
  return tokenServicePromise;
}

/** Resolve the HMAC signing key from SSM once per cold start. */
export function getSigningSecretValue(): Promise<string> {
  if (signingSecretPromise === undefined) {
    signingSecretPromise = resolveSigningSecretValue({
      parameterName: requireEnv("SIGNING_SECRET_PARAM"),
    });
  }
  return signingSecretPromise;
}

let embedTokenServicePromise: Promise<EmbedTokenService> | undefined;

/** Token service used by the embedded browser proxy flow. */
export function getEmbedTokenService(): Promise<EmbedTokenService> {
  if (embedTokenServicePromise === undefined) {
    // Embed tokens use their own HMAC key (EMBED_SIGNING_SECRET_PARAM).
    embedTokenServicePromise = resolveSigningSecretValue({
      parameterName: requireEnv("EMBED_SIGNING_SECRET_PARAM"),
    }).then(
      (secret) =>
        new EmbedTokenServiceImpl({
          secret,
        }),
    );
  }
  return embedTokenServicePromise;
}

// ---------------------------------------------------------------------------
// resolveSessionTokenService — fetches the signing secret from SSM Parameter
// Store (SecureString with decryption) and constructs a SessionTokenService.
// ---------------------------------------------------------------------------

interface ResolveSessionTokenServiceOptions {
  readonly parameterName: string;
}

async function resolveSigningSecretValue(
  options: ResolveSessionTokenServiceOptions,
): Promise<string> {
  const client = new SSMClient({});
  const result = await client.send(
    new GetParameterCommand({
      Name: options.parameterName,
      WithDecryption: true,
    }),
  );

  const secret = result.Parameter?.Value;
  if (typeof secret !== "string" || secret.length === 0) {
    throw new Error(
      `Signing secret at "${options.parameterName}" has no usable value`,
    );
  }

  return secret;
}
