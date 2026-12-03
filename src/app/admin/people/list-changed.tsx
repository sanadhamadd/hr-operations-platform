import styles from "./list-changed.module.css";

/** The query value a page is sent back to its first page with when its list changed. */
export const listChangedQuery = { changed: "1" } as const;

/**
 * Shown on a first page reached because the record the previous page ended on left the list
 * (removed, anonymised or moved), so the member knows paging started again.
 */
export function ListChangedNotice({ shown }: { shown: boolean }) {
  if (!shown) return null;
  return (
    <p role="status" className={styles.notice}>
      The list changed while you were paging. This is the first page again.
    </p>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
