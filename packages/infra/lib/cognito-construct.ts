// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * `CognitoConstruct` — User Pool, App Client, and hosted UI domain.
 *
 * Callback/logout URLs target the Amplify-hosted SPA domain (from CDK context)
 * plus localhost:5173 in dev when `-c allowLocalhostOrigin=true` is set.
 */

import { createHash } from "node:crypto";

import { CfnOutput, Stack, Token } from "aws-cdk-lib";
import {
  AccountRecovery,
  OAuthScope,
  UserPool,
  UserPoolClient,
  UserPoolDomain,
} from "aws-cdk-lib/aws-cognito";
import { Construct } from "constructs";

import type { EnvConfig } from "../config/env.js";

/** CDK context key for the Amplify app domain (e.g. `main.d111.amplifyapp.com`). */
export const AMPLIFY_APP_DOMAIN_CONTEXT_KEY = "amplifyAppDomain";

/**
 * A bare host name (no scheme, path, port or wildcard). Cognito callback /
 * logout URLs, API CORS origins and the embed proxy `frame-ancestors` are all
 * derived from it, so a missing or malformed value fails synth instead of
 * falling back to a placeholder domain.
 */
const HOSTNAME_PATTERN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Validate the `amplifyAppDomain` value; throws when it is missing or malformed. */
export function requireAmplifyAppDomain(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(
      "Missing CDK context `amplifyAppDomain`. Pass the SPA host name, for example " +
        "`-c amplifyAppDomain=main.<app-id>.amplifyapp.com`.",
    );
  }
  const domain = value.trim().toLowerCase();
  if (!HOSTNAME_PATTERN.test(domain)) {
    throw new Error(
      `Invalid amplifyAppDomain "${value}": expected a host name without scheme, path or port.`,
    );
  }
  return domain;
}

/**
 * CDK context key that re-enables Cognito self sign-up. Off by default:
 * users are created by an administrator (AdminCreateUser / console).
 */
export const ALLOW_SELF_SIGN_UP_CONTEXT_KEY = "allowSelfSignUp";

/**
 * CDK context key that adds `http://localhost:5173` to the dev app client's
 * callback/logout URLs and to the API CORS origins, for local web-ui work.
 * Off by default, and ignored outside `dev`: Cognito accepts any port on a
 * registered loopback callback host, so it should not be trusted by default.
 */
export const ALLOW_LOCALHOST_ORIGIN_CONTEXT_KEY = "allowLocalhostOrigin";

export interface CognitoConstructProps {
  readonly config: EnvConfig;
  /** Amplify app domain without scheme. Required (props or CDK context). */
  readonly amplifyAppDomain?: string;
  /** Allow public self sign-up. Defaults to `false` (secure default). */
  readonly allowSelfSignUp?: boolean;
}

export class CognitoConstruct extends Construct {
  readonly userPool: UserPool;
  readonly userPoolClient: UserPoolClient;
  readonly userPoolDomain: UserPoolDomain;
  /** Origins allowed for API CORS (Amplify, plus localhost in dev when opted in). */
  readonly allowedOrigins: string[];

  constructor(scope: Construct, id: string, props: CognitoConstructProps) {
    super(scope, id);

    const { config } = props;
    const amplifyDomain = requireAmplifyAppDomain(
      props.amplifyAppDomain ?? scope.node.tryGetContext(AMPLIFY_APP_DOMAIN_CONTEXT_KEY),
    );

    this.userPool = new UserPool(this, "UserPool", {
      userPoolName: `safebrowse-${config.env}`,
      // No anonymous self-registration unless explicitly enabled.
      selfSignUpEnabled:
        props.allowSelfSignUp ??
        String(scope.node.tryGetContext(ALLOW_SELF_SIGN_UP_CONTEXT_KEY)) === "true",
      signInAliases: { email: true },
      autoVerify: { email: true },
      accountRecovery: AccountRecovery.EMAIL_ONLY,
      passwordPolicy: {
        minLength: 8,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
      },
      removalPolicy: config.dataRemovalPolicy,
    });

    const callbackUrls = [`https://${amplifyDomain}/callback`];
    const logoutUrls = [`https://${amplifyDomain}/`];

    const allowLocalhost =
      config.env === "dev" &&
      String(scope.node.tryGetContext(ALLOW_LOCALHOST_ORIGIN_CONTEXT_KEY)) === "true";
    if (allowLocalhost) {
      callbackUrls.push("http://localhost:5173/callback");
      logoutUrls.push("http://localhost:5173/");
    }

    this.userPoolClient = this.userPool.addClient("SpaClient", {
      userPoolClientName: `safebrowse-spa-${config.env}`,
      generateSecret: false,
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [OAuthScope.OPENID, OAuthScope.EMAIL, OAuthScope.PROFILE],
        callbackUrls,
        logoutUrls,
      },
    });

    this.userPoolDomain = this.userPool.addDomain("HostedUiDomain", {
      cognitoDomain: {
        domainPrefix: cognitoDomainPrefix(this, config.env),
      },
    });

    this.allowedOrigins = allowLocalhost
      ? [`https://${amplifyDomain}`, "http://localhost:5173"]
      : [`https://${amplifyDomain}`];

    new CfnOutput(this, "UserPoolId", { value: this.userPool.userPoolId });
    new CfnOutput(this, "UserPoolClientId", {
      value: this.userPoolClient.userPoolClientId,
    });
    new CfnOutput(this, "HostedUiDomain", {
      value: `${this.userPoolDomain.domainName}.auth.${this.userPool.stack.region}.amazoncognito.com`,
    });
    new CfnOutput(this, "AmplifyAppDomain", { value: amplifyDomain });
  }
}

/** CDK context key that overrides the Cognito Hosted UI domain prefix. */
export const COGNITO_DOMAIN_PREFIX_CONTEXT_KEY = "cognitoDomainPrefix";

/**
 * Cognito domain prefixes are global across all AWS accounts, so the default
 * adds a short hash of the account and Region to `safebrowse-<env>`.
 * Override with `-c cognitoDomainPrefix=<prefix>`.
 */
export function cognitoDomainPrefix(scope: Construct, env: string): string {
  const override = scope.node.tryGetContext(COGNITO_DOMAIN_PREFIX_CONTEXT_KEY) as string | undefined;
  if (typeof override === "string" && override.length > 0) return override;
  const stack = Stack.of(scope);
  if (Token.isUnresolved(stack.account) || Token.isUnresolved(stack.region)) return `safebrowse-${env}`;
  const suffix = createHash("sha256").update(`${stack.account}:${stack.region}`).digest("hex").slice(0, 8);
  return `safebrowse-${env}-${suffix}`;
}
