import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";

import { HistoryList } from "@/components/people/history-list";
import { Pager, withQuery } from "@/components/people/pager";
import { PersonHeader } from "@/components/people/person-header";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { requireHrAccess } from "@/lib/auth/session";
import { listDepartments, listLocations } from "@/lib/data/access/org";
import { listHistory, type AuditTarget } from "@/lib/data/access/audit";
import { openPersonRecord, getPersonAccount, PageLinkRefused } from "@/lib/data/access/people";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

import { firstValue, orgNames } from "../../shared";
import { ListChangedNotice, listChangedQuery } from "../../list-changed";
import { RecordingDown } from "../recording-down";

export const metadata: Metadata = { title: "History" };
export const dynamic = "force-dynamic";

export default async function HistoryPage({
  params,
  searchParams,
}: PageProps<"/admin/people/[id]/history">) {
  const { capabilities } = await requireHrAccess();
  const { id } = await params;
  const opened = await orUnavailable(openPersonRecord(capabilities, id));
  if (opened === unavailable) return <ReadUnavailable title="History" />;
  if (!opened) notFound();
  const { person, recordingDown } = opened;
  const path = `/admin/people/${person.id}/history`;
  const query = await searchParams;
  const before = firstValue(query.before);

  // The account id is used here, on the server, to read the account's events; it is never shown.
  const account = await orUnavailable(getPersonAccount(capabilities, person.id));
  // Never the record's history without the account's events.
  if (account === unavailable) return <ReadUnavailable title="History" />;
  const targets: AuditTarget[] = [
    { type: "person", id: person.id },
    ...(account ? [{ type: "membership" as const, id: account.accountId }] : []),
  ];
  let page;
  try {
    page = await orUnavailable(listHistory(capabilities, targets, { before }));
  } catch (error) {
    if (error instanceof PageLinkRefused) redirect(path);
    throw error;
  }
  if (page === unavailable) return <ReadUnavailable title="History" />;
  // The record the last page ended on has left this list: start again, and say so.
  if (page.listChanged) redirect(withQuery(path, listChangedQuery));
  const lists = await orUnavailable(
    Promise.all([listDepartments(capabilities), listLocations(capabilities)]),
  );
  if (lists === unavailable) return <ReadUnavailable title="History" />;
  const org = orgNames(lists);

  return (
    <>
      <RecordingDown shown={recordingDown} />
      <PersonHeader
        prefix="History of"
        person={person}
        description={
          "Changes to this person and their account, newest first. Account role and status " +
          "changes appear here although the person's page does not show the current ones yet."
        }
      />
      <ListChangedNotice shown={before === undefined && firstValue(query.changed) === "1"} />
      <HistoryList events={page.events} org={org} />
      <Pager
        firstHref={before === undefined ? null : path}
        nextHref={page.next ? withQuery(path, { before: page.next }) : null}
      />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
