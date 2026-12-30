// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { useEffect } from "react";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import { AuthProvider } from "./auth/AuthProvider.js";
import { AuthGuard } from "./auth/AuthGuard.js";
import { useAuth } from "./auth/useAuth.js";
import { SessionDashboard } from "./dashboard/SessionDashboard.js";
import { SessionViewer } from "./dashboard/SessionViewer.js";
import { LoadingScreen } from "./shared/LoadingScreen.js";
import "./app.css";

/**
 * Root application shell with routing and auth provider.
 */
export function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <Routes>
          <Route path="/" element={<Navigate to="/dashboard" replace />} />
          <Route
            path="/dashboard"
            element={
              <AuthGuard>
                <SessionDashboard />
              </AuthGuard>
            }
          />
          <Route
            path="/sessions/:sessionId/view"
            element={
              <AuthGuard>
                <SessionViewer />
              </AuthGuard>
            }
          />
          <Route path="/callback" element={<CallbackHandler />} />
          <Route path="/login" element={<LoginPage />} />
        </Routes>
      </AuthProvider>
    </BrowserRouter>
  );
}

function CallbackHandler() {
  return <LoadingScreen message="Completing sign-in…" />;
}

function LoginPage() {
  const { isAuthenticated, isLoading, login } = useAuth();

  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      login();
    }
  }, [isAuthenticated, isLoading, login]);

  if (isAuthenticated) {
    return <Navigate to="/dashboard" replace />;
  }

  return <LoadingScreen message="Redirecting to sign in…" />;
}
