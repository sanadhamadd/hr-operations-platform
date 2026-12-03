import styles from "./people.module.css";

/**
 * Next and First page links. Paging is forward only. The links go to the same page with the next
 * link added, so they carry no Referer (the layout's referrer policy) and are never logged here.
 */
export function Pager({
  nextHref,
  firstHref,
}: {
  nextHref: string | null;
  firstHref: string | null;
}) {
  if (!nextHref && !firstHref) return null;
  return (
    <nav aria-label="Pages" className={styles.pager}>
      {firstHref ? (
        <a href={firstHref} rel="noreferrer">
          First page
        </a>
      ) : null}
      {nextHref ? (
        <a href={nextHref} rel="noreferrer">
          Next page
        </a>
      ) : null}
    </nav>
  );
}

/** A path with its query, leaving out empty values. */
export function withQuery(path: string, query: Record<string, string | null | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value) params.set(key, value);
  const search = params.toString();
  return search ? `${path}?${search}` : path;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
