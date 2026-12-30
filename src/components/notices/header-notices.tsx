import Link from "next/link";

import { unreadLabel } from "@/lib/notices";

/*
 * The header's bell, and in the admin header a separate link to the inbox. The layouts read their
 * counts, each on its own; a count that couldn't be read arrives as null and its link is left out,
 * so the page renders as usual. The two counts are never added together.
 */

export function NoticeBell({ unread }: { unread: number | null }) {
  if (unread === null) return null;
  const label = unreadLabel(unread);
  return (
    <Link
      href="/notifications"
      prefetch={false}
      aria-label={unread === 0 ? "Notifications" : `Notifications, ${label} unread`}
    >
      Notifications{unread === 0 ? null : <span aria-hidden="true"> ({label})</span>}
    </Link>
  );
}

export function InboxLink({
  count,
  cap,
}: {
  count: { count: number; more: boolean } | null;
  cap: number;
}) {
  if (count === null) return null;
  const label = count.more ? `${cap} or more` : String(count.count);
  return (
    <Link href="/admin/inbox" prefetch={false} aria-label={`In the inbox: ${label}`}>
      In the inbox ({label})
    </Link>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
