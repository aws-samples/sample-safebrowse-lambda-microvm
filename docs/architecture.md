# SafeBrowse architecture

**English** | [简体中文](architecture.zh-CN.md)

SafeBrowse is a **Lambda MicroVM showcase MVP**, not production-grade remote browser isolation (RBI). It launches per-user LinuxServer Chromium sessions on AWS Lambda MicroVMs behind a serverless control plane.

## Control plane architecture

![SafeBrowse control plane architecture](diagrams/architecture-en.png)

## Request flow

1. The user signs in through the **Cognito Hosted UI** (OAuth from the Amplify SPA).
2. The user picks a **launch region** and calls `POST /sessions`.
3. Control-plane Lambdas create a DynamoDB record, call **RunMicrovm** in the selected region, and mint MicroVM auth material.
4. The dashboard shows session status. When the session is **ACTIVE**, **View in App** opens `/sessions/:sessionId/view`.
5. The viewer requests a short-lived **embed token** from the Session API, then loads a SafeBrowse-owned CloudFront URL in an iframe.
6. **Lambda@Edge** resolves the embed token server-side, rewrites the origin to the session MicroVM, and injects `X-aws-proxy-auth` and `X-aws-proxy-port: 3000`.
7. The user works with Chromium inside the iframe. **Terminate** calls `DELETE /sessions/:id`.

## Components

| Component | AWS service | Role |
| --- | --- | --- |
| Web UI | AWS Amplify Hosting | React SPA; security headers from `customHttp.yml` |
| Identity | Amazon Cognito | Hosted UI / OAuth; self sign-up off by default |
| Session API | Amazon API Gateway (HTTP API) | JWT authorizer backed by the Cognito user pool |
| Control plane | AWS Lambda | create / get / list / delete session, create / resolve embed token |
| Session store | Amazon DynamoDB | Session records and lifecycle state |
| Signing keys | AWS Systems Manager Parameter Store | Two SecureString HMAC keys: session token and embed token |
| Embed proxy | Amazon CloudFront + Lambda@Edge | Token exchange, origin rewrite, header injection |
| Edge protection | AWS WAF | CLOUDFRONT-scope web ACL with rate-based rules |
| Session runtime | AWS Lambda MicroVM | One MicroVM per session running LinuxServer Chromium on port 3000 |
| Observability | Amazon CloudWatch, Amazon SNS | Audit log group, WAF / API / resolver alarms; SNS actions only when `alarmTopicArn` is set |

The CDK stack `safebrowse-{env}` provisions all of the above except the MicroVM image. There is **no** ECS, ALB, NAT gateway, or VPC for session access. The control plane, WAF web ACL, and Lambda@Edge functions are deployed in `us-east-1`; MicroVMs launch in the region the user selects.

## Session access model

Browsers cannot set custom headers on iframe or top-level navigation to arbitrary origins, so a raw MicroVM URL cannot be opened directly. SafeBrowse uses a serverless embed proxy instead:

- The SPA never exposes raw MicroVM auth headers to JavaScript.
- The iframe only loads opaque embed URLs on the CloudFront distribution.
- Lambda@Edge resolves the token and injects headers at the edge.
- Only the SafeBrowse SPA origins may frame the session (`frame-ancestors`).

## MicroVM browser image

- Base: `lscr.io/linuxserver/chromium`, pinned by digest (linux/arm64)
- MicroVM access port: **3000** (HTTP Chromium UI behind the AWS HTTPS endpoint)
- Local validation HTTPS port: **3001** (Docker / compose only)
- Required env: `PUID=1000`, `PGID=1000`
- Optional env: `TZ` (omitted in the launch config)

Details: [microvm-image/README.md](../microvm-image/README.md).

## Infrastructure code

See [packages/infra/README.md](../packages/infra/README.md) for synth and deploy commands.
