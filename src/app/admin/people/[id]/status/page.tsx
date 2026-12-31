import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";

import { ManagerForm, ReturnForm, TerminateForm } from "@/components/people/account/forms";
import { Chosen } from "@/components/people/account/person-picker";
import { employmentStatusWord } from "@/components/people/format";
import { PageHeader } from "@/components/ui/page-header";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { requireHrAccess } from "@/lib/auth/session";
import {
  getPerson,
  openPersonRecord,
  listDirectory,
  PageLinkRefused,
} from "@/lib/data/access/people";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

import { firstValue } from "../../shared";
import { editTitle, noPermission, NoForm } from "../edit/shared";
import { ChoiceStep, pageWith, readChoices } from "./choosing";
import { RecordingDown } from "../recording-down";

export const metadata: Metadata = { title: "Status" };
export const dynamic = "force-dynamic";

const rootText =
  "The organisation's root person is changed from the command line or by transferring the root.";

/**
 * A person's employment: their manager, recording that they have left, and bringing a leaver back.
 * Each is a sensitive change behind a recent code. A chosen person who is no longer current is
 * dropped with a message, and the service refuses loops and leavers regardless.
 */
export default async function StatusPage({
  params,
  searchParams,
}: PageProps<"/admin/people/[id]/status">) {
  const { capabilities } = await requireHrAccess();
  const { id } = await params;
  const query = await searchParams;
  const opened = await orUnavailable(openPersonRecord(capabilities, id));
  if (opened === unavailable) return <ReadUnavailable title="Status" />;
  if (!opened) notFound();
  const { person, recordingDown } = opened;
  const page = `/admin/people/${person.id}/status`;
  const back = `/admin/people/${person.id}`;
  const status = person.employmentStatus;
  const header = (
    <>
      <RecordingDown shown={recordingDown} />
      {firstValue(query.saved) === "1" ? <p role="status">Saved.</p> : null}
      <PageHeader
        title={editTitle("Status", person)}
        description={`Employment status: ${employmentStatusWord(status)}.`}
      />
    </>
  );
  const stop = (reason: string) => (
    <>
      {header}
      <NoForm reason={reason} back={back} />
    </>
  );

  if (!capabilities.managesPeople) return stop(noPermission);
  if (person.anonymisedAt) return stop("Anonymised records cannot be changed.");
  if (typeof person.version !== "number") return stop("This record cannot be changed here.");
  const current = status === "active" || status === "on_leave";
  if (!current && status !== "terminated")
    return stop("This person's status cannot be changed here.");
  if (current && !person.managerId) return stop(rootText);

  const choices = readChoices(query);
  if (choices.pick) {
    let directory;
    try {
      directory = await orUnavailable(
        listDirectory(capabilities, { include: "current", after: choices.after }),
      );
    } catch (error) {
      if (error instanceof PageLinkRefused)
        redirect(pageWith(page, choices, { pick: choices.pick }));
      throw error;
    }
    if (directory === unavailable) return <ReadUnavailable title={editTitle("Status", person)} />;
    if (directory.listChanged) redirect(pageWith(page, choices, { pick: choices.pick }));
    return (
      <>
        {header}
        <ChoiceStep
          page={page}
          choices={choices}
          pick={choices.pick}
          directory={directory}
          excludeId={person.id}
        />
      </>
    );
  }

  const chosen = async (chosenId?: string) => {
    if (!chosenId || chosenId === person.id) return null;
    const found = await getPerson(capabilities, chosenId);
    const usable =
      found && !found.anonymisedAt && ["active", "on_leave"].includes(found.employmentStatus ?? "");
    return usable ? found : null;
  };
  const picked = await orUnavailable(
    Promise.all([chosen(choices.manager), chosen(choices.reassignTo)]),
  );
  // Never "that person can no longer be chosen", or the forms without them, when not read.
  if (picked === unavailable) return <ReadUnavailable title={editTitle("Status", person)} />;
  const [manager, reassignTo] = picked;
  const dropped =
    (choices.manager && !manager) || (choices.reassignTo && !reassignTo) ? (
      <p role="alert">That person can no longer be chosen.</p>
    ) : null;
  const kept = { manager: manager?.id, reassignTo: reassignTo?.id };
  const formPage = pageWith(page, kept, {});

  if (status === "terminated") {
    return (
      <>
        {header}
        {dropped}
        <h2>Return this person</h2>
        <Chosen
          label="Manager on return"
          person={manager}
          chooseHref={pageWith(page, kept, { pick: "manager" })}
          ask="Choose their manager on return"
        />
        {manager ? (
          <ReturnForm
            personId={person.id}
            version={person.version}
            managerId={manager.id}
            page={formPage}
          />
        ) : null}
      </>
    );
  }

  const ownRecord = person.id === capabilities.personId;
  return (
    <>
      {header}
      {dropped}
      <h2>Manager</h2>
      <Chosen
        label="New manager"
        person={manager}
        chooseHref={pageWith(page, kept, { pick: "manager" })}
        ask="Choose a new manager"
      />
      {manager ? (
        <ManagerForm
          personId={person.id}
          version={person.version}
          managerId={manager.id}
          page={formPage}
        />
      ) : null}
      <h2>Record leaving</h2>
      {ownRecord ? (
        <p>You cannot record your own leaving here.</p>
      ) : (
        <>
          <Chosen
            label="Their reports move to"
            person={reassignTo}
            chooseHref={pageWith(page, kept, { pick: "reassignTo" })}
            ask="Choose who their reports move to (needed only if they have reports)"
          />
          <TerminateForm
            personId={person.id}
            version={person.version}
            reassignTo={reassignTo?.id}
            reassignHref={pageWith(page, kept, { pick: "reassignTo" })}
            page={formPage}
          />
        </>
      )}
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
