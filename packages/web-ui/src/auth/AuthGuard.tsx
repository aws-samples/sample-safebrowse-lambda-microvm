// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * AuthGuard — wrapper component that redirects unauthenticated users to login.
 *
 * Wraps protected routes. If the user is not authenticated and loading is complete,
 * initiates the login flow (redirect to Cognito hosted UI).
 *
 * _Requirements: 4.1, 4.5_
 */

import { type ReactNode } from "react";
import { LoadingScreen } from "../shared/LoadingScreen.js";
import { useAuth } from "./useAuth.js";

interface AuthGuardProps {
  readonly children: ReactNode;
  /** Optional fallback to render while checking auth state */
  readonly fallback?: ReactNode;
}

export function AuthGuard({ children, fallback }: AuthGuardProps) {
  const { isAuthenticated, isLoading, login } = useAuth();

  if (isLoading) {
    return <>{fallback ?? <AuthLoadingIndicator />}</>;
  }

  if (!isAuthenticated) {
    // Trigger login redirect
    login();
    // Render loading state while redirect happens
    return <>{fallback ?? <AuthLoadingIndicator />}</>;
  }

  return <>{children}</>;
}

function AuthLoadingIndicator() {
  return <LoadingScreen message="Checking your session…" />;
}
