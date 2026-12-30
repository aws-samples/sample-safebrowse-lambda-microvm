// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

export interface LoadingScreenProps {
  readonly message: string;
}

export function LoadingScreen({ message }: LoadingScreenProps) {
  return (
    <div className="sb-loading" role="status" aria-live="polite">
      <div className="sb-spinner" aria-hidden="true" />
      <p style={{ margin: 0 }}>{message}</p>
    </div>
  );
}
