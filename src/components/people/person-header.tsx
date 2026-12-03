import styles from "@/components/ui/page-header.module.css";

import { displayName, type PersonName } from "./format";

/** A page heading that names a person, with the name isolated as bidirectional text. */
export function PersonHeader({
  prefix,
  person,
  description,
}: {
  prefix?: string;
  person: { name?: PersonName; anonymisedAt?: Date | string | null };
  description: string;
}) {
  return (
    <header className={styles.header}>
      <h1 className={styles.title}>
        {prefix ? `${prefix} ` : null}
        <bdi>{displayName(person)}</bdi>
      </h1>
      <p className={styles.description}>{description}</p>
    </header>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
