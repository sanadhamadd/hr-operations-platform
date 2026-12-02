/**
 * Return targets that must never be followed, shared by the tests of safeReturnTo, the login route
 * and the second-factor challenge, so the same list is checked in each (B's T10a2 note 2).
 */
export const evilTargets = [
  "https://evil.example/chat",
  "//evil.example",
  "/\\evil.example",
  "/%2f/evil.example",
  "/%2F%2Fevil.example",
  "/%09/evil",
  "/\t/evil",
  "/auth/two-factor",
  "/auth/set-password",
  "/auth/update-password",
  "/api/session",
  "/chat?returnTo=%2F%2Fevil.example",
  "/chat?next=/admin",
  "/chat?x=%26returnTo%3D%2F%2Fevil.example",
  "/login",
  "/",
];

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
