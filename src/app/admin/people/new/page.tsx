import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { displayName } from "@/components/people/format";
import { CreateForm } from "@/components/people/forms/forms";
import { Pager, withQuery } from "@/components/people/pager";
import styles from "@/components/people/people.module.css";
import { PageHeader } from "@/components/ui/page-header";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { requireHrAccess } from "@/lib/auth/session";
import { listDepartments, listLocations } from "@/lib/data/access/org";
import { getPerson, listDirectory, PageLinkRefused } from "@/lib/data/access/people";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

import { blockedReason, noPermission, NoForm } from "../[id]/edit/shared";
import { firstValue, validObjectId } from "../shared";

export const metadata: Metadata = { title: "Add a person" };
export const dynamic = "force-dynamic";

const options = (items: { id: string; name: string }[]) =>
  items.map((item) => ({ value: item.id, label: item.name }));

/**
 * Adding a person, in two steps on one route so no long list is sent at once: choose the new
 * person's manager from a paged list of current people, then fill in the form with that manager
 * shown. A manager who can no longer be chosen sends the member back to the first step.
 */
export default async function NewPersonPage({ searchParams }: PageProps<"/admin/people/new">) {
  const { capabilities } = await requireHrAccess();
  const query = await searchParams;
  const header = (
    <PageHeader title="Add a person" description="A new record, under a current manager." />
  );
  if (!capabilities.managesPeople) {
    return (
      <>
        {header}
        <NoForm reason={noPermission} back="/admin/people" />
      </>
    );
  }

  const asked = firstValue(query.manager);
  const managerId = validObjectId(asked);
  const manager = managerId ? await orUnavailable(getPerson(capabilities, managerId)) : null;
  // Never "that manager can no longer be chosen" when the manager couldn't be read.
  if (manager === unavailable) return <ReadUnavailable title="Add a person" />;
  if (manager && !blockedReason(true, manager)) {
    const lists = await orUnavailable(
      Promise.all([listDepartments(capabilities), listLocations(capabilities)]),
    );
    if (lists === unavailable) return <ReadUnavailable title="Add a person" />;
    const [departments, locations] = lists;
    return (
      <>
        {header}
        <p>
          Manager: <bdi>{displayName(manager)}</bdi>{" "}
          <Link href="/admin/people/new" prefetch={false} rel="noreferrer">
            Choose another
          </Link>
        </p>
        <CreateForm
          managerId={manager.id}
          departments={options(departments)}
          locations={options(locations)}
        />
      </>
    );
  }

  let page;
  try {
    page = await orUnavailable(
      listDirectory(capabilities, { include: "current", after: firstValue(query.after) }),
    );
  } catch (error) {
    if (error instanceof PageLinkRefused) redirect("/admin/people/new");
    throw error;
  }
  if (page === unavailable) return <ReadUnavailable title="Add a person" />;
  if (page.listChanged) redirect("/admin/people/new");

  return (
    <>
      {header}
      {asked !== undefined ? <p role="alert">That manager can no longer be chosen.</p> : null}
      <h2>Choose the new person&apos;s manager</h2>
      <ul className={styles.list}>
        {page.people.map((person) => (
          <li key={person.id} className={styles.row}>
            <bdi>{displayName(person)}</bdi>{" "}
            <a href={withQuery("/admin/people/new", { manager: person.id })} rel="noreferrer">
              Choose
            </a>
          </li>
        ))}
      </ul>
      <Pager
        firstHref={firstValue(query.after) ? "/admin/people/new" : null}
        nextHref={page.next ? withQuery("/admin/people/new", { after: page.next }) : null}
      />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
