import type { Metadata } from "next";

import { requireHrAccess } from "@/lib/auth/session";

// The directory and history links carry paging links that hold a name, so no Referer leaves these
// pages, not even to this application's own pages.
export const metadata: Metadata = { referrer: "no-referrer" };
export const dynamic = "force-dynamic";

export default async function PeopleLayout({ children }: LayoutProps<"/admin/people">) {
  await requireHrAccess();
  return children;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
