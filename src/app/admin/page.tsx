import { redirect } from "next/navigation";

import { requireHrAccess } from "@/lib/auth/session";
import { adminPortal } from "@/lib/navigation";

export default async function AdminIndexPage() {
  await requireHrAccess();
  redirect(adminPortal.homeHref);
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
