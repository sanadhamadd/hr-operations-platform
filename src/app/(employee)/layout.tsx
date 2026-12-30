import { NoticeBell } from "@/components/notices/header-notices";
import { PortalShell } from "@/components/portal-shell/portal-shell";
import { requireEmployeeAccess } from "@/lib/auth/session";
import { unreadCount } from "@/lib/data/access/notifications";
import { orUnavailable } from "@/lib/data/access/unavailable";
import { employeePortalFor } from "@/lib/navigation";

export default async function EmployeeLayout({ children }: LayoutProps<"/">) {
  const viewer = await requireEmployeeAccess();
  // Fails soft: if the notices can't be read, the bell is left out and the page still renders.
  // Only an outage is caught, on purpose: any other error is a bug and should show.
  const notices = await orUnavailable(unreadCount(viewer.capabilities), null);

  return (
    <PortalShell
      portal={employeePortalFor(viewer.capabilities)}
      userEmail={viewer.email}
      headerLinks={<NoticeBell unread={notices === null ? null : notices.unread} />}
    >
      {children}
    </PortalShell>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
