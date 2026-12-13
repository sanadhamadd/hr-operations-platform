import { displayName, type PersonName } from "@/components/people/format";
import { Pager } from "@/components/people/pager";
import styles from "@/components/people/people.module.css";

/** The person chosen for a role on the page, with the link to choose another, or the link to choose. */
export function Chosen({
  label,
  person,
  chooseHref,
  ask,
}: {
  label: string;
  person: { name?: PersonName } | null;
  chooseHref: string;
  ask: string;
}) {
  return person ? (
    <p>
      {label}: <bdi>{displayName(person)}</bdi>{" "}
      <a href={chooseHref} rel="noreferrer">
        Choose another
      </a>
    </p>
  ) : (
    <p>
      <a href={chooseHref} rel="noreferrer">
        {ask}
      </a>
    </p>
  );
}

/**
 * One page of current people to choose from, for a manager or for who the reports move to. The
 * choice is written into the page's query, so no long list is sent at once. The person being
 * changed is left out; a loop or a leaver is the service's to refuse.
 */
export function PersonPicker({
  heading,
  people,
  excludeId,
  chooseHref,
  firstHref,
  nextHref,
}: {
  heading: string;
  people: readonly { id: string; name?: PersonName }[];
  excludeId: string;
  chooseHref: (id: string) => string;
  firstHref: string | null;
  nextHref: string | null;
}) {
  return (
    <section aria-label={heading}>
      <h2>{heading}</h2>
      <ul className={styles.list}>
        {people
          .filter((person) => person.id !== excludeId)
          .map((person) => (
            <li key={person.id} className={styles.row}>
              <bdi>{displayName(person)}</bdi>{" "}
              <a href={chooseHref(person.id)} rel="noreferrer">
                Choose
              </a>
            </li>
          ))}
      </ul>
      <Pager firstHref={firstHref} nextHref={nextHref} />
    </section>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
