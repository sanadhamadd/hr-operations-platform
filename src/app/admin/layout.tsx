import { InboxLink, NoticeBell } from "@/components/notices/header-notices";
import { PortalShell } from "@/components/portal-shell/portal-shell";
import { requireHrAccess } from "@/lib/auth/session";
import { inboxCountCap, openGroupCount } from "@/lib/data/access/inbox";
import { unreadCount } from "@/lib/data/access/notifications";
import { orUnavailable } from "@/lib/data/access/unavailable";
import { adminPortal } from "@/lib/navigation";

export default async function AdminLayout({ children }: LayoutProps<"/admin">) {
  const viewer = await requireHrAccess();
  // Two reads, each failing soft on its own; their counts are shown apart, never added. Only an
  // outage is caught, on purpose: any other error is a bug and should show.
  const [notices, inbox] = await Promise.all([
    orUnavailable(unreadCount(viewer.capabilities), null),
    orUnavailable(openGroupCount(viewer.capabilities), null),
  ]);

  return (
    <PortalShell
      portal={adminPortal}
      userEmail={viewer.email}
      headerLinks={
        <>
          <NoticeBell unread={notices === null ? null : notices.unread} />
          <InboxLink count={inbox} cap={inboxCountCap} />
        </>
      }
    >
      {children}
    </PortalShell>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
