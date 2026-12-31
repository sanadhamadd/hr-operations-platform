import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";

import { DisableForm, EnableForm, InviteForm, RoleForm } from "@/components/people/account/forms";
import { Chosen } from "@/components/people/account/person-picker";
import { accountStatusWord, roleWord } from "@/components/people/format";
import { PageHeader } from "@/components/ui/page-header";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { requireHrAccess } from "@/lib/auth/session";
import {
  getMembership,
  getPerson,
  openPersonRecord,
  listDirectory,
  PageLinkRefused,
} from "@/lib/data/access/people";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

import { firstValue } from "../../shared";
import { editTitle, noPermission, NoForm } from "../edit/shared";
import { ChoiceStep, pageWith, readChoices } from "../status/choosing";
import { RecordingDown } from "../recording-down";

export const metadata: Metadata = { title: "Account" };
export const dynamic = "force-dynamic";

/** Why a person without an account cannot be invited, or null when they can. */
function inviteBlocked(person: {
  anonymisedAt?: Date;
  employmentStatus?: string;
  workEmail?: string;
}): string | null {
  if (person.anonymisedAt) return "Anonymised records cannot be invited.";
  if (person.employmentStatus !== "active" && person.employmentStatus !== "on_leave") {
    return "This person has left, so they cannot be invited.";
  }
  if (!person.workEmail) return "This person has no work email to invite.";
  return null;
}

/**
 * A person's account: inviting them, their role, and disabling or enabling it. Each is a sensitive
 * change behind a recent code. The page offers only what the service would allow: never a change to
 * the member's own account, never promotion to hr, and nothing that needs people.manage revoked
 * first, which is done from the command line.
 */
export default async function AccountPage({
  params,
  searchParams,
}: PageProps<"/admin/people/[id]/account">) {
  const { capabilities } = await requireHrAccess();
  const { id } = await params;
  const query = await searchParams;
  const opened = await orUnavailable(openPersonRecord(capabilities, id));
  if (opened === unavailable) return <ReadUnavailable title="Account" />;
  if (!opened) notFound();
  const { person, recordingDown } = opened;
  const page = `/admin/people/${person.id}/account`;
  const back = `/admin/people/${person.id}`;
  const header = (
    <>
      <RecordingDown shown={recordingDown} />
      {firstValue(query.saved) === "1" ? <p role="status">Saved.</p> : null}
      <PageHeader title={editTitle("Account", person)} description="Access to the platform." />
    </>
  );
  if (!capabilities.managesPeople) {
    return (
      <>
        {header}
        <NoForm reason={noPermission} back={back} />
      </>
    );
  }

  const membership = await orUnavailable(getMembership(capabilities, person.id));
  // Never "no account" and an invite form when the account couldn't be read.
  if (membership === unavailable) return <ReadUnavailable title={editTitle("Account", person)} />;
  if (!membership) {
    const blocked = inviteBlocked(person);
    return (
      <>
        {header}
        <p>This person has no account.</p>
        {blocked ? (
          <NoForm reason={blocked} back={back} />
        ) : (
          <InviteForm personId={person.id} page={page} />
        )}
      </>
    );
  }

  const choices = readChoices(query);
  if (choices.pick === "reassignTo") {
    let directory;
    try {
      directory = await orUnavailable(
        listDirectory(capabilities, { include: "current", after: choices.after }),
      );
    } catch (error) {
      if (error instanceof PageLinkRefused)
        redirect(pageWith(page, choices, { pick: "reassignTo" }));
      throw error;
    }
    if (directory === unavailable) return <ReadUnavailable title={editTitle("Account", person)} />;
    if (directory.listChanged) redirect(pageWith(page, choices, { pick: "reassignTo" }));
    return (
      <>
        {header}
        <ChoiceStep
          page={page}
          choices={choices}
          pick="reassignTo"
          directory={directory}
          excludeId={person.id}
        />
      </>
    );
  }

  const facts = (
    <dl>
      <dt>Role</dt>
      <dd>{roleWord(membership.role)}</dd>
      <dt>Account</dt>
      <dd>{accountStatusWord(membership.status)}</dd>
    </dl>
  );
  const account = {
    personId: person.id,
    accountId: membership.accountId,
    version: membership.version,
  };

  if (person.id === capabilities.personId) {
    return (
      <>
        {header}
        {facts}
        <p>You cannot change your own account here.</p>
      </>
    );
  }

  if (membership.status === "disabled") {
    return (
      <>
        {header}
        {facts}
        {person.employmentStatus === "terminated" ? (
          <p>Enabling does not return a leaver; use the status page.</p>
        ) : null}
        <EnableForm {...account} page={page} />
      </>
    );
  }

  if (membership.holdsPeopleManage) {
    return (
      <>
        {header}
        {facts}
        <p>Revoke people.manage from the command line first.</p>
      </>
    );
  }

  const found = choices.reassignTo
    ? await orUnavailable(getPerson(capabilities, choices.reassignTo))
    : null;
  // Never "that person can no longer be chosen", or the forms without them, when not read.
  if (found === unavailable) return <ReadUnavailable title={editTitle("Account", person)} />;
  const reassignTo =
    found &&
    found.id !== person.id &&
    !found.anonymisedAt &&
    ["active", "on_leave"].includes(found.employmentStatus ?? "")
      ? found
      : null;
  const kept = { reassignTo: reassignTo?.id };
  const formPage = pageWith(page, kept, {});
  const reassignHref = pageWith(page, kept, { pick: "reassignTo" });

  return (
    <>
      {header}
      {facts}
      {choices.reassignTo && !reassignTo ? (
        <p role="alert">That person can no longer be chosen.</p>
      ) : null}
      <Chosen
        label="Their reports move to"
        person={reassignTo}
        chooseHref={reassignHref}
        ask="Choose who their reports move to (needed only if they have reports)"
      />
      <h2>Role</h2>
      {membership.role === "hr" ? (
        <p>Moving this member out of hr makes them an employee or a manager.</p>
      ) : null}
      <RoleForm
        {...account}
        role={membership.role}
        reassignTo={reassignTo?.id}
        reassignHref={reassignHref}
        page={formPage}
      />
      <h2>Disable</h2>
      <DisableForm
        {...account}
        reassignTo={reassignTo?.id}
        reassignHref={reassignHref}
        page={formPage}
      />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
