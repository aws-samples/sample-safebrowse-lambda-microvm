# @safebrowse/infra

**English** | [简体中文](README.zh-CN.md)

AWS CDK v2 (TypeScript) app that provisions the SafeBrowse control plane: the DynamoDB session table, Cognito, the HTTP Session API with a JWT authorizer, control-plane Lambdas, SSM Parameter Store signing keys, the CloudFront + Lambda@Edge embed proxy with an AWS WAF web ACL, CloudWatch log groups and alarms, and MicroVM launch/terminate permissions.

The React SPA is hosted separately on Amplify (`amplify.yml` at the repo root). Architecture: [docs/architecture.md](../../docs/architecture.md).

## Stacks

One stack per deployment environment, selected with the `env` context value:

| `env` | Construct ID | Stack name | Region |
| --- | --- | --- | --- |
| `dev` | `SafeBrowse-dev` | `safebrowse-dev` | `us-east-1` |
| `prod` | `SafeBrowse-prod` | `safebrowse-prod` | `us-east-1` |

The stack is pinned to `us-east-1` because the WAF web ACL for CloudFront must be created there. MicroVMs launch in the region the user selects at runtime.

`bin/microvm-edge-smoke.ts` defines a separate, standalone smoke stack (`safebrowse-microvm-edge-smoke`). It is not part of the SafeBrowse deployment and `cdk deploy` with the default app never creates it. It is only for a short manual check of Lambda@Edge header injection against one throwaway MicroVM: access is limited by source IP alone (`allowedViewerCidrs`, at most IPv4 /24 or IPv6 /48) and every allowed request gets the MicroVM auth header. Deploy it only in an isolated account and `cdk destroy` it right after the test.

## Prerequisites

- Node.js 20
- Run `npm install` from the repository root. This package is part of the root npm workspaces; there is no separate install step in `packages/infra`.
- A MicroVM image reference pinned by digest (see [microvm-image/README.md](../../microvm-image/README.md)).

## Commands

Run from `packages/infra`, or from the repo root with `npm run <script> --workspace packages/infra`. Every command except `test` needs `-c env=dev` or `-c env=prod`.

### Synth

```bash
npm run synth -- -c env=dev -c microvmImageRef=<image-ref> -c amplifyAppDomain=<your-app>.amplifyapp.com
npm run synth -- -c env=prod -c microvmImageRef=<image-ref> -c amplifyAppDomain=<your-app>.amplifyapp.com
```

Renders the CloudFormation template without deploying it.

### Diff

```bash
npm run diff -- -c env=dev -c microvmImageRef=<image-ref> -c amplifyAppDomain=<your-app>.amplifyapp.com
```

Shows the difference between the synthesized template and the deployed stack.

### Deploy

```bash
aws sts get-caller-identity --query Account --output text   # confirm the target account
npm run deploy -- -c env=dev -c microvmImageRef=<image-ref> -c amplifyAppDomain=<your-app>.amplifyapp.com
```

### Test

```bash
npm run test
```

Runs the Vitest suite: CDK template assertions plus unit tests for the entrypoint, config resolution, the MicroVM digest guard, and the Lambda adapters.

### cdk-nag

```bash
npm run nag -- dev
npm run nag -- prod
```

Synthesizes the stack offline with the cdk-nag `AwsSolutions` rule pack and exits non-zero on any unacknowledged finding. Accepted findings and their reasons are listed in `lib/nag-suppressions.ts`.

## Context values

| Key | Required | Description |
| --- | --- | --- |
| `env` | Yes | `dev` or `prod`. Any other value halts synth before a stack is built. |
| `microvmImageRef` | Yes, unless `microvm-image/run-microvm.launch.json` holds a real digest | MicroVM image reference pinned by digest. The committed placeholder fails the synth-time digest guard. |
| `account` | No | 12-digit target account. Defaults to the account of the current CLI credentials (`CDK_DEFAULT_ACCOUNT`). |
| `amplifyAppDomain` | Yes | Amplify app host name (for example `main.<app-id>.amplifyapp.com`), used for Cognito OAuth callback/logout URLs, API CORS origins and the embed proxy `frame-ancestors`. Synth fails if it is missing or not a bare host name. |
| `cognitoDomainPrefix` | No | Cognito Hosted UI domain prefix. Prefixes are global across AWS accounts, so the default is `safebrowse-<env>-<8-char hash of account and Region>`. |
| `allowSelfSignUp` | No | `true` enables Cognito self sign-up (off by default). |
| `allowLocalhostOrigin` | No | `true` adds `http://localhost:5173` to the dev Cognito callback/logout URLs and API CORS origins for local web-ui work. Off by default; ignored in `prod`. |
| `alarmTopicArn` | No | SNS topic ARN for WAF and resolver alarm actions. Without it, alarms are created with no actions. |

Abuse limits (WAF rate limits, resolver reserved concurrency, alarm thresholds) have per-environment defaults in `config/abuse-limits.ts` and can be overridden with context keys of the same name, for example `-c wafPerIpRateLimit=2000`.

## Stack outputs

| Output | Used for |
| --- | --- |
| `SessionApiUrl` | `VITE_API_ENDPOINT` |
| `EmbedProxyUrl` | `VITE_EMBED_ENDPOINT` |
| `UserPoolId` | `VITE_COGNITO_USER_POOL_ID` |
| `UserPoolClientId` | `VITE_COGNITO_CLIENT_ID` |
| `HostedUiDomain` | `VITE_COGNITO_DOMAIN` |
| `AmplifyAppDomain` | Reference only |

The Web UI also reads `VITE_REGION`. The full list is declared in `packages/web-ui/src/vite-env.d.ts`.

## Notes

- **`test` runs offline.** It needs no AWS credentials and asserts against templates synthesized in memory.
- **`synth` does not contact deployed resources.** It does need a target account: pass `-c account=<id>` to synthesize without credentials.
- **`diff` against an environment with no deployed stack** reports the whole stack as additions and exits successfully. This is expected the first time.
- **MicroVM isolation.** All `microvm:*` IAM actions and the image reference live only in `MicroVmAccessConstruct`. Removing that construct leaves the rest of the stack synthesizable.
