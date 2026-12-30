// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * `ControlPlaneConstruct` — provisions the four Control_Plane
 * `NodejsFunction`s that back the Session_API (design.md
 * "ControlPlaneConstruct", Req 3.x, 5.5, 9.2/9.3).
 *
 * This construct is deliberately scoped to **functions + roles + env + log
 * groups only** (task 7.1):
 *
 *   - Four `NodejsFunction`s — create-session, get-session, delete-session,
 *     authorizer (Req 3.1) — each `runtime: NODEJS_24_X` (Req 3.3), each
 *     `entry` pointing at the corresponding infra-owned `lambda/*.handler.ts`
 *     adapter (task 6.1), esbuild-bundled so the adapter and its workspace
 *     dependencies (incl. `@safebrowse/shared` / `@safebrowse/control-plane`)
 *     collapse into a single artifact (Req 3.2).
 *   - Per-function timeouts (Req 3.4–3.7): create 12 s, get 5 s, delete 12 s,
 *     authorizer 3 s.
 *   - A **distinct IAM role per function** (Req 5.5) — four separate
 *     `iam.Role` instances so the least-privilege grants added in task 7.2 (and
 *     the MicroVM grants in task 12.x) attach to independent principals. The
 *     roles are intentionally created here **without** any policies: log-write
 *     scoping and DynamoDB/Secrets grants are task 7.2's responsibility, and
 *     MicroVM actions are `MicroVmAccessConstruct`'s (task 12.x).
 *   - An explicit per-function `LogGroup` (Req 5.2 surface) with per-env
 *     retention/removal read from {@link EnvConfig} (Req 10.2).
 *   - Env vars injected into **every** function from resource references
 *     (Req 3.9, 9.2, 9.3): `SESSION_TABLE_NAME`, `AUDIT_LOG_GROUP_NAME`,
 *     `SIGNING_SECRET_PARAM`.
 *
 * The exposed functions (`createSessionFn`, `getSessionFn`, `deleteSessionFn`,
 * `listSessionsFn`) are also the wiring points for task 7.2 (IAM grants),
 * task 8.1 (API integration), and task 12.x (MicroVM IAM).
 */

import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { Duration, Stack } from "aws-cdk-lib";
import { PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { Runtime } from "aws-cdk-lib/aws-lambda";
import { NodejsFunction, OutputFormat } from "aws-cdk-lib/aws-lambda-nodejs";
import { LogGroup } from "aws-cdk-lib/aws-logs";
import { Construct } from "constructs";
import { BROWSER_READY_TIMEOUT_SEC, PROVISION_TIMEOUT_SEC } from "@safebrowse/shared";

import type { Table } from "aws-cdk-lib/aws-dynamodb";
import type { IStringParameter } from "aws-cdk-lib/aws-ssm";

import type { EnvConfig } from "../config/env.js";

/** Resolver Lambda timeout; must stay below EDGE_RESOLVER_TIMEOUT_MS. */
export const RESOLVER_FUNCTION_TIMEOUT_SEC = 10;
import { EMBED_TOKEN_USED_PREFIX, EMBED_VIEWER_PREFIX } from "../lambda/embed-viewer-store.js";

/** Absolute path to the infra package's `lambda/` adapter directory. */
const LAMBDA_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "lambda");

/** Props for {@link ControlPlaneConstruct}. */
export interface ControlPlaneConstructProps {
  /** Resolved per-environment configuration (naming, retention, removal). */
  readonly config: EnvConfig;
  /**
   * The `Session_Table`. Wired by reference for `SESSION_TABLE_NAME` env
   * injection (`table.tableName`); IAM grants are applied in task 7.2.
   */
  readonly table: Table;
  /**
   * The Audit_Log_Group. Wired by reference for `AUDIT_LOG_GROUP_NAME` env
   * injection (`auditLogGroup.logGroupName`, Req 6.4).
   */
  readonly auditLogGroup: LogGroup;
  /**
   * The signing key SSM parameter. Wired by reference for
   * `SIGNING_SECRET_PARAM` env injection (`parameter.parameterName`); the
   * value is never read at synth time. `grantRead` is applied below.
   */
  readonly signingSecret: IStringParameter;
  /**
   * Separate HMAC key for embed tokens. Granted only to
   * create-embed-token and resolve-embed-token.
   */
  readonly embedSigningSecret: IStringParameter;
}

/** Per-function definition used to build each {@link NodejsFunction}. */
interface FunctionSpec {
  /** Construct id + naming suffix (e.g. `create-session`). */
  readonly id: string;
  /** The `lambda/*.handler.ts` adapter filename (the esbuild `entry`). */
  readonly entryFile: string;
  /** Per-function timeout in seconds (Req 3.4–3.7). */
  readonly timeoutSeconds: number;
}

/**
 * create-session function timeout. It must exceed the provisioning budget plus
 * the browser-ready budget, or Lambda can stop the function before the failure
 * path terminates the MicroVM and releases the slot. The HTTP API integration
 * still answers the client after at most 30 s; the function keeps running to
 * finish activation or clean-up.
 */
export const CREATE_SESSION_TIMEOUT_SEC = PROVISION_TIMEOUT_SEC + BROWSER_READY_TIMEOUT_SEC + 15;

/**
 * Provisions the five Control_Plane functions (+ distinct roles, log groups,
 * and env wiring) for a single deployment environment.
 */
export class ControlPlaneConstruct extends Construct {
  /** `POST /sessions` handler — create-session (see {@link CREATE_SESSION_TIMEOUT_SEC}). */
  readonly createSessionFn: NodejsFunction;

  /** `GET /sessions/{id}` handler — get-session (5 s timeout, Req 3.5). */
  readonly getSessionFn: NodejsFunction;

  /** `DELETE /sessions/{id}` handler — delete-session (12 s timeout, Req 3.6). */
  readonly deleteSessionFn: NodejsFunction;

  /** `GET /sessions` handler — list-sessions (5 s timeout). */
  readonly listSessionsFn: NodejsFunction;

  /** `POST /sessions/{id}/embed-token` handler — authenticated embed URL minting. */
  readonly createEmbedTokenFn: NodejsFunction;

  /** `POST /internal/embed-resolve` handler — IAM-authorized token resolution for Lambda@Edge. */
  readonly resolveEmbedTokenFn: NodejsFunction;

  constructor(scope: Construct, id: string, props: ControlPlaneConstructProps) {
    super(scope, id);

    const { config, table, auditLogGroup, signingSecret, embedSigningSecret } = props;

    const sharedEnvironment: Record<string, string> = {
      SESSION_TABLE_NAME: table.tableName,
      USER_ID_INDEX_NAME: "userId-index",
      AUDIT_LOG_GROUP_NAME: auditLogGroup.logGroupName,
      SIGNING_SECRET_PARAM: signingSecret.parameterName,
      EMBED_PROXY_PORT: "3000",
    };
    const embedEnvironment: Record<string, string> = {
      SESSION_TABLE_NAME: table.tableName,
      AUDIT_LOG_GROUP_NAME: auditLogGroup.logGroupName,
      EMBED_SIGNING_SECRET_PARAM: embedSigningSecret.parameterName,
      EMBED_PROXY_PORT: "3000",
    };

    // Per-function timeouts bound by Req 3.4–3.7 (design.md timeout table).
    const specs: FunctionSpec[] = [
      { id: "create-session", entryFile: "create-session.handler.ts", timeoutSeconds: CREATE_SESSION_TIMEOUT_SEC },
      { id: "get-session", entryFile: "get-session.handler.ts", timeoutSeconds: 5 },
      { id: "delete-session", entryFile: "delete-session.handler.ts", timeoutSeconds: 12 },
    ];

    // The legacy bearer-trusting authorizer function was removed; every
    // route is protected by the HTTP API JWT or IAM authorizer instead.
    const [createSessionFn, getSessionFn, deleteSessionFn] =
      specs.map((spec) => {
        return this.createFunction(spec, config, sharedEnvironment);
      });

    // The `.map(...)` above always returns exactly four entries (one per
    // `specs` element); assign them to the public fields. The non-null
    // assertions are safe because `specs` is a fixed four-element literal.
    this.createSessionFn = createSessionFn!;
    this.getSessionFn = getSessionFn!;
    this.deleteSessionFn = deleteSessionFn!;

    // list-sessions: a separate function with its own env vars (TABLE_NAME,
    // USER_ID_INDEX_NAME) because it queries the GSI rather than reading
    // individual session records. 5s timeout, 128MB memory (Req 11.1/11.2/11.4).
    this.listSessionsFn = this.createFunction(
      { id: "list-sessions", entryFile: "list-sessions.handler.ts", timeoutSeconds: 5 },
      config,
      {
        TABLE_NAME: table.tableName,
        USER_ID_INDEX_NAME: "userId-index",
      },
      128,
    );

    this.createEmbedTokenFn = this.createFunction(
      { id: "create-embed-token", entryFile: "create-embed-token.handler.ts", timeoutSeconds: 5 },
      config,
      embedEnvironment,
      128,
    );
    this.resolveEmbedTokenFn = this.createFunction(
      // Cold start = SSM key read + DynamoDB + CreateMicrovmAuthToken.
      {
        id: "resolve-embed-token",
        entryFile: "resolve-embed-token.handler.ts",
        timeoutSeconds: RESOLVER_FUNCTION_TIMEOUT_SEC,
      },
      config,
      embedEnvironment,
      128,
    );

    this.applyLeastPrivilegeGrants(table, signingSecret, embedSigningSecret, auditLogGroup);
  }

  /**
   * Apply the task 7.2 least-privilege IAM grants to the four functions. Every
   * grant below is scoped by CDK to a **specific resource ARN with specific
   * actions** — there is no wildcard resource and no service-wide action
   * (Req 5.6).
   *
   * - **Session_Table** (Req 5.1, 5.7): create-session gets GetItem, Query,
   *   PutItem and UpdateItem; delete-session gets GetItem and UpdateItem (no
   *   DeleteItem, BatchWriteItem or Scan); get-session gets read-only
   *   (`table.grantReadData`) and therefore no `PutItem`/`UpdateItem`/
   *   `DeleteItem` on the table.
   * - **Signing keys** (Req 5.3, 9.2): the session-token key is readable
   *   only by create-session; the separate embed-token key only by
   *   create-embed-token and resolve-embed-token (SSM GetParameter scoped to
   *   each parameter ARN, plus kms:Decrypt via SSM).
   * - **Logs** (Req 5.2): each function's distinct role, created with no
   *   policies (see {@link createFunction}), receives write access to exactly
   *   two log groups — its own per-function `LogGroup` (so it can emit its own
   *   logs) and the shared Audit_Log_Group — via `logGroup.grantWrite`, which
   *   scopes `logs:CreateLogStream` + `logs:PutLogEvents` to those specific log
   *   group ARNs. No broader (wildcard) log-group access is granted.
   */
  private applyLeastPrivilegeGrants(
    table: Table,
    signingSecret: IStringParameter,
    embedSigningSecret: IStringParameter,
    auditLogGroup: LogGroup,
  ): void {
    // Session_Table: write access for create/delete only (Req 5.1), limited to
    // the item actions each handler issues. TransactWriteItems is authorized
    // per contained action (Put -> PutItem, Update -> UpdateItem).
    // create-session: get, Query on userId-index (cap reclaim), transactional
    // Put/Update. delete-session: get and Update only.
    this.createSessionFn.addToRolePolicy(
      new PolicyStatement({
        actions: ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem", "dynamodb:UpdateItem"],
        resources: [table.tableArn, `${table.tableArn}/index/*`],
      }),
    );
    this.deleteSessionFn.addToRolePolicy(
      new PolicyStatement({
        actions: ["dynamodb:GetItem", "dynamodb:UpdateItem"],
        resources: [table.tableArn],
      }),
    );
    table.grantReadData(this.getSessionFn);
    table.grantReadData(this.listSessionsFn);
    table.grantReadData(this.createEmbedTokenFn);
    table.grantReadData(this.resolveEmbedTokenFn);
    // The resolver records one-time embed-token use and hashed
    // viewer grants. PutItem is limited by dynamodb:LeadingKeys to those two
    // item families, so it cannot overwrite Session/USER/MVM items.
    this.resolveEmbedTokenFn.addToRolePolicy(
      new PolicyStatement({
        actions: ["dynamodb:PutItem"],
        resources: [table.tableArn],
        conditions: {
          "ForAllValues:StringLike": {
            "dynamodb:LeadingKeys": [
              `${EMBED_TOKEN_USED_PREFIX}*`,
              `${EMBED_VIEWER_PREFIX}*`,
            ],
          },
        },
      }),
    );

    // Each key is readable only by the functions that use it.
    // get-session / delete-session / list-sessions read no key at all.
    signingSecret.grantRead(this.createSessionFn);
    embedSigningSecret.grantRead(this.createEmbedTokenFn);
    embedSigningSecret.grantRead(this.resolveEmbedTokenFn);

    // Grant KMS decrypt for the default SSM service key (needed for SecureString)
    const ssmKmsPolicy = new PolicyStatement({
      actions: ["kms:Decrypt"],
      // The AWS managed aws/ssm key ID is not known at synth time, so scope to
      // keys in this account and Region, used only through SSM.
      resources: [
        Stack.of(this).formatArn({ service: "kms", resource: "key", resourceName: "*" }),
      ],
      conditions: {
        StringEquals: {
          "kms:ViaService": `ssm.${Stack.of(this).region}.amazonaws.com`,
          "kms:CallerAccount": Stack.of(this).account,
        },
      },
    });
    this.createSessionFn.addToRolePolicy(ssmKmsPolicy);
    this.createEmbedTokenFn.addToRolePolicy(ssmKmsPolicy);
    this.resolveEmbedTokenFn.addToRolePolicy(ssmKmsPolicy);

    for (const fn of [
      this.createSessionFn,
      this.getSessionFn,
      this.deleteSessionFn,
      this.listSessionsFn,
      this.createEmbedTokenFn,
      this.resolveEmbedTokenFn,
    ]) {
      fn.logGroup.grantWrite(fn);
      auditLogGroup.grantWrite(fn);
    }
  }

  /**
   * Build one `NodejsFunction` with a distinct IAM role, an explicit
   * per-function log group, esbuild bundling, `NODEJS_24_X` runtime, its
   * per-function timeout, and the shared env vars.
   *
   * @param memorySizeMb Optional memory size in MB (default: CDK default of 128 MB).
   */
  private createFunction(
    spec: FunctionSpec,
    config: EnvConfig,
    environment: Record<string, string>,
    memorySizeMb?: number,
  ): NodejsFunction {
    // Env-qualified names so `dev` and `prod` never collide (Req 10.3).
    const functionName = `safebrowse-${config.env}-${spec.id}`;

    // Distinct IAM role per function (Req 5.5). Created with only the Lambda
    // service principal — no managed policies or inline statements here:
    // log-write scoping and DynamoDB/Secrets grants are task 7.2, and MicroVM
    // actions are task 12.x, keeping least-privilege wiring in one place each.
    const role = new Role(this, `${spec.id}-role`, {
      roleName: `${functionName}-role`,
      assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
      description: `Execution role for the SafeBrowse ${spec.id} function (${config.env}).`,
    });

    // Explicit per-function log group (Req 5.2 surface) with per-env
    // retention/removal (Req 10.2). Conventional `/aws/lambda/<fn>` name.
    const logGroup = new LogGroup(this, `${spec.id}-logs`, {
      logGroupName: `/aws/lambda/${functionName}`,
      retention: config.auditRetention,
      removalPolicy: config.dataRemovalPolicy,
    });

    return new NodejsFunction(this, spec.id, {
      functionName,
      entry: join(LAMBDA_DIR, spec.entryFile),
      handler: "handler",
      runtime: Runtime.NODEJS_24_X, // Req 3.3; nodejs20.x is deprecated
      timeout: Duration.seconds(spec.timeoutSeconds), // Req 3.4–3.7
      ...(memorySizeMb !== undefined ? { memorySize: memorySizeMb } : {}),
      role,
      logGroup,
      environment,
      bundling: {
        // Single self-contained artifact bundling the adapter + workspace
        // deps incl. `@safebrowse/shared`/`@safebrowse/control-plane` (Req 3.2).
        format: OutputFormat.CJS,
        target: "node24",
        // The AWS SDK v3 core packages are present in the NODEJS_24_X runtime,
        // so leave them out of the bundle. Newer service clients like
        // @aws-sdk/client-lambda-microvms are not in the runtime and must stay
        // bundled with their @smithy dependencies.
        externalModules: [
          "@aws-sdk/client-dynamodb",
          "@aws-sdk/lib-dynamodb",
          "@aws-sdk/client-ssm",
        ],
        sourceMap: true,
      },
    });
  }
}
