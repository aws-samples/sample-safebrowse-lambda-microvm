#!/usr/bin/env node
// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
/**
 * Local MicroVM image validation — LinuxServer Chromium ports 3000/3001.
 * Mirrors scripts/chromium-health.sh for container-mapped host ports.
 */
import { createConnection } from "node:net";
import { spawn } from "node:child_process";

const HTTP_PORT = Number.parseInt(process.env.HTTP_PORT ?? "3000", 10);
const HTTPS_PORT = Number.parseInt(process.env.HTTPS_PORT ?? "3001", 10);
const TIMEOUT_MS = 15_000;

function log(event, extra = {}) {
  console.log(JSON.stringify({ event, ...extra, ts: new Date().toISOString() }));
}

function tcpOpen(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port }, () => {
      socket.end();
      resolve(true);
    });
    socket.setTimeout(TIMEOUT_MS);
    socket.on("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.on("error", () => resolve(false));
  });
}

function curlHttps(port) {
  return new Promise((resolve) => {
    const proc = spawn("curl", ["-k", "-fsS", "--max-time", "15", `https://127.0.0.1:${port}/`], {
      stdio: "ignore",
    });
    proc.on("close", (code) => resolve(code === 0));
    proc.on("error", () => resolve(false));
  });
}

for (const port of [HTTP_PORT, HTTPS_PORT]) {
  if (!(await tcpOpen(port))) {
    log("validation-failed", { reason: `TCP 127.0.0.1:${port} not open` });
    process.exit(1);
  }
  log("tcp-open", { port });
}

if (!(await curlHttps(HTTPS_PORT))) {
  log("validation-failed", { reason: `https://127.0.0.1:${HTTPS_PORT}/ did not respond` });
  process.exit(1);
}
log("https-ok", { port: HTTPS_PORT });

log("validation-passed", { httpPort: HTTP_PORT, httpsPort: HTTPS_PORT });
process.exit(0);
