// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * @safebrowse/shared
 *
 * Shared types, constants, and test tooling for the SafeBrowse control plane.
 * Lifecycle constants, error codes, and supported-region types live under
 * `./protocol` and are re-exported here. Test tooling lives under the
 * `./testing` entrypoint.
 */

export const FEATURE = "safebrowse-microvm";

export * from "./protocol/index.js";
