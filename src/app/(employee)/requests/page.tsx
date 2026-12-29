import type { Metadata } from "next";
import Link from "next/link";

import styles from "@/components/forms/forms.module.css";
import { dayFormat, stateLine } from "@/components/forms/words";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { PageHeader } from "@/components/ui/page-header";
import { requireEmployeeAccess } from "@/lib/auth/session";
import { listMyRequests } from "@/lib/data/access/requests";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

export const metadata: Metadata = { title: "My Requests" };

/*
 * The member's own requests, newest first, a page at a time. The cursor is passed to the data
 * layer as it came: it checks it, and a cursor that isn't one of its own reads as the first page.
 */
export default async function RequestsPage({ searchParams }: PageProps<"/requests">) {
  const { capabilities } = await requireEmployeeAccess();
  const { after } = await searchParams;
  const read = await orUnavailable(
    listMyRequests(capabilities, typeof after === "string" ? after : undefined),
  );
  if (read === unavailable) return <ReadUnavailable title="My Requests" />;
  const { requests, next } = read;

  return (
    <>
      <PageHeader
        title="My Requests"
        description="Track the forms you have submitted and the decisions made on them."
      />
      {requests.length === 0 ? (
        <p>
          {after ? "There are no more requests." : "You haven't submitted any requests yet."}{" "}
          <Link href="/forms" prefetch={false}>
            Find a form
          </Link>
        </p>
      ) : (
        <ul className={styles.list}>
          {requests.map((request) => (
            <li key={request.id}>
              <Link href={`/requests/${request.id}`} prefetch={false}>
                {request.formTitle}
              </Link>
              <span className={styles.meta}>
                Submitted {dayFormat.format(request.submittedAt)}. {stateLine(request)}.
              </span>
            </li>
          ))}
        </ul>
      )}
      {next ? (
        <p>
          <Link href={`/requests?after=${encodeURIComponent(next)}`} prefetch={false}>
            Older requests
          </Link>
        </p>
      ) : null}
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
