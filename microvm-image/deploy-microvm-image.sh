#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# deploy-microvm-image.sh — upload artifact and trigger Lambda MicroVM image rebuild.
#
# Requires: aws CLI, prior ./microvm-image/build-artifact.sh (upload runs inline by default).
# Does not run AWS commands unless invoked manually with valid credentials.
# No account-specific defaults: IMAGE_ARN, BUILD_ROLE_ARN and S3_URI are required.
#
# Region: AWS_REGION (default us-east-1). BASE_IMAGE_ARN and EGRESS_CONNECTOR_ARN
# default to the AWS-managed resources in that Region and can be overridden.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE_ARN="${IMAGE_ARN:?set IMAGE_ARN=arn:aws:lambda:<region>:<account>:microvm-image:<name>}"
REGION="${AWS_REGION:-us-east-1}"
BASE_IMAGE_ARN="${BASE_IMAGE_ARN:-arn:aws:lambda:${REGION}:aws:microvm-image:al2023-1}"
BASE_IMAGE_VERSION="${BASE_IMAGE_VERSION:-0}"
EGRESS_CONNECTOR_ARN="${EGRESS_CONNECTOR_ARN:-arn:aws:lambda:${REGION}:aws:network-connector:aws-network-connector:INTERNET_EGRESS}"
BUILD_ROLE_ARN="${BUILD_ROLE_ARN:?set BUILD_ROLE_ARN=arn:aws:iam::<account>:role/<build-role>}"
S3_URI="${S3_URI:?set S3_URI=s3://<your-bucket>/microvm-app.zip}"
export S3_URI

image_region="$(cut -d: -f4 <<<"${IMAGE_ARN}")"
if [[ "${image_region}" != "${REGION}" ]]; then
  echo "IMAGE_ARN is in ${image_region} but AWS_REGION is ${REGION}; set AWS_REGION=${image_region}." >&2
  exit 1
fi
UPLOAD="${UPLOAD:-1}"

if [[ "${UPLOAD}" == "1" ]]; then
  UPLOAD=1 "${SCRIPT_DIR}/build-artifact.sh"
else
  "${SCRIPT_DIR}/build-artifact.sh"
fi

echo ">> Updating MicroVM image ${IMAGE_ARN}"
aws lambda-microvms update-microvm-image \
  --region "${REGION}" \
  --image-identifier "${IMAGE_ARN}" \
  --base-image-arn "${BASE_IMAGE_ARN}" \
  --base-image-version "${BASE_IMAGE_VERSION}" \
  --build-role-arn "${BUILD_ROLE_ARN}" \
  --code-artifact "uri=${S3_URI}" \
  --egress-network-connectors "${EGRESS_CONNECTOR_ARN}" \
  --resources "minimumMemoryInMiB=4096" \
  --environment-variables "PUID=1000,PGID=1000"

echo ">> Waiting for image build to complete..."
for _ in $(seq 1 60); do
  state="$(aws lambda-microvms get-microvm-image \
    --region "${REGION}" \
    --image-identifier "${IMAGE_ARN}" \
    --query state \
    --output text)"
  version="$(aws lambda-microvms get-microvm-image \
    --region "${REGION}" \
    --image-identifier "${IMAGE_ARN}" \
    --query latestActiveImageVersion \
    --output text)"
  echo "   state=${state} latestActiveImageVersion=${version}"
  if [[ "${state}" == "UPDATED" || "${state}" == "UPDATE_FAILED" ]]; then
    break
  fi
  sleep 15
done

aws lambda-microvms get-microvm-image \
  --region "${REGION}" \
  --image-identifier "${IMAGE_ARN}" \
  --output json
