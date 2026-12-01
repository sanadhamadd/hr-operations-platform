/**
 * How long one access-layer read may take. With the client's two-second server selection, a slow
 * or unreachable database refuses a request within a few seconds instead of holding it. A test
 * keeps this equal to the policy module's own limit, so the two layers cannot drift apart.
 */
export const readTimeLimitMs = 2_000;

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
