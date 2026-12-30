// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * UI strings. Add a locale by providing another `Messages` object and
 * selecting it in `t()`.
 */
const en = {
  "webui.app.name": "SafeBrowse",
  "webui.app.tagline": "Lambda MicroVM browser sessions",
  "webui.auth.signOut": "Sign out",
  "webui.launch.regionLabel": "Region",
  "webui.launch.regionPlaceholder": "Select region…",
  "webui.sessions.empty": "No sessions yet. Launch one to start browsing in a MicroVM.",
  "webui.sessions.colId": "Session ID",
  "webui.sessions.colStatus": "Status",
  "webui.sessions.colCreated": "Created",
  "webui.sessions.colActions": "Actions",
  "webui.sessions.viewInApp": "View in App",
  "webui.viewer.back": "← Back to sessions",
  "webui.viewer.title": "Session",
  "webui.viewer.preparing": "Preparing browser...",
} as const;

export type MessageKey = keyof typeof en;
export type Messages = Record<MessageKey, string>;

const active: Messages = en;

export function t(key: MessageKey): string {
  return active[key];
}
