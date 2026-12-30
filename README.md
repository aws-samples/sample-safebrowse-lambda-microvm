# SafeBrowse

**English** | [简体中文](README.zh-CN.md)

**SafeBrowse** is a showcase MVP for [AWS Lambda MicroVMs](https://docs.aws.amazon.com/lambda/latest/dg/lambda-microvm.html): a serverless control plane that launches isolated **LinuxServer Chromium** sessions per user. It is **not** production-grade remote browser isolation (RBI) or a security product — it demonstrates how Amplify, Cognito, API Gateway, DynamoDB, CloudFront, and Lambda@Edge can orchestrate short-lived MicroVM browsers.

> **Important:** This is sample code, for non-production usage. You should work with your security and legal teams to meet your organizational security, regulatory and compliance requirements before deployment. See [THREAT_MODEL.md](THREAT_MODEL.md) for the threats considered and their mitigations.

## What is RBI

**RBI (Remote Browser Isolation)** is a security technique in which web pages are not executed in the user's local browser. Pages are loaded and rendered in a remote isolated environment (a container or virtual machine); the user receives only a rendered stream or sanitized content and sends keyboard and mouse input back. Malicious scripts, exploits, and downloads stay inside the remote environment, which is destroyed when the session ends, so they never reach the user's device or internal network.

### What SafeBrowse provides and what you must build

Lambda MicroVM supplies the isolation boundary only. The security controls that define an RBI product are not provided by AWS and are not implemented in this repository; if you need them, you build them yourself.

| Capability | Status | Provided by |
| --- | --- | --- |
| VM-level isolation per session | Provided | Lambda MicroVM (one MicroVM per session) |
| Disposable sessions | Provided | Terminate in the dashboard; 1-hour absolute lifetime enforced by Lambda MicroVM (`maximumDurationInSeconds`). Idle handling is the MicroVM idle policy, not a security timeout: after 900 s without inbound requests the MicroVM is suspended and resumes automatically on the next request; after 300 s suspended it is terminated. The control plane does not track user input |
| User authentication | Provided | Cognito OAuth + API Gateway JWT authorizer |
| Session access control | Provided | Short-lived embed token; Lambda@Edge injects the MicroVM auth header server-side |
| Edge rate limiting | Provided | AWS WAF rate-based rules on the embed proxy |
| Control-plane audit log | Provided | CloudWatch Logs group `/safebrowse/<env>/audit`: session created, connected (once per embed-token exchange), terminated (user Terminate, or expiry clean-up when the user next hits the session cap) and failure events, each with the user ID. MicroVM suspend / terminate performed by the service itself is not recorded |
| URL / category filtering, allow and block lists | **Not implemented** | Build yourself (for example a forward proxy or Chromium policies) |
| Download control, file sanitization (CDR), malware scanning | **Not implemented** | Build yourself |
| Upload, clipboard, and print controls (DLP) | **Not implemented** | Build yourself; the LinuxServer Chromium defaults are unchanged |
| Watermarking, session recording, in-browser activity audit | **Not implemented** | Build yourself |
| Egress network policy for the browser | **Not implemented** | Build yourself |
| Per-user / per-group browsing policies | **Not implemented** | Build yourself |
| Browser hardening and patch cadence | **Not implemented** | Your responsibility: rebuild the image when the pinned Chromium base is updated |

## What it does

1. Sign in with **Cognito OAuth**
2. Pick a **launch region**
3. **Launch Session** — control plane provisions a MicroVM with Chromium
4. **View in App** — embedded Chromium UI in the SPA via CloudFront embed proxy
5. **Terminate** when finished

## Screenshots

| Sessions dashboard | Active session | Embedded Chromium viewer |
| --- | --- | --- |
| ![Sessions dashboard](docs/screenshots/dashboard.png) | ![Active session with View in App](docs/screenshots/active-session.png) | ![Embedded Chromium via CloudFront proxy](docs/screenshots/embedded-viewer.png) |

## Architecture

![SafeBrowse architecture](docs/diagrams/architecture-en.png)

- **Control plane (`us-east-1`):** Amplify-hosted SPA, Cognito, API Gateway HTTP API with a JWT authorizer, control-plane Lambdas, a DynamoDB session table, and SSM Parameter Store SecureString HMAC signing keys.
- **Embed proxy:** CloudFront with Lambda@Edge, protected by an AWS WAF web ACL (rate-based rules).
- **Session runtime:** one Lambda MicroVM per session, launched in the region the user selects, serving LinuxServer Chromium on port 3000.
- **Observability:** audit log group, API Gateway access logs (`/safebrowse/<env>/api-access`) and CloudFront standard (v2) access logs (`/safebrowse/<env>/cloudfront-access`) in both `dev` and `prod`, plus WAF / API / resolver alarms. CloudFront logs omit the URI path, query string, Referer and Cookie fields because they can carry an embed token or the viewer cookie. Alarm actions go to SNS only when `-c alarmTopicArn=<arn>` is set.

The embed proxy exists because browsers cannot attach `X-aws-proxy-auth` to arbitrary origins. Lambda@Edge resolves a short-lived embed token and injects the required MicroVM headers server-side.

## Repository layout

```text
safebrowse/
├── packages/
│   ├── web-ui/          # React SPA (Amplify-hosted)
│   ├── control-plane/   # Session lifecycle + embed token logic
│   ├── infra/           # AWS CDK stack (Cognito, API, DynamoDB, embed proxy)
│   └── shared/          # Types, regions, protocol constants
├── microvm-image/       # LinuxServer Chromium Dockerfile + launch config
├── docs/                # Architecture notes, diagrams, screenshots
├── scripts/             # Local Chromium health checks
├── docker-compose.yml   # Local LinuxServer Chromium for image validation
└── amplify.yml          # Amplify build spec (appRoot: packages/web-ui)
```

## Local development

### Prerequisites

- Node.js 20+
- Docker (for local Chromium image validation)

### Install and build

```bash
npm install
npm run build
npm test
```

### Web UI (Vite)

```bash
# Copy and fill packages/web-ui/.env.example for a deployed dev backend
npm run dev --workspace=@safebrowse/web-ui
```

Open `http://localhost:5173`. The Cognito app client and the API CORS origins trust `http://localhost:5173` only when the `dev` stack is deployed with `-c allowLocalhostOrigin=true` (off by default; ignored in `prod`).

### Local Chromium smoke test

Validate the same image the MicroVM uses:

```bash
npm run chromium:start
npm run chromium:health
```

See [docs/local-linuxserver-chromium.md](docs/local-linuxserver-chromium.md).

## Deployment

### Control plane (CDK)

From `packages/infra`, with credentials for the target account:

```bash
aws sts get-caller-identity --query Account --output text  # confirm the target account

# Required context: the MicroVM image ARN (or digest) and the Amplify app host name.
npm run synth -- -c env=dev -c microvmImageRef=arn:aws:lambda:us-east-1:<account>:microvm-image:<name> -c amplifyAppDomain=main.<app-id>.amplifyapp.com
npm run deploy -- -c env=dev -c microvmImageRef=<same> -c amplifyAppDomain=<same>
```

`amplifyAppDomain` is required: Cognito callback URLs, API CORS origins and the embed proxy `frame-ancestors` are derived from it, and synth fails if it is missing or not a bare host name. Create the Amplify app first (without a build) to get its `main.<app-id>.amplifyapp.com` domain.

Optional context flags: `-c account=<id>` (otherwise taken from the CLI
credentials), `-c cognitoDomainPrefix=<prefix>` (Cognito domain prefixes are global; the default appends a hash of the account and Region to `safebrowse-<env>`), `-c allowSelfSignUp=true` (Cognito self sign-up is off by
default).

Stack name: `safebrowse-dev`. Capture outputs (`SessionApiUrl`, `EmbedProxyUrl`, Cognito IDs) for the web UI env vars.

### Web UI (Amplify)

Connect the repo to Amplify with `amplify.yml` (`appRoot: packages/web-ui`). Set build-time variables from stack outputs — see `packages/web-ui/.env.example`:

- `VITE_COGNITO_USER_POOL_ID`
- `VITE_COGNITO_CLIENT_ID`
- `VITE_COGNITO_DOMAIN`
- `VITE_API_ENDPOINT`
- `VITE_EMBED_ENDPOINT`

Security response headers (HSTS, `nosniff`, `X-Frame-Options`, CSP with `frame-ancestors 'none'`) are served by Amplify from the repo-root `customHttp.yml`. At build time `vite.config.ts` also injects a `<meta>` CSP that pins `connect-src`/`frame-src` to the exact `VITE_API_ENDPOINT`, `VITE_COGNITO_DOMAIN` and `VITE_EMBED_ENDPOINT` origins; a malformed or non-https value fails the build. `amplify.yml` sets `SAFEBROWSE_REQUIRE_CSP_META=1`, so an Amplify build without those three `VITE_*` variables fails instead of shipping only the wildcard header policy. If you put the API, Cognito or embed proxy behind a custom domain, add it to `HEADER_CSP` in `packages/web-ui/src/security/csp.ts` and `customHttp.yml`.

### MicroVM image

Build and publish the LinuxServer Chromium artifact, then pin the digest in `microvm-image/run-microvm.launch.json`:

```bash
UPLOAD=1 ./microvm-image/build-artifact.sh
./microvm-image/deploy-microvm-image.sh
```

`deploy-microvm-image.sh` updates an existing image. It reads `IMAGE_ARN`, `BUILD_ROLE_ARN` and `S3_URI` (required) and `AWS_REGION` (default `us-east-1`, must match the Region in `IMAGE_ARN`); `BASE_IMAGE_ARN` and `EGRESS_CONNECTOR_ARN` default to the AWS-managed base image and `INTERNET_EGRESS` connector in that Region. For the first deployment, call `CreateMicrovmImage` once with the same base image, build role, code artifact, egress connector, resources and environment variables, then pass the resulting image ARN as `-c microvmImageRef=<arn>`.

Details: [microvm-image/README.md](microvm-image/README.md).

## Testing

```bash
npm test                    # shared, control-plane, Lambda adapters, MicroVM image checks
npm run test:all            # the above plus CDK template assertions and web UI tests
npm run typecheck           # TypeScript project references (shared, control-plane)
npm run nag --workspace=@safebrowse/infra -- dev   # cdk-nag AwsSolutions check (also: prod)
npm audit
```

Manual happy path:

1. Sign in on the hosted or local SPA
2. Launch a session in `us-east-1`
3. Wait for **ACTIVE**, click **View in App**
4. Confirm Chromium loads in the iframe
5. Terminate the session

For MicroVM debugging, validate direct MicroVM launch and logs before exercising the control-plane API.

## Cleanup

1. **Sessions:** use **Terminate** in the dashboard or `DELETE /sessions/:id`. A MicroVM is also terminated by the service when it reaches its 1-hour maximum duration.
2. **Local Chromium:** `npm run chromium:down`
3. **CDK stack:** from `packages/infra`, with the same context used to deploy:

   ```bash
   npx cdk destroy SafeBrowse-dev -c env=dev -c account=<account-id> \
     -c microvmImageRef=<image ARN> -c amplifyAppDomain=main.<app-id>.amplifyapp.com
   ```

   The Lambda@Edge function is replicated to edge Regions. If the stack deletion fails on the edge function, wait until CloudFront has removed the replicas (this can take a few hours after the distribution is deleted) and run `cdk destroy` again.

   In `dev` every stack resource is deleted. In `prod` these resources are retained and must be deleted manually: the DynamoDB session table, the Cognito user pool, the `/safebrowse/prod/*` and `/aws/lambda/safebrowse-prod-*` log groups, and the two SSM signing-key parameters under `/safebrowse/prod/`.
4. **Resources created outside the stack:** delete them yourself.
   - The Amplify app (Amplify console, or `aws amplify delete-app --app-id <id>`).
   - The MicroVM image (`aws lambda-microvms delete-microvm-image --image-identifier <arn>`) and the code artifact in your S3 bucket (`s3://<your-bucket>/microvm-app.zip`).
   - The image build role, if you created one for `CreateMicrovmImage`.
   - Lambda@Edge replica log groups (`/aws/lambda/us-east-1.<function-name>`) in each Region where the proxy served requests.
   - Any MicroVM still running in a launch Region (Lambda MicroVM console).

**Cost:** while deployed, the stack bills for the AWS WAF web ACL and its rules (monthly, even without traffic), CloudWatch Logs ingestion and storage for the log groups above, CloudFront requests and data transfer, and each running MicroVM. DynamoDB on-demand, API Gateway and Lambda bill per request. Destroy the stack and the external resources when you are done.

## Limitations and known risks

This is an **MVP showcase**, not hardened RBI:

- **No production security guarantees** — session tokens, embed URLs, and MicroVM endpoints are demonstration-grade controls.
- **Per-user session cap** — max 5 concurrent non-terminal sessions (`PER_USER_SESSION_CAP`). Sessions that pass their 1-hour expiry without a Terminate are released when the user next hits the cap: the create request marks them `TERMINATED` (reason `session-TTL-expiry`) and frees their slots, so an expired session never locks a user out.
- **Session lifetime** — 1-hour absolute lifetime. There is no control-plane idle timeout: the MicroVM idle policy suspends an idle MicroVM after 900 s without inbound requests (it resumes on the next request) and terminates it after 300 s suspended. A suspended session can be resumed by anyone holding its viewer cookie until it is terminated.
- **Embed proxy trust boundary** — anyone with a valid embed URL during its lifetime could load that session until expiry.
- **Regional MicroVM availability** — launches depend on Lambda MicroVM service and pinned image ARNs per region.

## Authentication hardening (MFA and threat protection)

The Cognito user pool in this sample does not require MFA and does not enable threat protection (the cdk-nag findings `AwsSolutions-COG2` and `AwsSolutions-COG8` are acknowledged for that reason in `packages/infra/lib/nag-suppressions.ts`). Under the [AWS shared responsibility model](https://aws.amazon.com/compliance/shared-responsibility-model/), configuring user authentication is the deployer's responsibility. We recommend that deployers enable MFA in Cognito; whether MFA is enabled is decided and owned by the deployer's identity configuration, not by this sample. Before any non-sample use:

- **Require MFA:** set `mfa: Mfa.REQUIRED` and `mfaSecondFactor: { otp: true, sms: false }` on the `UserPool` in `packages/infra/lib/cognito-construct.ts`. See [Adding MFA to a user pool](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-mfa.html).
- **Enable threat protection:** select the Plus feature plan (`featurePlan: FeaturePlan.PLUS`) and set `standardThreatProtectionMode: StandardThreatProtectionMode.FULL_FUNCTION`. The Plus plan is a paid feature plan; see [Amazon Cognito pricing](https://aws.amazon.com/cognito/pricing/). See [Advanced security with threat protection](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pool-settings-threat-protection.html).

## Security

See [CONTRIBUTING](CONTRIBUTING.md#security-issue-notifications) for more information.

## License

This library is licensed under the MIT-0 License. See the [LICENSE](LICENSE) file.

Third-party components bundled into the web UI build keep their own licenses. Notably, the Inter font (`@fontsource/inter`) is licensed under the SIL Open Font License 1.1 (OFL-1.1); its font files ship in the SPA build output.
