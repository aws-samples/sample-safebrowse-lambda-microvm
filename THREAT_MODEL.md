# SafeBrowse threat model

This document covers the AWS resources that the SafeBrowse CDK stack provisions and the MicroVM browser image. SafeBrowse is sample code for non-production use; see [README.md](README.md) for what it does and does not provide.

## Scope

| In scope | Out of scope |
| --- | --- |
| Amplify-hosted SPA, Cognito user pool, API Gateway HTTP API, control-plane Lambdas, DynamoDB session table, SSM Parameter Store signing keys | Content filtering, DLP, malware scanning and other RBI policy controls (not implemented; see README) |
| CloudFront embed proxy, Lambda@Edge, AWS WAF web ACL | The security of websites users browse inside Chromium |
| Per-session Lambda MicroVM running LinuxServer Chromium | The deployer's AWS account baseline (CloudTrail, GuardDuty, SCPs, IAM Identity Center) |
| CloudWatch log groups and alarms | Custom domains and certificates added by the deployer |

## Assets

| Asset | Where it lives | Impact if compromised |
| --- | --- | --- |
| User identity (Cognito tokens) | Browser memory / Cognito | Attacker acts as the user in the control plane |
| Session token and embed token HMAC keys | SSM Parameter Store SecureString (generated at deploy time) | Forged session or embed tokens |
| MicroVM auth token (`X-aws-proxy-auth`) | Minted per session by the control plane; injected by Lambda@Edge | Direct access to one user's browser session |
| Session records | DynamoDB (1-hour absolute TTL) | Session hijack or denial of service |
| Browser session state (cookies, page content) | Inside the session MicroVM | Exposure of the user's browsing data |
| Audit log | CloudWatch Logs `/safebrowse/{env}/audit` | Loss of accountability |

## Trust boundaries

1. **User browser to AWS edge** (Amplify, Cognito Hosted UI, CloudFront): untrusted internet clients.
2. **SPA to Session API**: requests carry a Cognito JWT, verified by the API Gateway JWT authorizer.
3. **Lambda@Edge to Session API resolver route**: IAM-authorized (SigV4) call; only the edge role may invoke `POST /internal/embed-resolve`.
4. **Control plane to Lambda MicroVM APIs**: IAM roles scoped to the `microvm:*` actions each function needs.
5. **Edge proxy to MicroVM endpoint**: every request carries a MicroVM auth token scoped to one MicroVM, port 3000, and an expiry.
6. **Inside the MicroVM**: untrusted web content runs in Chromium, isolated from other sessions by the MicroVM boundary.

## Threats and mitigations

STRIDE category in brackets: S spoofing, T tampering, R repudiation, I information disclosure, D denial of service, E elevation of privilege.

| # | Threat | Mitigations in this sample | Residual risk / deployer action |
| --- | --- | --- | --- |
| T1 | [S] Anonymous caller uses the Session API | API Gateway JWT authorizer backed by the Cognito user pool on every session route; Cognito self sign-up is off by default | MFA and threat protection are not enabled; see README "Authentication hardening" |
| T2 | [E] A user reads or deletes another user's session | Control plane checks the caller's `sub` against the session owner before every get / delete / embed-token operation | None known |
| T3 | [S] Forged session or embed token | Tokens are HMAC-signed with two independent keys stored as SSM SecureString parameters; key material is generated at deploy time and never appears in source or templates. Each token type also carries its own signed `typ` and `aud` claims, which validation checks exactly, so one type is never accepted as the other even if the keys were the same | No automated rotation. Redeploying does not rotate a key, and deleting the parameter before a redeploy breaks signing: (1) the signing-key custom resource has only the fixed `ParameterName` property, so CloudFormation sends no Update on redeploy (and the Update handler is a no-op); (2) a deleted parameter is not recreated, so every new cold start of a function that reads it fails; (3) even a forced Create reuses an existing parameter value instead of generating a new one. To rotate: overwrite the value in place with `aws ssm put-parameter --name /safebrowse/<env>/session-token-signing-key --type SecureString --overwrite --value "$(openssl rand -hex 32)"` (same for `/safebrowse/<env>/embed-token-signing-key`; the parameters use the default AWS managed key, so no `--key-id`). Then force a cold start of every function that reads the key, because each execution environment caches it: `safebrowse-<env>-create-session` (session key), `safebrowse-<env>-create-embed-token` and `safebrowse-<env>-resolve-embed-token` (embed key). These functions are invoked unqualified ($LATEST) with no alias, provisioned concurrency or SnapStart; updating their configuration (for example adding an environment variable with `aws lambda update-function-configuration`, passing all existing variables because `--environment` replaces the whole set) should make Lambda start new execution environments, but this needs verification in dev. An environment variable added this way is an out-of-band change: the stack reports drift for that function, and a later deployment that updates the function applies the template's variable set and removes it (one more cold start, no security impact). What rotation affects: the embed key is the only key with an access-control effect. It signs embed tokens in `create-embed-token` and verifies them in `resolve-embed-token`, so after rotation unexpired embed tokens signed with the old key (5-minute lifetime) are rejected. The session key only signs session tokens in `create-session`; these tokens are currently issued but no route validates them (all session routes use the Cognito JWT authorizer), so rotating the session key has no access-control effect. No other signature depends on either key: viewer cookies are random values stored as SHA-256 hashes, and the Lambda@Edge call to `resolve-embed-token` is SigV4-signed with the Edge role's IAM credentials, so existing viewer grants survive rotation |
| T4 | [S] Replay of a leaked embed URL | Embed tokens live 5 minutes and can be exchanged once (DynamoDB conditional write on the token ID); the exchange returns a random viewer secret stored only as a SHA-256 hash | Anyone holding a valid viewer cookie can load the session until it expires (documented in README). Each Lambda@Edge instance caches a successful viewer-cookie resolution for up to 30 seconds (never past the session expiry) and does not re-check the session during that time, so after a session is deleted an instance that already cached it can keep forwarding that viewer's requests for up to 30 seconds |
| T5 | [I] MicroVM auth header exposed to browser JavaScript | The SPA never receives the MicroVM token; Lambda@Edge injects `X-aws-proxy-auth` server-side. The viewer cookie uses the `__Host-` prefix with `Secure; HttpOnly; SameSite=None; Partitioned` | None known |
| T6 | [I] Direct access to a MicroVM endpoint | Each MicroVM auth token is scoped to one MicroVM, port 3000 only, and expires after 15 minutes | None known |
| T7 | [E] Lambda@Edge abused to call other API routes | The edge role may only `execute-api:Invoke` `POST /internal/embed-resolve`; the resolver route is IAM-authorized | None known; the resolver has no unauthenticated route |
| T8 | [T] Clickjacking or framing of the session by another site | Embed proxy sets `frame-ancestors` to the SafeBrowse SPA origins only, and HSTS, `nosniff` and `Referrer-Policy: no-referrer` through a CloudFront response headers policy; the SPA sets `frame-ancestors 'none'`, HSTS, `nosniff` and a build-time CSP | Update the CSP allow-list when adding custom domains |
| T9 | [D] Request floods against the embed proxy or resolver | AWS WAF rate-based rules (per IP, `/embed/` per IP, global unauthenticated), reserved concurrency on the resolver, CloudWatch alarms on WAF blocks, API 4xx/5xx and resolver throttles | Alarms notify only when `alarmTopicArn` is set; tune thresholds in `config/abuse-limits.ts` |
| T10 | [D] One user exhausts MicroVM capacity | Per-user cap of 5 concurrent sessions; slots of sessions that expired without a Terminate are released on the next create at the cap; a slot is released only after the session's MicroVM is terminated (a failed provisioning terminates its VM first, and a failed TerminateMicrovm on delete keeps the slot); 1-hour MicroVM maximum duration; MicroVM idle policy suspends after 900 s without inbound requests and terminates after 300 s suspended | There is no control-plane idle timeout. Account-level MicroVM quotas still apply |
| T11 | [E] Malicious web content escapes the browser | Each session runs in its own Lambda MicroVM; the MicroVM is terminated with the session and never reused | Keep the pinned Chromium base image patched (rebuild on new LinuxServer releases) |
| T12 | [E] Over-privileged Lambda roles | One role per function with least-privilege grants; all `microvm:*` actions are confined to `MicroVmAccessConstruct`; `kms:Decrypt` limited to this account's keys via SSM. cdk-nag AwsSolutions findings are acknowledged with reasons in `packages/infra/lib/nag-suppressions.ts` | Review acknowledgements when changing IAM |
| T13 | [T] Supply-chain tampering with dependencies or images | Dependencies pinned to exact versions with `package-lock.json`; `npm audit` reports no moderate, high or critical findings (the remaining low-severity `minimatch` advisory is in a copy bundled inside `aws-cdk-lib`, used only at synth time, with no fixed `aws-cdk-lib` release yet); the Chromium base image is pinned by digest; MicroVM image reference must be a digest or image ARN (synth-time guard) | Re-run `npm audit` and rebuild the image regularly |
| T14 | [R] Actions cannot be attributed | Control-plane Lambdas write session created, connected (each embed-token exchange), terminated (user Terminate or expiry clean-up) and failure events with the user ID to `/safebrowse/{env}/audit`; if that log group cannot be written, the entries and an `audit-failure` line go to the function's own log group. API Gateway and CloudFront access logs are enabled in dev and prod | MicroVM terminations performed by the service (idle policy, maximum duration) are not in the audit log. Enable CloudTrail in the deployer account |
| T15 | [I] Secrets committed to the repository | No credentials or account IDs in source; signing keys generated at deploy time; repository scanned with gitleaks / semgrep / checkov | Keep secrets out of `.env` files committed by deployers |

## Known limitations

- SafeBrowse is not a production RBI product. URL filtering, download and upload controls, clipboard and print controls, and session recording are not implemented.
- The embed proxy uses the default `*.cloudfront.net` certificate, so a minimum viewer TLS policy cannot be set. Use a custom domain with `TLSv1.2_2021` in production.
- CSP exception for proxied MicroVM content: the LinuxServer Chromium web UI (nginx on port 3000, image pinned by digest) sends no `Content-Security-Policy` header, so the embed proxy keeps any upstream CSP but in practice serves only `frame-ancestors`, with no `script-src`. This is accepted for the sample because the web pages the user browses execute inside the MicroVM's Chromium, not on the proxy origin in the user's browser; the proxy origin (`*.cloudfront.net`) differs from the SPA origin; the UI scripts come from the fixed third-party image, not from user input; and the viewer cookie is `HttpOnly`. The UI page uses inline scripts, so a `script-src` would need the hashes the pinned UI actually needs; re-check this when the image is updated.
- The Chromium container starts as root because the LinuxServer s6-overlay init requires it; Chromium itself runs as the unprivileged PUID/PGID 1000 user inside the isolated MicroVM.
