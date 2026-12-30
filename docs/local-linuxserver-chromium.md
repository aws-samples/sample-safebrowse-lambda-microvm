# Local LinuxServer Chromium

Run the same Chromium image used by the MicroVM control plane locally for validation before AWS deployment.

In production, users reach Chromium through the **View in App** embed flow (CloudFront + Lambda@Edge proxy) — not by opening raw MicroVM URLs or injecting headers manually. Local Docker is for image and port validation only. See [architecture.md](./architecture.md).

## Prerequisites

- Docker Desktop or Docker Engine with Compose v2
- Ports `3000` and `3001` available on the host

## Quick start

```bash
# Start Chromium in the background
npm run chromium:start

# Tail logs
npm run chromium:logs

# Verify container, ports, and HTTPS endpoint
npm run chromium:health

# Stop (keeps volume)
npm run chromium:stop

# Stop and remove container
npm run chromium:down
```

## Endpoints

| Port | Protocol | Use |
| --- | --- | --- |
| 3000 | HTTP | Same port authorized for direct AWS MicroVM access (`X-aws-proxy-port: 3000`) |
| 3001 | HTTPS | Local validation; open `https://localhost:3001/` in a browser (accept the self-signed certificate) |

## Configuration

Defined in [`docker-compose.yml`](../docker-compose.yml):

- Image: `lscr.io/linuxserver/chromium:075b0b99-ls64@sha256:6d2a8da6…` (pinned by digest)
- Volume: `chromium-config:/config` (persists browser profile across restarts)
- Environment: `PUID=1000`, `PGID=1000`
- Shared memory: `shm_size: 1gb`
- Restart policy: `unless-stopped`

## Health checks

[`scripts/chromium-health.sh`](../scripts/chromium-health.sh) verifies:

1. The `chromium` service container is running
2. TCP ports `3000` and `3001` are open on `localhost`
3. `curl -k https://localhost:3001/` succeeds (self-signed TLS allowed)

Manual checks:

```bash
docker compose ps
curl -k https://localhost:3001/
open http://localhost:3000   # macOS
```
