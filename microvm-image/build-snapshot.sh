#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# build-snapshot.sh — build the LinuxServer Chromium MicroVM image and resolve digest.
#
# Usage:
#   ./microvm-image/build-snapshot.sh
#   IMAGE_TAG=safebrowse-linuxserver-chromium:v1 ./microvm-image/build-snapshot.sh
#   IMAGE_REGISTRY=123.dkr.ecr.us-east-1.amazonaws.com PUSH=1 \
#       ./microvm-image/build-snapshot.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

IMAGE_TAG="${IMAGE_TAG:-safebrowse-linuxserver-chromium:latest}"
DOCKERFILE="${SCRIPT_DIR}/Dockerfile"
PUSH="${PUSH:-0}"

if [[ -n "${IMAGE_REGISTRY:-}" ]]; then
  FULL_TAG="${IMAGE_REGISTRY%/}/${IMAGE_TAG}"
else
  FULL_TAG="${IMAGE_TAG}"
fi

echo ">> Building ${FULL_TAG}"
echo "   context:    ${REPO_ROOT}"
echo "   dockerfile: ${DOCKERFILE}"
docker build -f "${DOCKERFILE}" -t "${FULL_TAG}" "${REPO_ROOT}"

if [[ "${PUSH}" == "1" ]]; then
  echo ">> Pushing ${FULL_TAG}"
  docker push "${FULL_TAG}"

  DIGEST="$(docker inspect --format '{{index .RepoDigests 0}}' "${FULL_TAG}" 2>/dev/null || true)"
  if [[ -n "${DIGEST}" ]]; then
    echo ""
    echo ">> Pushed. Set image.ref in run-microvm.launch.json to:"
    echo "   ${DIGEST}"
  else
    echo ">> Pushed, but could not resolve a RepoDigest locally; read it from the registry."
  fi
else
  echo ""
  echo ">> Built locally (not pushed). Run with PUSH=1 and IMAGE_REGISTRY set to"
  echo "   publish and obtain the immutable digest for run-microvm.launch.json."
fi

echo ""
echo ">> Done. run-microvm launches this image per session using"
echo "   microvm-image/run-microvm.launch.json (2 GB / 1 vCPU baseline, port 3000,"
echo "   LinuxServer Chromium on 3000/3001)."
