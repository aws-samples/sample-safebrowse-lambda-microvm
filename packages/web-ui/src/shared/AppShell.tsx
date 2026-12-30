// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import type { ReactNode } from "react";
import { t } from "../i18n/messages.js";

export interface AppShellProps {
  readonly title: string;
  readonly subtitle?: string;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}

export function AppShell({ title, subtitle, actions, children }: AppShellProps) {
  return (
    <div className="sb-shell">
      <header className="sb-header">
        <div className="sb-brand">
          <strong>{t("webui.app.name")}</strong>
          <span>{t("webui.app.tagline")}</span>
        </div>
        {actions}
      </header>
      <main className="sb-main">
        <section className="sb-card">
          <div className="sb-card-header">
            <div>
              <h1 className="sb-title">{title}</h1>
              {subtitle ? <p className="sb-subtitle">{subtitle}</p> : null}
            </div>
          </div>
          {children}
        </section>
      </main>
    </div>
  );
}
