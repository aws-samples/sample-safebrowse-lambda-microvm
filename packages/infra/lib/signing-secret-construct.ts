// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * `SigningSecretConstruct` — provisions an SSM Parameter Store SecureString
 * parameter that holds the `Session_Token` signing key.
 *
 * Replaces the previous Secrets Manager secret to eliminate the $0.40/month
 * per-secret cost. SSM Parameter Store standard parameters are free.
 *
 * Design intent:
 *   - The signing key material is generated at deploy time via a CDK Custom
 *     Resource (Lambda-backed) that creates or retains the parameter value.
 *     The plaintext value exists in no source file and no synthesized template.
 *   - The parameter name is env-qualified so a `dev` parameter can never
 *     collide with a `prod` parameter in one account.
 *   - The construct exposes the `parameterName` for env-var injection and
 *     grants `ssm:GetParameter` (with decryption) for IAM. The resolved
 *     parameter *value* is never read at synth time.
 */

import { ArnFormat, CustomResource, Duration, RemovalPolicy, Stack } from "aws-cdk-lib";
import { PolicyStatement } from "aws-cdk-lib/aws-iam";
import { Runtime } from "aws-cdk-lib/aws-lambda";
import { Provider } from "aws-cdk-lib/custom-resources";
import { CfnFunction, Function as LambdaFunction, Code } from "aws-cdk-lib/aws-lambda";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import { Construct } from "constructs";

import type { IStringParameter } from "aws-cdk-lib/aws-ssm";
import type { EnvConfig } from "../config/env.js";

/** Props for {@link SigningSecretConstruct}. */
export interface SigningSecretConstructProps {
  /** Resolved per-environment configuration (naming qualifier + removal policy). */
  readonly config: EnvConfig;
  /**
   * Key name under `/safebrowse/<env>/`. Defaults to the original
   * `session-token-signing-key`; embed tokens use a separate key so the two
   * token types can't be forged with one compromised function's key.
   */
  readonly keyName?: string;
}

const DEFAULT_KEY_NAME = "session-token-signing-key";

/**
 * Provisions the signing secret as an SSM Parameter Store SecureString
 * for a single deployment environment.
 *
 * A Custom Resource generates the random secret value on first deploy.
 * On subsequent deploys it retains the existing value (no-op).
 */
export class SigningSecretConstruct extends Construct {
  /**
   * The SSM parameter name holding the signing key. Used for env-var injection
   * and IAM grants.
   */
  readonly parameterName: string;

  /**
   * The SSM parameter construct — use for `grantRead` IAM grants.
   */
  readonly parameter: IStringParameter;

  constructor(scope: Construct, id: string, props: SigningSecretConstructProps) {
    super(scope, id);

    const { config } = props;

    // Env-qualified parameter name so dev/prod never collide.
    const keyName = props.keyName ?? DEFAULT_KEY_NAME;
    this.parameterName = `/safebrowse/${config.env}/${keyName}`;
    const fnSuffix = keyName === DEFAULT_KEY_NAME ? "secret-gen" : `${keyName.replace(/-signing-key$/, "")}-secret-gen`;

    // Custom Resource Lambda that generates and stores the secret value in SSM
    // on initial creation, and does nothing on subsequent updates/deletes.
    const onEventHandler = new LambdaFunction(this, "SecretGenFn", {
      functionName: `safebrowse-${config.env}-${fnSuffix}`,
      runtime: Runtime.NODEJS_24_X,
      handler: "index.handler",
      timeout: Duration.seconds(30),
      code: Code.fromInline(`
const { SSMClient, PutParameterCommand, GetParameterCommand, DeleteParameterCommand } = require("@aws-sdk/client-ssm");
const crypto = require("crypto");

const ssm = new SSMClient({});

exports.handler = async (event) => {
  const paramName = event.ResourceProperties.ParameterName;

  if (event.RequestType === "Create") {
    // Check if parameter already exists (e.g., from a previous stack that was deleted)
    let existing;
    try {
      existing = await ssm.send(new GetParameterCommand({ Name: paramName, WithDecryption: true }));
    } catch (e) {
      if (e.name !== "ParameterNotFound") throw e;
    }
    if (existing !== undefined) {
      // Already exists: reuse it only if it looks like a key this handler
      // generated (SecureString, 64 hex chars). Otherwise fail the deploy
      // rather than sign tokens with a weak or plaintext value.
      const p = existing.Parameter || {};
      if (p.Type !== "SecureString" || !/^[0-9a-f]{64}$/.test(String(p.Value || ""))) {
        throw new Error("Existing parameter " + paramName + " is not a 64-hex SecureString; refusing to reuse it");
      }
      return { PhysicalResourceId: paramName };
    }

    // Generate a new 64-char hex secret
    const secret = crypto.randomBytes(32).toString("hex");
    await ssm.send(new PutParameterCommand({
      Name: paramName,
      Value: secret,
      Type: "SecureString",
      Description: "SafeBrowse session token signing key (auto-generated)",
    }));
    return { PhysicalResourceId: paramName };
  }

  if (event.RequestType === "Update") {
    // No-op: never overwrite an existing signing key
    return { PhysicalResourceId: paramName };
  }

  if (event.RequestType === "Delete") {
    if ("${config.dataRemovalPolicy}" === "${RemovalPolicy.DESTROY}") {
      try {
        await ssm.send(new DeleteParameterCommand({ Name: paramName }));
      } catch (e) {
        if (e.name !== "ParameterNotFound") throw e;
      }
    }
    return { PhysicalResourceId: paramName };
  }

  return { PhysicalResourceId: paramName };
};
`),
    });

    // Grant the Custom Resource Lambda permission to manage the SSM parameter
    onEventHandler.addToRolePolicy(
      new PolicyStatement({
        actions: [
          "ssm:PutParameter",
          "ssm:GetParameter",
          "ssm:DeleteParameter",
        ],
        // This stack's region/account only (was arn:aws:ssm:*:*:...).
        resources: [
          Stack.of(this).formatArn({
            service: "ssm",
            resource: "parameter",
            resourceName: this.parameterName.replace(/^\//, ""),
            arnFormat: ArnFormat.SLASH_RESOURCE_NAME,
          }),
        ],
      }),
    );

    const provider = new Provider(this, "SecretGenProvider", {
      onEventHandler,
    });
    // The provider framework function has no runtime prop and follows the
    // CDK "latest Node.js" regional fact, which moves with aws-cdk-lib
    // upgrades. Pin it to the project runtime so upgrades do not change it.
    const frameworkFn = provider.node.findChild("framework-onEvent").node.defaultChild as CfnFunction;
    frameworkFn.runtime = Runtime.NODEJS_24_X.name;

    new CustomResource(this, "SecretGenCR", {
      serviceToken: provider.serviceToken,
      properties: {
        ParameterName: this.parameterName,
      },
    });

    // Import the parameter by name so we can grant read access.
    // The parameter is created by the Custom Resource, so we import it as an
    // existing SecureString parameter.
    this.parameter = StringParameter.fromSecureStringParameterAttributes(
      this,
      "SigningParam",
      {
        parameterName: this.parameterName,
      },
    );
  }
}
