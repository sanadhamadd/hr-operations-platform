import type { ReactNode } from "react";

import {
  accountStatusWord,
  employmentStatusWord,
  formatDate,
  formatMoment,
  personPath,
  roleWord,
} from "./format";
import type { OrgNames } from "./person-list";
import styles from "./people.module.css";

/** An audit event as the history read returns it. */
export type HistoryEvent = {
  id: string;
  at: Date;
  action: string;
  actor: Record<string, unknown>;
  target: { type: string; id: string };
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
};

/*
 * Events are shown through an allow-list. A field has a formatter here, or it is summed up as
 * "Other details changed" with no name and no value: factor ids, request ids, account ids, reset
 * and grant details, and anything added to events later never reach the page. The event's target
 * is the page's own subject (the person or their account), so it is never shown either.
 */

const actionWords: Record<string, string> = {
  "person.create": "Person added",
  "person.update": "Person changed",
  "membership.create": "Account created",
  "membership.role": "Role changed",
  "membership.status": "Account status changed",
  "membership.invite_requested": "Invitation requested",
  "membership.enable_requested": "Re-enabling requested",
};

/** The names of fields an event may list as changed, including those whose values are not kept. */
const fieldLabels: Record<string, string> = {
  name: "Name",
  jobTitle: "Job title",
  departmentId: "Department",
  locationId: "Location",
  startDate: "Start date",
  employmentStatus: "Employment status",
  leftOn: "Leaving date",
  managerId: "Manager",
  authUserId: "Account link",
  role: "Role",
  status: "Account status",
};

type Formatter = (value: unknown, org: OrgNames) => ReactNode;

function idLink(value: unknown): ReactNode {
  if (value === null || value === undefined) return "None";
  const href = personPath(value);
  return href ? (
    <a href={href} rel="noreferrer">
      Person {String(value)}
    </a>
  ) : (
    "Unknown"
  );
}

function orgName(names: Map<string, string>, fallback: string, value: unknown): ReactNode {
  return typeof value === "string" ? <bdi>{names.get(value) ?? fallback}</bdi> : fallback;
}

/** The fields whose values are shown, each through its own formatter. */
const formatters: Record<string, Formatter> = {
  employmentStatus: (value) => employmentStatusWord(value),
  role: (value) => roleWord(value),
  status: (value) => accountStatusWord(value),
  departmentId: (value, org) => orgName(org.departments, "Unknown department", value),
  locationId: (value, org) => orgName(org.locations, "Unknown location", value),
  managerId: (value) => idLink(value),
  startDate: (value) => (value === null ? "None" : formatDate(value)),
  leftOn: (value) => (value === null ? "None" : formatDate(value)),
  version: (value) => (typeof value === "number" ? String(value) : "Unknown"),
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function actionWord(action: unknown): string {
  return typeof action === "string" && Object.hasOwn(actionWords, action)
    ? actionWords[action]
    : "Change";
}

/** A person actor links to their page by id; the command line and anything else have no link. */
export function Actor({ actor }: { actor: unknown }) {
  if (isRecord(actor) && actor.kind === "person" && personPath(actor.personId)) {
    return <>{idLink(actor.personId)}</>;
  }
  if (isRecord(actor) && actor.kind === "cli") return <>Command line</>;
  return <>System</>;
}

/** The change lines of one event: shown fields with before and after, then a summary. */
function changeLines(event: HistoryEvent, org: OrgNames): ReactNode[] {
  const before = isRecord(event.before) ? event.before : {};
  const after = isRecord(event.after) ? event.after : {};
  const lines: ReactNode[] = [];
  let other = false;

  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  for (const key of keys) {
    if (key === "changed") continue;
    const format = Object.hasOwn(formatters, key) ? formatters[key] : undefined;
    if (!format) {
      other = true;
      continue;
    }
    const label = key === "version" ? "Version" : fieldLabels[key];
    lines.push(
      <li key={key}>
        {label}:{" "}
        {Object.hasOwn(before, key) ? (
          <>
            {format(before[key], org)} {"→"}{" "}
          </>
        ) : null}
        {Object.hasOwn(after, key) ? format(after[key], org) : "removed"}
      </li>,
    );
  }

  // The fields an event lists as changed, by name only; a value is never read from this list.
  const named: string[] = [];
  for (const field of Array.isArray(after.changed) ? after.changed : []) {
    if (typeof field !== "string" || !Object.hasOwn(fieldLabels, field)) other = true;
    // A field whose values the event keeps and this page formats is already shown above.
    else if (!(keys.includes(field) && Object.hasOwn(formatters, field))) named.push(field);
  }
  if (named.length > 0) {
    lines.push(
      <li key="changed">Changed: {named.map((field) => fieldLabels[field]).join(", ")}</li>,
    );
  }
  if (other) lines.push(<li key="other">Other details changed</li>);
  return lines;
}

export function HistoryList({ events, org }: { events: HistoryEvent[]; org: OrgNames }) {
  if (events.length === 0) return <p className={styles.empty}>No recorded changes.</p>;
  return (
    <ol className={styles.list}>
      {events.map((event) => (
        <li key={event.id} className={styles.row}>
          <span className={styles.name}>{actionWord(event.action)}</span>
          <span className={styles.muted}>
            {formatMoment(event.at)} by <Actor actor={event.actor} />
          </span>
          <ul className={styles.changes}>{changeLines(event, org)}</ul>
        </li>
      ))}
    </ol>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
