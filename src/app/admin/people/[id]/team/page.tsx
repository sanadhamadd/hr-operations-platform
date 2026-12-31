import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";

import { Pager, withQuery } from "@/components/people/pager";
import { PersonList } from "@/components/people/person-list";
import { PersonHeader } from "@/components/people/person-header";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { requireHrAccess } from "@/lib/auth/session";
import { listDepartments, listLocations } from "@/lib/data/access/org";
import { openPersonRecord, listReports, PageLinkRefused } from "@/lib/data/access/people";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

import { firstValue, orgNames } from "../../shared";
import { ListChangedNotice, listChangedQuery } from "../../list-changed";
import { RecordingDown } from "../recording-down";

export const metadata: Metadata = { title: "Team" };
export const dynamic = "force-dynamic";

export default async function TeamPage({
  params,
  searchParams,
}: PageProps<"/admin/people/[id]/team">) {
  const { capabilities } = await requireHrAccess();
  const { id } = await params;
  // The person first, so a mistyped id is not found rather than an empty team.
  const opened = await orUnavailable(openPersonRecord(capabilities, id));
  if (opened === unavailable) return <ReadUnavailable title="Team" />;
  if (!opened) notFound();
  const { person, recordingDown } = opened;
  const path = `/admin/people/${person.id}/team`;
  const query = await searchParams;
  const after = firstValue(query.after);

  let page;
  try {
    page = await orUnavailable(listReports(capabilities, person.id, { after }));
  } catch (error) {
    if (error instanceof PageLinkRefused) redirect(path);
    throw error;
  }
  if (page === unavailable) return <ReadUnavailable title="Team" />;
  // The record the last page ended on has left this list: start again, and say so.
  if (page.listChanged) redirect(withQuery(path, listChangedQuery));
  const lists = await orUnavailable(
    Promise.all([listDepartments(capabilities), listLocations(capabilities)]),
  );
  if (lists === unavailable) return <ReadUnavailable title="Team" />;
  const org = orgNames(lists);

  return (
    <>
      <RecordingDown shown={recordingDown} />
      <PersonHeader
        prefix="Team of"
        person={person}
        description="The people who report directly to this person."
      />
      <ListChangedNotice shown={after === undefined && firstValue(query.changed) === "1"} />
      <PersonList people={page.people} org={org} />
      <Pager
        firstHref={after === undefined ? null : path}
        nextHref={page.next ? withQuery(path, { after: page.next }) : null}
      />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
