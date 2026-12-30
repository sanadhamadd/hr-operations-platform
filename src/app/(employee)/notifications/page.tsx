import type { Metadata } from "next";

import { PageHeader } from "@/components/ui/page-header";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { dayFormat } from "@/components/forms/words";
import { requireEmployeeAccess } from "@/lib/auth/session";
import { myNotifications, unreadCount } from "@/lib/data/access/notifications";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";
import { noticeSentence } from "@/lib/notices";

import { markAllNoticesReadAction, openNoticeAction } from "./actions";

export const metadata: Metadata = { title: "Notifications" };
export const dynamic = "force-dynamic";

/*
 * The viewer's latest notices, newest first. HR members open this page too, for notices about
 * their own requests and their reports'. Reading the page marks nothing: each notice opens through
 * a post, which marks it read. Older notices than the latest 50 are reached through the pages they
 * point to.
 */
// Kept apart from the error words, so "?error=gone" shows nothing.
const goneMessage = "That notice is no longer available. What it pointed to may have changed.";
const messages: Record<string, string> = {
  forbidden: "That request didn't come from this site, so nothing was changed.",
  unavailable: "Notices can't be reached right now. Try again in a moment.",
};

export default async function NotificationsPage({ searchParams }: PageProps<"/notifications">) {
  const { capabilities } = await requireEmployeeAccess();
  const query = await searchParams;
  const [notices, count] = await Promise.all([
    orUnavailable(myNotifications(capabilities)),
    orUnavailable(unreadCount(capabilities), null),
  ]);
  if (notices === unavailable) return <ReadUnavailable title="Notifications" />;
  const message =
    query.gone === "1"
      ? goneMessage
      : typeof query.error === "string" && Object.hasOwn(messages, query.error)
        ? messages[query.error]
        : null;
  // Offered whenever the bell would show a number: it counts the latest 100, the list shows 50, so
  // unread notices beyond the list still get the button. Without the count, the list decides.
  const unread = count?.unread ?? notices.filter((notice) => !notice.read).length;

  return (
    <>
      <PageHeader
        title="Notifications"
        description="What has happened to your requests, questions and suggestions. Open one to see its page."
      />
      {message ? <p role="status">{message}</p> : null}
      {notices.length === 0 ? (
        <p>You have no notices.</p>
      ) : (
        <>
          {unread > 0 ? (
            <form action={markAllNoticesReadAction}>
              <button type="submit" aria-describedby="mark-all-scope">
                Mark all as read
              </button>{" "}
              {/* What it does, as the bell counts: the latest 100, never older ones. */}
              <span id="mark-all-scope">Marks your latest 100 notices as read.</span>
            </form>
          ) : null}
          <ul aria-label="Your notices">
            {notices.map((notice) => (
              <li key={notice.id}>
                <form action={openNoticeAction}>
                  <input type="hidden" name="id" value={notice.id} />
                  <button type="submit">
                    {notice.read ? null : <strong>New: </strong>}
                    {noticeSentence(notice.kind)}
                  </button>{" "}
                  <span>{dayFormat.format(notice.createdAt)}</span>
                </form>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
