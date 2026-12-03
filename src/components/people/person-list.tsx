import {
  anonymisedLabel,
  displayName,
  employmentStatusWord,
  formatDate,
  personPath,
} from "./format";
import styles from "./people.module.css";

/** The fields a row shows; the directory's listing tier and the team list both carry them. */
export type PersonRow = {
  id: string;
  name?: { given: string; family: string; preferred?: string };
  jobTitle?: string;
  departmentId?: string;
  locationId?: string;
  employmentStatus?: string;
  leftOn?: Date;
  anonymisedAt?: Date;
};

export type OrgNames = { departments: Map<string, string>; locations: Map<string, string> };

/** The anonymised badge, drawn from anonymisedAt only, never from a missing name. */
export function AnonymisedBadge({ anonymisedAt }: { anonymisedAt?: Date | null }) {
  return anonymisedAt ? <span className={styles.badge}>{anonymisedLabel}</span> : null;
}

/** A link to a person's page, labelled with their name or the anonymised label. */
export function PersonLink({ person }: { person: PersonRow }) {
  const href = personPath(person.id);
  const label = <bdi>{displayName(person)}</bdi>;
  // No Referer leaves these pages: the URLs they are on carry paging links.
  return href ? (
    <a href={href} rel="noreferrer" className={styles.name}>
      {label}
    </a>
  ) : (
    <span className={styles.name}>{label}</span>
  );
}

export function PersonList({ people, org }: { people: PersonRow[]; org: OrgNames }) {
  if (people.length === 0) return <p className={styles.empty}>Nobody to show.</p>;
  return (
    <ul className={styles.list}>
      {people.map((person) => (
        <li key={person.id} className={styles.row}>
          <PersonLink person={person} />
          {person.jobTitle && !person.anonymisedAt ? (
            <span className={styles.muted}>
              <bdi>{person.jobTitle}</bdi>
            </span>
          ) : null}
          <span className={styles.muted}>
            <bdi>{org.departments.get(person.departmentId ?? "") ?? "Unknown department"}</bdi>
            {" · "}
            <bdi>{org.locations.get(person.locationId ?? "") ?? "Unknown location"}</bdi>
          </span>
          {person.employmentStatus === "terminated" ? (
            <span className={styles.badge}>
              {employmentStatusWord(person.employmentStatus)}
              {person.leftOn ? ` on ${formatDate(person.leftOn)}` : ""}
            </span>
          ) : person.employmentStatus === "on_leave" ? (
            <span className={styles.badge}>{employmentStatusWord(person.employmentStatus)}</span>
          ) : null}
          <AnonymisedBadge anonymisedAt={person.anonymisedAt} />
        </li>
      ))}
    </ul>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
