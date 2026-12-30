// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Thin, dependency-free DynamoDB **document-client** abstraction.
 *
 * The DynamoDB-backed Session repository ({@link ../session/dynamo-repository.ts})
 * depends on this narrow interface rather than on `@aws-sdk/client-dynamodb` /
 * `@aws-sdk/lib-dynamodb` directly. That keeps the control-plane package free of
 * a heavy AWS SDK install at build time while still expressing the real
 * DynamoDB semantics the repository needs — native-JS items (as the
 * `DynamoDBDocumentClient` marshals them), conditional writes, and
 * transactions.
 *
 * A production wiring implements this interface as a ~20-line adapter over
 * `DynamoDBDocumentClient` (`PutCommand` → {@link DynamoDocumentClient.put},
 * `UpdateCommand` → {@link DynamoDocumentClient.update},
 * `TransactWriteCommand` → {@link DynamoDocumentClient.transactWrite}, etc.).
 * Tests implement it with an in-memory fake. The repository only ever sees this
 * interface, so neither path pulls in the SDK.
 *
 * Items are plain JavaScript objects: this mirrors the Document client, which
 * auto-marshals between DynamoDB `AttributeValue`s and native values.
 */

/** Shared shape for the expression name/value maps used by conditional writes. */
export interface ExpressionAttributes {
  /** Placeholder → real attribute name map (`#pk` → `"pk"`). */
  readonly ExpressionAttributeNames?: Readonly<Record<string, string>>;
  /** Placeholder → value map (`:cap` → `5`). Values are native JS. */
  readonly ExpressionAttributeValues?: Readonly<Record<string, unknown>>;
}

/** Input to {@link DynamoDocumentClient.put} (a conditional `PutItem`). */
export interface PutInput extends ExpressionAttributes {
  readonly TableName: string;
  readonly Item: Readonly<Record<string, unknown>>;
  /** Guard that must hold for the write to commit (e.g. `attribute_not_exists(#pk)`). */
  readonly ConditionExpression?: string;
}

/** Input to {@link DynamoDocumentClient.update} (a conditional `UpdateItem`). */
export interface UpdateInput extends ExpressionAttributes {
  readonly TableName: string;
  readonly Key: Readonly<Record<string, unknown>>;
  readonly UpdateExpression: string;
  readonly ConditionExpression?: string;
}

/** Input to {@link DynamoDocumentClient.get} (a strongly-consistent `GetItem`). */
export interface GetInput {
  readonly TableName: string;
  readonly Key: Readonly<Record<string, unknown>>;
}

/** Input to {@link DynamoDocumentClient.query} (a `Query` operation). */
export interface QueryInput extends ExpressionAttributes {
  readonly TableName: string;
  /** The condition that specifies the key values for items to be retrieved. */
  readonly KeyConditionExpression: string;
  /** The name of the index to query (GSI or LSI). */
  readonly IndexName?: string;
  /** Whether to scan the index in ascending order (default `true`). */
  readonly ScanIndexForward?: boolean;
}

/** A conditional `Put` inside a transaction. */
export interface TransactPut {
  readonly Put: {
    readonly TableName: string;
    readonly Item: Readonly<Record<string, unknown>>;
    readonly ConditionExpression?: string;
  } & ExpressionAttributes;
}

/** A conditional `Update` inside a transaction. */
export interface TransactUpdate {
  readonly Update: {
    readonly TableName: string;
    readonly Key: Readonly<Record<string, unknown>>;
    readonly UpdateExpression: string;
    readonly ConditionExpression?: string;
  } & ExpressionAttributes;
}

/** A single item in a {@link DynamoDocumentClient.transactWrite} call. */
export type TransactWriteItem = TransactPut | TransactUpdate;

/**
 * The minimal document-client surface the Session repository needs. Every
 * method is async, mirroring the AWS SDK. Conditional-write failures surface as
 * a thrown error recognized by {@link isConditionalCheckFailed}.
 */
export interface DynamoDocumentClient {
  /** Conditional `PutItem`. Rejects with a conditional-check error if the guard fails. */
  put(input: PutInput): Promise<void>;
  /**
   * Conditional `UpdateItem`. Resolves with the new item image (as under
   * `ReturnValues: "ALL_NEW"`), or `undefined` if the SDK returned nothing.
   */
  update(input: UpdateInput): Promise<Record<string, unknown> | undefined>;
  /** Strongly-consistent `GetItem`. Resolves `undefined` when no item exists. */
  get(input: GetInput): Promise<Record<string, unknown> | undefined>;
  /**
   * `Query` operation. Returns all matching items (auto-paginated) from the
   * table or a specified index.
   */
  query(input: QueryInput): Promise<Record<string, unknown>[]>;
  /**
   * `TransactWriteItems`. Commits all items atomically; if any per-item guard
   * fails the whole transaction is cancelled and it rejects with an error
   * recognized by {@link isConditionalCheckFailed}.
   */
  transactWrite(items: readonly TransactWriteItem[]): Promise<void>;
}

/** The DynamoDB error name raised when a single-item `ConditionExpression` fails. */
export const CONDITIONAL_CHECK_FAILED = "ConditionalCheckFailedException";

/** The DynamoDB error name raised when a transaction is cancelled (e.g. a guard failed). */
export const TRANSACTION_CANCELED = "TransactionCanceledException";

/**
 * True when `error` represents a failed conditional write — either a single-item
 * `ConditionalCheckFailedException` or a `TransactionCanceledException` (a
 * transaction is cancelled when one of its conditional guards fails). The
 * repository maps these to precise invariant-violation errors.
 */
export function isConditionalCheckFailed(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const name = (error as { name?: unknown }).name;
  return name === CONDITIONAL_CHECK_FAILED || name === TRANSACTION_CANCELED;
}
