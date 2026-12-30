// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * `ApiConstruct` — provisions the Session_API: an HTTP API Gateway with a
 * Cognito JWT authorizer, CORS configuration, and route→function integrations
 * (design.md "ApiConstruct", Req 2.x, 10.x, 11.x).
 *
 * Single responsibility: own the HTTPS Session_API surface and wire each
 * route to exactly one Control_Plane function by reference. This construct
 * provisions no Lambda functions itself — it takes the five
 * `NodejsFunction`s from {@link ControlPlaneConstruct} as inputs and layers
 * the API on top.
 *
 *   - **HTTP API with JWT Authorizer (Req 2.1, 2.2, 2.5, 2.7):** replaces
 *     the previous REST API + custom Lambda RequestAuthorizer with an HTTP API
 *     that natively validates Cognito-issued JWTs. The JWT authorizer is
 *     configured against the Cognito User Pool issuer URL and validates the
 *     `aud` (client_id) claim.
 *   - **JWT auth on all routes (Req 2.6):** all four routes (POST /sessions,
 *     GET /sessions, GET /sessions/{id}, DELETE /sessions/{id}) require JWT
 *     authentication. Invalid/missing/expired tokens result in 401 (Req 2.3).
 *   - **CORS (Req 10.1–10.5):** configured on the HttpApi directly with
 *     allowed origins (CloudFront domain + localhost in dev), allowed headers
 *     (Authorization, Content-Type, X-Requested-With), allowed methods
 *     (GET, POST, DELETE, OPTIONS), and credentials: true.
 *   - **New route (Req 11.1, 11.4):** `GET /sessions` → listSessionsFn.
 *   - **Output:** emits `SessionApiUrl` CfnOutput and exposes `httpApi`/`url`
 *     as public readonly fields.
 */

import { CfnOutput } from "aws-cdk-lib";
import {
  CfnStage,
  CorsHttpMethod,
  HttpApi,
  HttpMethod,
  type HttpRoute,
} from "aws-cdk-lib/aws-apigatewayv2";
import {
  HttpIamAuthorizer,
  HttpJwtAuthorizer,
} from "aws-cdk-lib/aws-apigatewayv2-authorizers";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import { Construct } from "constructs";

import type { IFunction } from "aws-cdk-lib/aws-lambda";
import type { IUserPool, IUserPoolClient } from "aws-cdk-lib/aws-cognito";
import type { LogGroup } from "aws-cdk-lib/aws-logs";

import type { EnvConfig } from "../config/env.js";

/** Props for {@link ApiConstruct}. */
export interface ApiConstructProps {
  /** Resolved per-environment configuration (naming, access-logging flag). */
  readonly config: EnvConfig;
  /**
   * The create-session function — target of `POST /sessions` (Req 2.6).
   */
  readonly createSessionFn: IFunction;
  /** The get-session function — target of `GET /sessions/{id}` (Req 2.6). */
  readonly getSessionFn: IFunction;
  /** The delete-session function — target of `DELETE /sessions/{id}` (Req 2.6). */
  readonly deleteSessionFn: IFunction;
  /** The list-sessions function — target of `GET /sessions` (Req 11.1, 11.4). */
  readonly listSessionsFn: IFunction;
  /** The create-embed-token function — target of `POST /sessions/{id}/embed-token`. */
  readonly createEmbedTokenFn: IFunction;
  /** The resolve-embed-token function — target of `POST /internal/embed-resolve`. */
  readonly resolveEmbedTokenFn: IFunction;
  /** The Cognito User Pool — used to derive the JWT issuer URL (Req 2.7). */
  readonly cognitoUserPool: IUserPool;
  /** The Cognito User Pool Client — used for JWT audience validation (Req 2.5). */
  readonly cognitoClient: IUserPoolClient;
  /** Allowed CORS origins — CloudFront domain + localhost in dev (Req 10.1, 10.4). */
  readonly allowedOrigins: string[];
  /**
   * The prod-only API access log group (`ObservabilityConstruct`
   * `apiAccessLogGroup`). When present, $default stage access logging is
   * enabled with {@link ACCESS_LOG_FORMAT}.
   */
  readonly apiAccessLogGroup?: LogGroup;
}

/** Path of the IAM-protected resolver route called only by Lambda@Edge. */
export const INTERNAL_EMBED_RESOLVE_PATH = "/internal/embed-resolve";

/** Per-route throttle for POST /sessions (each call launches a MicroVM). */
export const CREATE_SESSION_THROTTLE = { rateLimit: 1, burstLimit: 5 } as const;
/** Default per-route throttle for every other route on the stage. */
export const DEFAULT_ROUTE_THROTTLE = { rateLimit: 50, burstLimit: 100 } as const;
/**
 * The Lambda@Edge resolver route carries one call per uncached proxied
 * request (CloudFront CACHING_DISABLED), so it gets its own, higher budget
 * instead of sharing DEFAULT_ROUTE_THROTTLE with user-facing routes. It must
 * stay below the account-level quota (10,000 rps / 5,000 burst per Region by
 * default), which route throttles cannot exceed.
 */
export const INTERNAL_EMBED_RESOLVE_THROTTLE = { rateLimit: 1000, burstLimit: 2000 } as const;

/**
 * Access-log format. Uses `$context.routeKey` (route template) and never
 * `$context.path`, so no embed/session token values are written to logs.
 */
export const ACCESS_LOG_FORMAT = JSON.stringify({
  requestId: "$context.requestId",
  ip: "$context.identity.sourceIp",
  requestTime: "$context.requestTime",
  routeKey: "$context.routeKey",
  status: "$context.status",
  protocol: "$context.protocol",
  responseLength: "$context.responseLength",
  integrationStatus: "$context.integrationStatus",
  authorizerError: "$context.authorizer.error",
  userArn: "$context.identity.userArn",
  sub: "$context.authorizer.claims.sub",
});

/**
 * Provisions the Session_API (HTTP API + JWT authorizer + CORS + route
 * integrations) for a single deployment environment.
 */
export class ApiConstruct extends Construct {
  /** The provisioned HTTP API. */
  readonly httpApi: HttpApi;

  /** The deployed Session_API base URL, emitted as `SessionApiUrl`. */
  readonly url: string;

  /**
   * `POST /internal/embed-resolve` — IAM (SigV4) authorized. Callers need an
   * identity policy granting `execute-api:Invoke` on exactly this route; use
   * `resolveEmbedRoute.grantInvoke(edgeFunction)`.
   */
  readonly resolveEmbedRoute: HttpRoute;

  constructor(scope: Construct, id: string, props: ApiConstructProps) {
    super(scope, id);

    const {
      config,
      createSessionFn,
      getSessionFn,
      deleteSessionFn,
      listSessionsFn,
      createEmbedTokenFn,
      resolveEmbedTokenFn,
      cognitoUserPool,
      cognitoClient,
      allowedOrigins,
    } = props;

    // JWT Authorizer configured against the Cognito User Pool issuer (Req 2.1,
    // 2.2, 2.5, 2.7). The issuer URL is derived from the User Pool resource,
    // not hardcoded. The audience validates the client_id claim.
    const jwtIssuer = `https://cognito-idp.${cognitoUserPool.stack.region}.amazonaws.com/${cognitoUserPool.userPoolId}`;

    const jwtAuthorizer = new HttpJwtAuthorizer(
      "CognitoJwtAuthorizer",
      jwtIssuer,
      {
        jwtAudience: [cognitoClient.userPoolClientId],
      },
    );

    // HTTP API with CORS (Req 10.1–10.5). HTTP APIs natively support JWT
    // authorizers and CORS configuration — lower cost, lower latency than
    // REST APIs.
    this.httpApi = new HttpApi(this, "SessionApi", {
      apiName: `safebrowse-${config.env}`,
      corsPreflight: {
        allowOrigins: allowedOrigins,
        allowHeaders: ["Authorization", "Content-Type", "X-Requested-With"],
        allowMethods: [
          CorsHttpMethod.GET,
          CorsHttpMethod.POST,
          CorsHttpMethod.DELETE,
          CorsHttpMethod.OPTIONS,
        ],
        allowCredentials: true,
      },
      defaultAuthorizer: jwtAuthorizer,
    });

    // Route integrations — each route maps to exactly one Lambda function.
    // All routes are protected by the JWT authorizer (via defaultAuthorizer).

    // POST /sessions → create-session (Req 2.6)
    const createSessionRoutes = this.httpApi.addRoutes({
      path: "/sessions",
      methods: [HttpMethod.POST],
      integration: new HttpLambdaIntegration(
        "CreateSessionIntegration",
        createSessionFn,
      ),
    });

    // GET /sessions → list-sessions (Req 11.1, 11.4)
    this.httpApi.addRoutes({
      path: "/sessions",
      methods: [HttpMethod.GET],
      integration: new HttpLambdaIntegration(
        "ListSessionsIntegration",
        listSessionsFn,
      ),
    });

    // GET /sessions/{id} → get-session (Req 2.6)
    this.httpApi.addRoutes({
      path: "/sessions/{id}",
      methods: [HttpMethod.GET],
      integration: new HttpLambdaIntegration(
        "GetSessionIntegration",
        getSessionFn,
      ),
    });

    // DELETE /sessions/{id} → delete-session (Req 2.6)
    this.httpApi.addRoutes({
      path: "/sessions/{id}",
      methods: [HttpMethod.DELETE],
      integration: new HttpLambdaIntegration(
        "DeleteSessionIntegration",
        deleteSessionFn,
      ),
    });

    // POST /sessions/{id}/embed-token → create-embed-token (JWT protected)
    this.httpApi.addRoutes({
      path: "/sessions/{id}/embed-token",
      methods: [HttpMethod.POST],
      integration: new HttpLambdaIntegration(
        "CreateEmbedTokenIntegration",
        createEmbedTokenFn,
      ),
    });

    // POST /internal/embed-resolve → resolve-embed-token, IAM authorized.
    // Only principals whose identity policy grants execute-api:Invoke on this
    // route ARN (the Lambda@Edge execution role) can call it; unsigned or
    // unauthorized requests are rejected by API Gateway before the Lambda
    // runs. The embed token travels in the JSON body, not the path, so it is
    // never part of the route key / access-log path.
    const resolveIntegration = new HttpLambdaIntegration(
      "ResolveEmbedTokenIntegration",
      resolveEmbedTokenFn,
    );
    const [resolveEmbedRoute] = this.httpApi.addRoutes({
      path: INTERNAL_EMBED_RESOLVE_PATH,
      methods: [HttpMethod.POST],
      authorizer: new HttpIamAuthorizer(),
      integration: resolveIntegration,
    });
    this.resolveEmbedRoute = resolveEmbedRoute!;

    // Stage-level protections on the $default stage.
    const cfnStage = this.httpApi.defaultStage?.node.defaultChild as CfnStage | undefined;
    if (cfnStage === undefined) {
      throw new Error("Session_API default stage is required for throttling/logging");
    }
    cfnStage.defaultRouteSettings = {
      throttlingRateLimit: DEFAULT_ROUTE_THROTTLE.rateLimit,
      throttlingBurstLimit: DEFAULT_ROUTE_THROTTLE.burstLimit,
    };
    cfnStage.routeSettings = {
      "POST /sessions": {
        ThrottlingRateLimit: CREATE_SESSION_THROTTLE.rateLimit,
        ThrottlingBurstLimit: CREATE_SESSION_THROTTLE.burstLimit,
      },
      [`POST ${INTERNAL_EMBED_RESOLVE_PATH}`]: {
        ThrottlingRateLimit: INTERNAL_EMBED_RESOLVE_THROTTLE.rateLimit,
        ThrottlingBurstLimit: INTERNAL_EMBED_RESOLVE_THROTTLE.burstLimit,
      },
    };
    cfnStage.node.addDependency(this.resolveEmbedRoute);
    // Route settings reference the route key, so the route must exist first.
    for (const route of createSessionRoutes) {
      cfnStage.node.addDependency(route);
    }
    if (props.apiAccessLogGroup !== undefined) {
      cfnStage.accessLogSettings = {
        destinationArn: props.apiAccessLogGroup.logGroupArn,
        format: ACCESS_LOG_FORMAT,
      };
    }

    this.url = this.httpApi.apiEndpoint;

    new CfnOutput(this, "SessionApiUrl", { value: this.httpApi.apiEndpoint });
  }
}
