# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# LinuxServer Chromium MicroVM image — ports 3000 (HTTP) / 3001 (HTTPS).
# Base pinned by tag + multi-arch index digest. To bump, resolve a new
# <version>-ls<N> tag and its index digest (e.g. `docker buildx imagetools inspect`),
# update every copy (both Dockerfiles, docker-compose.yml, run-microvm.launch.json).
FROM --platform=linux/arm64 lscr.io/linuxserver/chromium:075b0b99-ls64@sha256:6d2a8da6a45d4083a7287211a619ca29fdb518ebea0ef562c27392ba2f6698d2

ENV PUID=1000
ENV PGID=1000

EXPOSE 3000
EXPOSE 3001

# Liveness: the Chromium web UI accepts TCP connections on 3000 (bash /dev/tcp, no extra packages).
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/3000"]

# The LinuxServer s6-overlay init must start as root; it drops Chromium to the
# unprivileged abc user (PUID/PGID 1000). Setting USER here breaks the image.
# checkov:skip=CKV_DOCKER_3: s6-overlay requires root init and runs the app as PUID/PGID 1000
