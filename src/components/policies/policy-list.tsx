import Link from "next/link";

import type { PolicyListing, PolicyVersionEntry } from "@/lib/data/access/policies";

import styles from "./policies.module.css";

const dateTime = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" });

export function formatWhen(value: Date): string {
  return dateTime.format(value);
}

/** Every policy, with its published version and whether a draft is waiting. */
export function PolicyList({ policies }: { policies: readonly PolicyListing[] }) {
  if (policies.length === 0) return <p>No policies yet.</p>;
  return (
    <table className={styles.table}>
      <thead>
        <tr>
          <th scope="col">Policy</th>
          <th scope="col">Published</th>
          <th scope="col">Draft</th>
        </tr>
      </thead>
      <tbody>
        {policies.map((policy) => (
          <tr key={policy.id}>
            <td>
              <Link href={`/admin/policies/${policy.id}`} prefetch={false}>
                {policy.title}
              </Link>
            </td>
            <td>
              {policy.publishedNumber === null
                ? "Not published"
                : `Version ${policy.publishedNumber}`}
            </td>
            <td>{policy.hasDraft ? "Draft waiting" : "None"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** A policy's published versions, newest first: number, who published it, when, and the note. */
export function VersionList({
  policyId,
  versions,
}: {
  policyId: string;
  versions: readonly PolicyVersionEntry[];
}) {
  if (versions.length === 0) return <p>This policy has not been published yet.</p>;
  return (
    <table className={styles.table}>
      <thead>
        <tr>
          <th scope="col">Version</th>
          <th scope="col">Published</th>
          <th scope="col">By account</th>
          <th scope="col">What changed</th>
        </tr>
      </thead>
      <tbody>
        {versions.map((version) => (
          <tr key={version.id}>
            <td>
              <Link href={`/admin/policies/${policyId}/history/${version.number}`} prefetch={false}>
                Version {version.number}
              </Link>
            </td>
            <td>{formatWhen(version.publishedAt)}</td>
            <td>
              <code>{version.publishedBy}</code>
            </td>
            <td>{version.changeNote}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
