// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * ErrorBanner — displays API error messages with a dismiss action.
 *
 * _Requirements: 5.7_
 */

export interface ErrorBannerProps {
  /** The error message to display. If null/undefined, the banner is hidden. */
  readonly message: string | null | undefined;
  /** Callback to dismiss the banner. */
  readonly onDismiss?: () => void;
}

export function ErrorBanner({ message, onDismiss }: ErrorBannerProps) {
  if (!message) {
    return null;
  }

  return (
    <div
      role="alert"
      aria-live="assertive"
      style={{
        padding: "0.75rem 1rem",
        marginBottom: "1rem",
        backgroundColor: "#fef2f2",
        border: "1px solid #fecaca",
        borderRadius: "0.375rem",
        color: "#991b1b",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
      }}
    >
      <span>{message}</span>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss error"
          style={{
            background: "none",
            border: "none",
            cursor: "pointer",
            fontSize: "1.25rem",
            color: "#991b1b",
            lineHeight: 1,
            padding: "0 0.25rem",
          }}
        >
          ×
        </button>
      )}
    </div>
  );
}
