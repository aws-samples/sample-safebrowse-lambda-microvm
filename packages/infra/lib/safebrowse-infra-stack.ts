// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Root CloudFormation stack for one SafeBrowse deployment environment.
 */

import { Stack } from "aws-cdk-lib";
import type { StackProps } from "aws-cdk-lib";
import type { Construct } from "constructs";

import type { EnvConfig } from "../config/env.js";
import { SessionTableConstruct } from "./session-table-construct.js";
import { SigningSecretConstruct } from "./signing-secret-construct.js";
import { ObservabilityConstruct } from "./observability-construct.js";
import { ControlPlaneConstruct } from "./control-plane-construct.js";
import { ApiConstruct } from "./api-construct.js";
import { MicroVmAccessConstruct } from "./microvm-access-construct.js";
import { CognitoConstruct } from "./cognito-construct.js";
import { EmbedProxyConstruct } from "./embed-proxy-construct.js";
import { EdgeWafConstruct } from "./edge-waf-construct.js";
import { ResolverProtectionConstruct } from "./resolver-protection-construct.js";
import { resolveAbuseLimits, type AbuseLimits } from "../config/abuse-limits.js";

export interface SafeBrowseInfraStackProps extends StackProps {
  readonly config: EnvConfig;
}

export class SafeBrowseInfraStack extends Stack {
  readonly config: EnvConfig;
  readonly sessionTable: SessionTableConstruct;
  readonly observability: ObservabilityConstruct;
  readonly signingSecret: SigningSecretConstruct;
  readonly embedSigningSecret: SigningSecretConstruct;
  readonly controlPlane: ControlPlaneConstruct;
  readonly api: ApiConstruct;
  readonly microVmAccess: MicroVmAccessConstruct;
  readonly cognito: CognitoConstruct;
  readonly embedProxy: EmbedProxyConstruct;
  readonly abuseLimits: AbuseLimits;
  readonly edgeWaf: EdgeWafConstruct;
  readonly resolverProtection: ResolverProtectionConstruct;

  constructor(scope: Construct, id: string, props: SafeBrowseInfraStackProps) {
    super(scope, id, props);

    this.config = props.config;

    this.sessionTable = new SessionTableConstruct(this, "SessionTable", {
      config: this.config,
    });

    this.observability = new ObservabilityConstruct(this, "Observability", {
      config: this.config,
    });

    this.signingSecret = new SigningSecretConstruct(this, "SigningSecret", {
      config: this.config,
    });

    // Independent HMAC key for embed tokens.
    this.embedSigningSecret = new SigningSecretConstruct(this, "EmbedSigningSecret", {
      config: this.config,
      keyName: "embed-token-signing-key",
    });

    this.controlPlane = new ControlPlaneConstruct(this, "ControlPlane", {
      config: this.config,
      table: this.sessionTable.table,
      auditLogGroup: this.observability.auditLogGroup,
      signingSecret: this.signingSecret.parameter,
      embedSigningSecret: this.embedSigningSecret.parameter,
    });

    const amplifyAppDomain = this.node.tryGetContext("amplifyAppDomain") as
      | string
      | undefined;

    this.cognito = new CognitoConstruct(this, "Cognito", {
      config: this.config,
      amplifyAppDomain,
    });

    this.api = new ApiConstruct(this, "Api", {
      config: this.config,
      createSessionFn: this.controlPlane.createSessionFn,
      getSessionFn: this.controlPlane.getSessionFn,
      deleteSessionFn: this.controlPlane.deleteSessionFn,
      listSessionsFn: this.controlPlane.listSessionsFn,
      createEmbedTokenFn: this.controlPlane.createEmbedTokenFn,
      resolveEmbedTokenFn: this.controlPlane.resolveEmbedTokenFn,
      cognitoUserPool: this.cognito.userPool,
      cognitoClient: this.cognito.userPoolClient,
      allowedOrigins: this.cognito.allowedOrigins,
      apiAccessLogGroup: this.observability.apiAccessLogGroup,
    });

    // Thresholds are parameters (env defaults + CDK context).
    this.abuseLimits = resolveAbuseLimits(this.config.env, (key) => this.node.tryGetContext(key));
    const wafAlarmTopicArn = this.node.tryGetContext("alarmTopicArn") as string | undefined;
    this.edgeWaf = new EdgeWafConstruct(this, "EdgeWaf", {
      config: this.config,
      limits: this.abuseLimits,
      ...(typeof wafAlarmTopicArn === "string" ? { alarmTopicArn: wafAlarmTopicArn } : {}),
    });

    this.embedProxy = new EmbedProxyConstruct(this, "EmbedProxy", {
      config: this.config,
      resolverApiUrl: this.api.url,
      resolverRoute: this.api.resolveEmbedRoute,
      resolverRegion: this.region,
      // Only the SafeBrowse SPA origins may frame the session.
      frameAncestors: this.cognito.allowedOrigins,
      webAclArn: this.edgeWaf.webAclArn,
      ...(this.observability.edgeAccessLogGroup !== undefined
        ? { accessLogGroup: this.observability.edgeAccessLogGroup }
        : {}),
    });

    this.microVmAccess = new MicroVmAccessConstruct(this, "MicroVmAccess", {
      config: this.config,
      createSessionFn: this.controlPlane.createSessionFn,
      deleteSessionFn: this.controlPlane.deleteSessionFn,
      resolveEmbedTokenFn: this.controlPlane.resolveEmbedTokenFn,
    });

    // Resolver concurrency cap + abuse alarms (IaC only).
    const alarmTopicArn = this.node.tryGetContext("alarmTopicArn") as string | undefined;
    this.resolverProtection = new ResolverProtectionConstruct(this, "ResolverProtection", {
      config: this.config,
      limits: this.abuseLimits,
      resolverFn: this.controlPlane.resolveEmbedTokenFn,
      httpApi: this.api.httpApi,
      ...(this.observability.apiAccessLogGroup !== undefined
        ? { apiAccessLogGroup: this.observability.apiAccessLogGroup }
        : {}),
      ...(typeof alarmTopicArn === "string" ? { alarmTopicArn } : {}),
    });
  }
}
