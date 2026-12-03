import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { Pager, withQuery } from "@/components/people/pager";
import { PersonList } from "@/components/people/person-list";
import styles from "@/components/people/people.module.css";
import { PageHeader } from "@/components/ui/page-header";
import { requireHrAccess } from "@/lib/auth/session";
import { listDepartments, listLocations } from "@/lib/data/access/org";
import { listDirectory, PageLinkRefused } from "@/lib/data/access/people";

import { firstValue, orgNames, validObjectId } from "./shared";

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
    page = await listDirectory(capabilities, {
      include,
      departmentId: department,
      after: firstValue(query.after),
    });
  } catch (error) {
    // A stale or edited link starts again from the first page.
    if (error instanceof PageLinkRefused) redirect(firstHref);
    throw error;
  }
  const org = orgNames(
    await Promise.all([listDepartments(capabilities), listLocations(capabilities)]),
  );
  const onFirstPage = firstValue(query.after) === undefined;

  return (
    <>
      <PageHeader
        title="People"
        description="Everyone in the organisation, by name. Open a person for their record, team and history."
      />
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
