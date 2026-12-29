import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { Pager, withQuery } from "@/components/people/pager";
import { PersonList } from "@/components/people/person-list";
import styles from "@/components/people/people.module.css";
import { PageHeader } from "@/components/ui/page-header";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { requireHrAccess } from "@/lib/auth/session";
import { listDepartments, listLocations } from "@/lib/data/access/org";
import { listDirectory, PageLinkRefused } from "@/lib/data/access/people";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

import { firstValue, orgNames, validObjectId } from "./shared";
import { ListChangedNotice, listChangedQuery } from "./list-changed";

export const metadata: Metadata = { title: "People" };
export const dynamic = "force-dynamic";

export default async function PeoplePage({ searchParams }: PageProps<"/admin/people">) {
  const { capabilities } = await requireHrAccess();
  const query = await searchParams;
  // A malformed filter falls back to the default: current people, every department.
  const include = firstValue(query.include) === "all" ? "all" : "current";
  const department = validObjectId(firstValue(query.department));
  const firstHref = withQuery("/admin/people", {
    include: include === "all" ? "all" : null,
    department,
  });

  let page;
  try {
    page = await orUnavailable(
      listDirectory(capabilities, {
        include,
        departmentId: department,
        after: firstValue(query.after),
      }),
    );
  } catch (error) {
    // A malformed, outdated or edited link starts again from the first page.
    if (error instanceof PageLinkRefused) redirect(firstHref);
    throw error;
  }
  if (page === unavailable) return <ReadUnavailable title="People" />;
  // The record the last page ended on has left this list: start again, and say so.
  if (page.listChanged) {
    redirect(
      withQuery("/admin/people", {
        include: include === "all" ? "all" : null,
        department,
        ...listChangedQuery,
      }),
    );
  }
  const lists = await orUnavailable(
    Promise.all([listDepartments(capabilities), listLocations(capabilities)]),
  );
  if (lists === unavailable) return <ReadUnavailable title="People" />;
  const org = orgNames(lists);
  const onFirstPage = firstValue(query.after) === undefined;

  return (
    <>
      <PageHeader
        title="People"
        description="Everyone in the organisation, by name. Open a person for their record, team and history."
      />
      {capabilities.managesPeople ? (
        <p>
          <Link href="/admin/people/new" prefetch={false} rel="noreferrer">
            Add a person
          </Link>
        </p>
      ) : null}
      <form method="get" action="/admin/people" className={styles.filters}>
        <label>
          Show
          <select name="include" defaultValue={include}>
            <option value="current">Current people</option>
            <option value="all">Everyone, including leavers</option>
          </select>
        </label>
        <label>
          Department
          <select name="department" defaultValue={department ?? ""}>
            <option value="">Every department</option>
            {[...org.departments].map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <button type="submit">Show</button>
      </form>
      <ListChangedNotice shown={onFirstPage && firstValue(query.changed) === "1"} />
      <PersonList people={page.people} org={org} />
      <Pager
        firstHref={onFirstPage ? null : firstHref}
        nextHref={
          page.next
            ? withQuery("/admin/people", {
                include: include === "all" ? "all" : null,
                department,
                after: page.next,
              })
            : null
        }
      />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
