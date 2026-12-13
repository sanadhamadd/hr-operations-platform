import { PersonPicker } from "@/components/people/account/person-picker";
import type { PersonName } from "@/components/people/format";
import { withQuery } from "@/components/people/pager";

import { firstValue, validObjectId } from "../../shared";

/*
 * Choosing a person on the account and status pages: a manager, or who the reports move to. The
 * choice travels in the page's query, so each step is a plain link and the forms stay small.
 * Nothing here reads data: each page reads the directory after its own HR check and passes it in.
 */

export type Choice = "manager" | "reassignTo";

export type Choices = {
  pick?: Choice;
  after?: string;
  manager?: string;
  reassignTo?: string;
};

type Query = Record<string, string | string[] | undefined>;

export function readChoices(query: Query): Choices {
  const pick = firstValue(query.pick);
  return {
    pick: pick === "manager" || pick === "reassignTo" ? pick : undefined,
    after: firstValue(query.after),
    manager: validObjectId(firstValue(query.manager)) ?? undefined,
    reassignTo: validObjectId(firstValue(query.reassignTo)) ?? undefined,
  };
}

/** This page with the choices made so far, and the given ones changed. */
export function pageWith(page: string, choices: Choices, set: Partial<Choices>): string {
  const { manager, reassignTo, pick, after } = {
    ...choices,
    pick: undefined,
    after: undefined,
    ...set,
  };
  return withQuery(page, { manager, reassignTo, pick, after });
}

const headings: Record<Choice, string> = {
  manager: "Choose the manager",
  reassignTo: "Choose who their reports move to",
};

export function ChoiceStep({
  page,
  choices,
  pick,
  directory,
  excludeId,
}: {
  page: string;
  choices: Choices;
  pick: Choice;
  directory: { people: { id: string; name?: PersonName }[]; next: string | null };
  excludeId: string;
}) {
  return (
    <>
      <PersonPicker
        heading={headings[pick]}
        people={directory.people}
        excludeId={excludeId}
        chooseHref={(id) => pageWith(page, choices, { [pick]: id })}
        firstHref={choices.after ? pageWith(page, choices, { pick }) : null}
        nextHref={directory.next ? pageWith(page, choices, { pick, after: directory.next }) : null}
      />
      <p>
        <a href={pageWith(page, choices, {})} rel="noreferrer">
          Back
        </a>
      </p>
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
