import { authorizeApiRequest, jsonNoStore } from "@/lib/auth/session";

/** Confirms HR access, and whether the member manages people. HR console API routes use the same check. */
export async function GET() {
  const { viewer, response } = await authorizeApiRequest("hr");
  if (response) return response;

  return jsonNoStore({
    role: viewer.membership.role,
    managesPeople: viewer.capabilities.managesPeople,
  });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
