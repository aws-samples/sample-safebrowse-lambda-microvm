// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Application configuration derived from Vite build-time environment variables.
 */
export interface AppConfig {
  readonly cognitoUserPoolId: string;
  readonly cognitoClientId: string;
  readonly cognitoDomain: string;
  readonly apiEndpoint: string;
  readonly embedEndpoint: string;
  readonly region: string;
}

export const config: AppConfig = {
  cognitoUserPoolId: import.meta.env.VITE_COGNITO_USER_POOL_ID ?? "",
  cognitoClientId: import.meta.env.VITE_COGNITO_CLIENT_ID ?? "",
  cognitoDomain: import.meta.env.VITE_COGNITO_DOMAIN ?? "",
  apiEndpoint: import.meta.env.VITE_API_ENDPOINT ?? "",
  embedEndpoint: import.meta.env.VITE_EMBED_ENDPOINT ?? "",
  region: import.meta.env.VITE_REGION ?? "us-east-1",
};
