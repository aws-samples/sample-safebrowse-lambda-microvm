#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# build-artifact.sh — package the LinuxServer Chromium MicroVM Dockerfile for upload.
#
# Produces microvm-image/microvm-app.zip containing only the Dockerfile.
# Upload with UPLOAD=1, then call update-microvm-image via deploy-microvm-image.sh.
#
# Usage:
#   ./microvm-image/build-artifact.sh
#   UPLOAD=1 ./microvm-image/build-artifact.sh
#   S3_URI=s3://bucket/key.zip UPLOAD=1 ./microvm-image/build-artifact.sh
#   BASE_IMAGE=<registry>/<repo>[:tag]@sha256:<64 hex> ./microvm-image/build-artifact.sh
#
# BASE_IMAGE (optional) replaces the image in the FROM line of the packaged
# Dockerfile copy only; the source Dockerfiles are not modified. It must be
# pinned by digest. When unset, the packaged Dockerfile is the source file
# unchanged.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STAGING="$(mktemp -d "${TMPDIR:-/tmp}/safebrowse-microvm-artifact.XXXXXX")"
OUTPUT="${OUTPUT:-${SCRIPT_DIR}/microvm-app.zip}"
# No account-specific default bucket; S3_URI is required only for upload.
S3_URI="${S3_URI:-}"
UPLOAD="${UPLOAD:-0}"
BASE_IMAGE="${BASE_IMAGE:-}"
DIGEST_PINNED_IMAGE='^[A-Za-z0-9][A-Za-z0-9._/:-]*@sha256:[0-9a-f]{64}$'

if [[ -n "${BASE_IMAGE}" && ! "${BASE_IMAGE}" =~ ${DIGEST_PINNED_IMAGE} ]]; then
  echo "error: BASE_IMAGE must be pinned by digest and end in @sha256:<64 hex chars>: ${BASE_IMAGE}" >&2
  exit 1
fi

cleanup() {
  rm -rf "${STAGING}"
}
trap cleanup EXIT

ARTIFACT="${STAGING}/artifact"
mkdir -p "${ARTIFACT}"
cp "${SCRIPT_DIR}/microvm-app/Dockerfile" "${ARTIFACT}/Dockerfile"

if [[ -n "${BASE_IMAGE}" ]]; then
  # Replace only the image operand of FROM; keep flags such as --platform.
  # BASE_IMAGE passed the pattern above, so it holds no awk-special characters.
  awk -v img="${BASE_IMAGE}" '
    /^FROM[[:space:]]/ {
      for (i = 2; i <= NF; i++) if ($i !~ /^--/) { $i = img; n++; break }
    }
    { print }
    END { if (n == 0) exit 2 }
  ' "${SCRIPT_DIR}/microvm-app/Dockerfile" > "${ARTIFACT}/Dockerfile" || {
    echo "error: no FROM line found in microvm-app/Dockerfile" >&2
    exit 1
  }
  echo ">> FROM image replaced with ${BASE_IMAGE}"
fi

echo ">> Writing ${OUTPUT}"
rm -f "${OUTPUT}"
(cd "${ARTIFACT}" && zip -qr "${OUTPUT}" .)
echo ">> Artifact size: $(du -h "${OUTPUT}" | awk '{print $1}')"

if [[ "${UPLOAD}" == "1" ]]; then
  : "${S3_URI:?set S3_URI=s3://<your-bucket>/microvm-app.zip to upload}"
  echo ">> Uploading to ${S3_URI}"
  aws s3 cp "${OUTPUT}" "${S3_URI}"
fi

echo ">> Done. Trigger a new image version with:"
echo "   ./microvm-image/deploy-microvm-image.sh"
