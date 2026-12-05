import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";

import { HistoryList } from "@/components/people/history-list";
import { Pager, withQuery } from "@/components/people/pager";
import { PersonHeader } from "@/components/people/person-header";
import { requireHrAccess } from "@/lib/auth/session";
import { listDepartments, listLocations } from "@/lib/data/access/org";
import { listHistory, type AuditTarget } from "@/lib/data/access/audit";
import { getPerson, getPersonAccount, PageLinkRefused } from "@/lib/data/access/people";

import { firstValue, orgNames } from "../../shared";
import { ListChangedNotice, listChangedQuery } from "../../list-changed";

export const metadata: Metadata = { title: "History" };
export const dynamic = "force-dynamic";

export default async function HistoryPage({
  params,
  searchParams,
}: PageProps<"/admin/people/[id]/history">) {
  const { capabilities } = await requireHrAccess();
  const { id } = await params;
  const person = await getPerson(capabilities, id);
  if (!person) notFound();
  const path = `/admin/people/${person.id}/history`;
  const query = await searchParams;
  const before = firstValue(query.before);

  // The account id is used here, on the server, to read the account's events; it is never shown.
  const account = await getPersonAccount(capabilities, person.id);
  const targets: AuditTarget[] = [
    { type: "person", id: person.id },
    ...(account ? [{ type: "membership" as const, id: account.accountId }] : []),
  ];
  let page;
  try {
    page = await listHistory(capabilities, targets, { before });
  } catch (error) {
    if (error instanceof PageLinkRefused) redirect(path);
    throw error;
  }
  // The record the last page ended on has left this list: start again, and say so.
  if (page.listChanged) redirect(withQuery(path, listChangedQuery));
  const org = orgNames(
    await Promise.all([listDepartments(capabilities), listLocations(capabilities)]),
  );

  return (
    <>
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
