// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * useAuth hook — exposes authentication state and actions.
 *
 * Provides: { user, token, login, logout, isAuthenticated, isLoading }
 *
 * Must be used within an AuthProvider.
 *
 * _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5_
 */

import { useContext } from "react";
import { AuthContext, type AuthContextValue } from "./AuthProvider.js";

/**
 * Access the auth context. Throws if used outside an AuthProvider.
 */
export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (context === null) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}
