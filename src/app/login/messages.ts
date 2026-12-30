/**
 * The sign-in page's messages, keyed by the error code in its URL. The access-denied page uses the
 * same sentences, so a refusal reads the same wherever it is shown.
 */
export const loginMessages: Record<string, string> = {
  missing: "Enter your email address and password.",
  invalid: "The email address or password is incorrect.",
  disabled: "This account has been disabled. Contact the HR team if you need access.",
  // A person who has left: refused as disabled, worded for what happened.
  left: "This account is no longer active. Contact the HR team if you think this is wrong.",
  "no-membership":
    "This account has not been given access to the platform. Contact the HR team if you need access.",
  link: "This link is invalid, has expired or was already used. Ask the HR team for a new invitation, or request a new password reset link.",
  unavailable: "Sign-in is temporarily unavailable. Try again shortly.",
  // The authenticator code was refused too many times, and every session was ended.
  "second-factor-locked":
    "Too many authenticator codes did not work, so you have been signed out. Wait 15 minutes before trying again, or contact the HR team.",
};

/**
 * What an HR member signed in without their second factor in order is told, by the state the
 * session found. The access-denied page links the challenge and the setup page to theirs.
 * "awaiting" is reset-needed while an operator has yet to confirm a new authenticator: it changes
 * the wording only.
 */
export const secondFactorMessages = {
  enrol: "HR access needs an authenticator app. Set one up with the setup code from an operator.",
  challenge: "HR access needs the code from your authenticator app. Enter it now.",
  "reset-needed":
    "Your authenticator needs to be set up again. Ask the HR team for an authenticator reset.",
  awaiting:
    "Your authenticator app is set up. An operator must confirm it before you can open the HR pages.",
} as const;

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
