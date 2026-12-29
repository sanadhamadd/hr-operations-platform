import { decidesManagerSteps } from "@/components/requests/results";

export type NavItem = {
  href: string;
  label: string;
};

export type Portal = {
  label: string;
  homeHref: string;
  navigation: readonly NavItem[];
};

export const employeePortal: Portal = {
  label: "Employee portal",
  homeHref: "/chat",
  navigation: [
    { href: "/chat", label: "Chat" },
    { href: "/forms", label: "Forms" },
    { href: "/requests", label: "My Requests" },
    { href: "/questions", label: "My questions" },
    { href: "/policies", label: "Policies" },
    { href: "/faq", label: "FAQ" },
  ],
};

export const adminPortal: Portal = {
  label: "HR administration",
  homeHref: "/admin/inbox",
  navigation: [
    { href: "/admin/inbox", label: "HR Inbox" },
    { href: "/admin/requests", label: "Requests" },
    { href: "/admin/people", label: "People" },
    { href: "/admin/policies", label: "Policies" },
    { href: "/admin/faq", label: "FAQ" },
    { href: "/admin/questions", label: "Questions" },
    { href: "/admin/analytics", label: "Analytics" },
  ],
};

/** Shown to managers and HR, who decide their reports' requests there. */
export const approvalsItem: NavItem = { href: "/approvals", label: "Approvals" };

/**
 * The employee portal as a viewer sees it: with Approvals after My Requests for a manager or an
 * HR member, since anyone else is told that page doesn't exist.
 */
export function employeePortalFor(viewer?: { role?: string | null; isHr?: boolean }): Portal {
  // The same rule as the Approvals pages' gate, so the menu never offers a page that is not found.
  if (!viewer || !decidesManagerSteps({ role: viewer.role ?? null, isHr: viewer.isHr === true })) {
    return employeePortal;
  }
  const at = employeePortal.navigation.findIndex((item) => item.href === "/requests") + 1;
  const navigation = [...employeePortal.navigation];
  navigation.splice(at, 0, approvalsItem);
  return { ...employeePortal, navigation };
}

/** A navigation item is active on its own page and on any page nested beneath it. */
export function isActivePath(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
