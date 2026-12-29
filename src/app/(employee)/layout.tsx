import { PortalShell } from "@/components/portal-shell/portal-shell";
import { requireEmployeeAccess } from "@/lib/auth/session";
import { employeePortalFor } from "@/lib/navigation";

export default async function EmployeeLayout({ children }: LayoutProps<"/">) {
  const viewer = await requireEmployeeAccess();

  return (
    <PortalShell portal={employeePortalFor(viewer.capabilities)} userEmail={viewer.email}>
      {children}
    </PortalShell>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
