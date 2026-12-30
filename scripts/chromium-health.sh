#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# chromium-health.sh — verify local LinuxServer Chromium is running and reachable.
#
# Checks: container running, TCP 3000/3001, HTTPS on 3001 (self-signed TLS allowed).
#
# Usage:
#   ./scripts/chromium-health.sh
#   npm run chromium:health

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

SERVICE="chromium"
failures=0

pass() { echo "OK: $*"; }
fail() { echo "FAIL: $*"; failures=$((failures + 1)); }

if docker compose ps --status running --format '{{.Service}}' 2>/dev/null | grep -qx "${SERVICE}"; then
  pass "container ${SERVICE} is running"
else
  fail "container ${SERVICE} is not running (run: npm run chromium:start)"
fi

for port in 3000 3001; do
  if nc -z localhost "${port}" 2>/dev/null; then
    pass "TCP localhost:${port} is open"
  else
    fail "TCP localhost:${port} is not open"
  fi
done

if curl -k -fsS --max-time 15 "https://localhost:3001/" >/dev/null; then
  pass "https://localhost:3001/ responds (self-signed TLS allowed)"
else
  fail "https://localhost:3001/ did not respond"
fi

if [ "${failures}" -gt 0 ]; then
  echo "Health check failed (${failures} issue(s))"
  exit 1
fi

echo "All health checks passed"
