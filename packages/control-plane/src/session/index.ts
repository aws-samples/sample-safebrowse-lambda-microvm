// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Session_Manager pure-logic core: the in-memory Session allocator and record
 * model. The lifecycle state machine, capacity caps, and token issuance are
 * added by later tasks and will be re-exported from here.
 */
export * from "./record.js";
export * from "./allocator.js";
export * from "./state-machine.js";
export * from "./invalidation.js";
export * from "./dynamo-client.js";
export * from "./repository.js";
export * from "./dynamo-repository.js";
export * from "./create-session.js";
export * from "./list-sessions.js";
export * from "./lifecycle.js";
export * from "./embed-token.js";
