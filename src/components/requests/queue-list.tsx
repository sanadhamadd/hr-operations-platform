import Link from "next/link";

import styles from "@/components/forms/forms.module.css";
import { dayFormat } from "@/components/forms/words";
import type { QueuedRequest, RequestQueue } from "@/lib/data/access/approvals";

import { deciderStepWords } from "./labels";
import { nameOf } from "./request-summary";

/**
 * What HR should know of a request in its queue beyond the HR step's decision. A leaver's request
 * at the manager step can only be closed; at the HR step HR may still decide it, so the flag says
 * only that they have left.
 */
export function hrFlag(
  request: Pick<QueuedRequest, "needsManager" | "requesterLeft" | "stepKind">,
) {
  if (request.requesterLeft) {
    return request.stepKind === "manager" ? "They have left: close it" : "They have left";
  }
  if (request.needsManager) return "No manager can decide: move it on or close it";
  return null;
}

/**
 * A queue of requests waiting on a decision, oldest first, each linking to its page. "Nothing
 * waiting." when empty, "Not available right now." when it could not be read, and a note when
 * there are more than one page holds.
 */
export function QueueList({
  queue,
  base,
  flags = false,
}: {
  queue: RequestQueue | null;
  base: "/approvals" | "/admin/requests";
  flags?: boolean;
}) {
  if (queue === null) return <p>Not available right now.</p>;
  if (queue.requests.length === 0) return <p>Nothing waiting.</p>;
  return (
    <>
      <ol className={styles.list}>
        {queue.requests.map((request) => {
          const flag = flags ? hrFlag(request) : null;
          return (
            <li key={request.id}>
              <Link href={`${base}/${request.id}`} prefetch={false}>
                {request.formTitle}
              </Link>
              <span className={styles.meta}>
                From {nameOf(request.requesterName)}, submitted{" "}
                {dayFormat.format(request.submittedAt)}. {deciderStepWords[request.stepKind]} step
                {flag ? `. ${flag}` : ""}.
              </span>
            </li>
          );
        })}
      </ol>
      {queue.full ? (
        <p className={styles.help}>
          Showing the oldest {queue.requests.length}. Decide these to see the rest.
        </p>
      ) : null}
    </>
  );
}

/** Shown on a queue after a decision, a skip or a close returns to it. */
export const doneWords = {
  decided: "Your decision is recorded.",
  skipped: "The manager step was moved on.",
  closed: "The request was closed.",
} as const;

export function DoneNotice({ done }: { done: string | string[] | undefined }) {
  if (typeof done !== "string" || !Object.hasOwn(doneWords, done)) return null;
  return (
    <p role="status" className={styles.status}>
      {doneWords[done as keyof typeof doneWords]}
    </p>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
