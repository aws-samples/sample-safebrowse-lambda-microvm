# microvm-image

MicroVM image packaging for SafeBrowse **LinuxServer Chromium**.

This folder holds the Dockerfile, snapshot build script, code-artifact packaging,
and `run-microvm` launch configuration for `lscr.io/linuxserver/chromium:075b0b99-ls64@sha256:6d2a8da6…` (pinned by digest)
on ports **3000** (HTTP, internal target behind the AWS HTTPS MicroVM endpoint)
and **3001** (HTTPS, local validation only).

Files:

- `Dockerfile` — canonical LinuxServer Chromium image (same as `microvm-app/Dockerfile`).
- `microvm-app/Dockerfile` — same image, packaged for Lambda MicroVM code-artifact upload.
- `build-artifact.sh` — zips the artifact Dockerfile for S3 upload.
- `deploy-microvm-image.sh` — uploads artifact and triggers `update-microvm-image` (AWS placeholders; run manually; requires IMAGE_ARN, BUILD_ROLE_ARN, S3_URI).
- `build-snapshot.sh` — builds/pushes the image and resolves the digest to pin in the launch config.
- `run-microvm.launch.json` — launch configuration the Control Plane passes to `run-microvm` per session.
- `local-validate.mjs` — local port/HTTPS checks (mirrors `scripts/chromium-health.sh`).

## Image contract

- **Base:** `lscr.io/linuxserver/chromium:075b0b99-ls64@sha256:6d2a8da6…` (pinned by digest) (linux/arm64).
- **Port 3000:** HTTP Chromium UI — same port authorized via `X-aws-proxy-port: 3000`.
- **Port 3001:** HTTPS for local validation (`curl -k https://localhost:3001/`).
- **Environment:** `PUID=1000`, `PGID=1000` (LinuxServer file ownership; `TZ` is optional and omitted).
- **Auth token scope:** allowed port **3000** only (not `allPorts`).

No custom Node.js launcher; LinuxServer Chromium only.

## How sessions reach this image

End users do **not** open the raw `.on.aws` MicroVM endpoint in a browser tab. The Amplify SPA loads `/sessions/:sessionId/view`, mints a short-lived embed token via the Session API, and embeds a CloudFront URL (`/embed/<token>/`). Lambda@Edge resolves the token and injects `X-aws-proxy-auth` plus `X-aws-proxy-port: 3000` when proxying to port **3000** on the running MicroVM.

## Build (local)

```bash
docker build -f microvm-image/Dockerfile -t safebrowse-linuxserver-chromium .
```

Or use the snapshot helper:

```bash
./microvm-image/build-snapshot.sh
```

## Run (local smoke test)

Publish the ports on the loopback interface only, as `docker-compose.yml` does. The container runs an unauthenticated browser UI, so it must not be exposed beyond localhost (do not use `-p 3000:3000`, which binds to all interfaces).

```bash
docker run --rm -p 127.0.0.1:3000:3000 -p 127.0.0.1:3001:3001 \
  -e PUID=1000 -e PGID=1000 \
  --shm-size=1g \
  safebrowse-linuxserver-chromium
```

Then verify:

```bash
curl -k https://localhost:3001/
open http://localhost:3000
```

For compose-based local dev, use `npm run chromium:start` and `npm run chromium:health`
(see [docs/local-linuxserver-chromium.md](../docs/local-linuxserver-chromium.md)).

## AWS deployment (manual)

1. Build and upload the code artifact:

   ```bash
   UPLOAD=1 ./microvm-image/build-artifact.sh
   ```

2. Trigger image rebuild (requires AWS credentials for your account and IMAGE_ARN, BUILD_ROLE_ARN, S3_URI):

   ```bash
   ./microvm-image/deploy-microvm-image.sh
   ```

3. Pin the pushed digest in `run-microvm.launch.json` → `image.ref`.

### Optional: use your own base image location (`BASE_IMAGE`)

By default the artifact uses the `FROM` line in `microvm-app/Dockerfile`
unchanged. To build from a copy of the base image in your own Amazon ECR
registry, set `BASE_IMAGE` when packaging:

```bash
BASE_IMAGE=<account>.dkr.ecr.<region>.amazonaws.com/github/linuxserver/chromium@sha256:6d2a8da6a45d4083a7287211a619ca29fdb518ebea0ef562c27392ba2f6698d2 \
  UPLOAD=1 ./microvm-image/build-artifact.sh
```

- Only the image in the `FROM` line of the packaged copy is replaced
  (`--platform` is kept). The Dockerfiles in this folder are not changed.
- The value must end in `@sha256:<64 hex chars>`; otherwise the script exits
  with an error. Use the same multi-arch index digest as the default so the
  content is identical.
- When `BASE_IMAGE` is unset, the packaged Dockerfile is the source file
  byte for byte.

**ECR pull through cache.** lscr.io redirects to GitHub Container Registry
(ghcr.io), which Amazon ECR supports as a pull through cache upstream. ghcr.io
requires credentials stored in an AWS Secrets Manager secret whose name starts
with `ecr-pullthroughcache/`, in the same account and Region as the rule. With
the repository prefix `github` (the prefix used in the ECR guide example,
https://docs.aws.amazon.com/AmazonECR/latest/userguide/pull-through-cache-creating-rule.html),
the image is
`<account>.dkr.ecr.<region>.amazonaws.com/github/linuxserver/chromium`; pin it
with the same digest as above.

- The ECR guide states that AWS Lambda doesn't support pulling container
  images from Amazon ECR using a pull through cache rule. The Lambda MicroVM
  documentation does not say whether the image build can trigger the first
  cache pull. Pull the digest once yourself (for example `docker pull
  <ecr-uri>@sha256:...`) so the image is in the cache repository before you
  build, and test the build in a non-production account.
- The principal that does the first pull needs `ecr:BatchImportUpstreamImage`,
  plus `ecr:CreateRepository` if the cache repository doesn't exist yet,
  in addition to the normal ECR pull permissions.
- The repository must be in the same AWS account as the MicroVM image, and the
  base image layers must use gzip compression (Lambda MicroVM base image
  requirements).

**Build role permissions.** For a base image in a private ECR repository, the
MicroVM build role (`BUILD_ROLE_ARN`) needs:

```json
{
  "Effect": "Allow",
  "Action": [
    "ecr:GetAuthorizationToken",
    "ecr:BatchCheckLayerAvailability",
    "ecr:GetDownloadUrlForLayer",
    "ecr:BatchGetImage"
  ],
  "Resource": "*"
}
```

References:

- Lambda MicroVM images, container base images and private ECR permissions:
  https://docs.aws.amazon.com/lambda/latest/dg/microvms-images.html
- ECR pull through cache (supported upstreams, considerations):
  https://docs.aws.amazon.com/AmazonECR/latest/userguide/pull-through-cache.html
- IAM permissions for pull through cache:
  https://docs.aws.amazon.com/AmazonECR/latest/userguide/pull-through-cache-iam.html
- Creating a pull through cache rule (Secrets Manager secret requirements):
  https://docs.aws.amazon.com/AmazonECR/latest/userguide/pull-through-cache-creating-rule.html
- Pulling with a pull through cache rule (URI format):
  https://docs.aws.amazon.com/AmazonECR/latest/userguide/pull-through-cache-working-pulling.html

Default image ARN (override with `IMAGE_ARN`):

`arn:aws:lambda:us-east-1:<account>:microvm-image:<name>`

## `run-microvm.launch.json` key fields

| Section | Value |
| --- | --- |
| `image.base` | `lscr.io/linuxserver/chromium:075b0b99-ls64@sha256:6d2a8da6…` (pinned by digest) |
| `networking.port` | **3000** |
| `networking.localValidationPort` | **3001** |
| `networking.authTokenAllowedPorts` | `[3000]` |
| `snapshot.readySignal` | TCP port **3000** |
| `environment` | `PUID`, `PGID` |

## Local validation script

Against a running container mapped to host ports 3000/3001:

```bash
node microvm-image/local-validate.mjs
```

Override ports with `HTTP_PORT` / `HTTPS_PORT` if needed.
