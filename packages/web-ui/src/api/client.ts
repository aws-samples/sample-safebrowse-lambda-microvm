// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Fetch wrapper with Authorization header injection.
 *
 * Accepts a token getter function so the auth provider can supply the current
 * token without circular dependencies. All outbound REST API requests flow
 * through this module to ensure consistent auth header attachment.
 *
 * _Requirements: 4.6_
 */

import { config } from "../config.js";

/** A function that returns the current auth token, or null if unauthenticated. */
export type TokenGetter = () => string | null;

/** Standard JSON error body returned by the SafeBrowse API. */
export interface ApiError {
  readonly errorCode: string;
  readonly message: string;
}

/** Thrown when an API call fails with a non-2xx status. */
export class ApiRequestError extends Error {
  constructor(
    public readonly status: number,
    public readonly errorCode: string | null,
    public readonly body: unknown,
  ) {
    super(`API request failed with status ${status}`);
    this.name = "ApiRequestError";
  }
}

export interface ApiClientOptions {
  /** Function to retrieve the current auth token. */
  readonly getToken: TokenGetter;
  /** Base URL for the API. Defaults to config.apiEndpoint. */
  readonly baseUrl?: string;
  /** Callback invoked when a 401 Unauthorized response is received. Typically triggers logout/redirect. */
  readonly onUnauthorized?: () => void;
}

/**
 * Creates an API client instance that attaches the Bearer token to every request.
 */
export function createApiClient(options: ApiClientOptions) {
  const baseUrl = options.baseUrl ?? config.apiEndpoint;
  const { getToken, onUnauthorized } = options;

  /**
   * Perform an authenticated fetch request.
   * Automatically prepends the base URL and attaches the Authorization header.
   */
  async function request<T>(
    path: string,
    init: RequestInit = {},
  ): Promise<T> {
    const token = getToken();
    const headers = new Headers(init.headers);

    if (token) {
      headers.set("Authorization", `Bearer ${token}`);
    }

    headers.set("Content-Type", "application/json");

    const url = `${baseUrl}${path}`;
    const response = await fetch(url, {
      ...init,
      headers,
    });

    if (!response.ok) {
      // 401 Unauthorized — trigger logout/redirect if callback provided
      if (response.status === 401 && onUnauthorized) {
        onUnauthorized();
      }

      let errorBody: unknown = null;
      let errorCode: string | null = null;
      try {
        errorBody = await response.json();
        if (
          errorBody &&
          typeof errorBody === "object" &&
          "errorCode" in errorBody
        ) {
          errorCode = (errorBody as ApiError).errorCode;
        }
      } catch {
        // Response body may not be JSON — that's fine.
      }
      throw new ApiRequestError(response.status, errorCode, errorBody);
    }

    // 204 No Content — return undefined as T
    if (response.status === 204) {
      return undefined as T;
    }

    return response.json() as Promise<T>;
  }

  return { request };
}

/** The return type of createApiClient. */
export type ApiClient = ReturnType<typeof createApiClient>;
