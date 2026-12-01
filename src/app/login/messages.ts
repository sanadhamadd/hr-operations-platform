/**
 * The sign-in page's messages, keyed by the error code in its URL. The access-denied page uses the
 * same sentences, so a refusal reads the same wherever it is shown.
 */
export const loginMessages: Record<string, string> = {
  missing: "Enter your email address and password.",
  invalid: "The email address or password is incorrect.",
  disabled: "This account has been disabled. Contact the HR team if you need access.",
  // A person who has left: refused as disabled, worded for what happened (A6).
  left: "This account is no longer active. Contact the HR team if you think this is wrong.",
  "no-membership":
    "This account has not been given access to the platform. Contact the HR team if you need access.",
  link: "This link is invalid, has expired or was already used. Ask the HR team for a new invitation, or request a new password reset link.",
  unavailable: "Sign-in is temporarily unavailable. Try again shortly.",
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
