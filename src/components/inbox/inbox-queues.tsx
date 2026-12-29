import Link from "next/link";
import type { ReactNode } from "react";

import styles from "@/components/analytics/analytics.module.css";
import { figure, NotAvailable, underFiveNote } from "@/components/analytics/analytics-sections";
import { hrFlag } from "@/components/requests/queue-list";
import type { RequestQueue } from "@/lib/data/access/approvals";
import type { QuestionGroupListing } from "@/lib/data/access/questions";

/*
 * HR's inbox: four queues of work that already exists as data, each plain text, each saying
 * "Nothing waiting." when it is empty and "Not available right now." when it could not be read.
 * Nothing here is a form: each item links to the page where the work is done.
 */

type FaqItem = { id: string; question: string };

function Queue({
  id,
  title,
  note,
  children,
}: {
  id: string;
  title: string;
  note: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={id} className={styles.section}>
      <h2 id={id}>{title}</h2>
      <p className={styles.note}>{note}</p>
      {children}
    </section>
  );
}

const nothingWaiting = <p>Nothing waiting.</p>;

/** The most open groups the groups read returns, and the most FAQs HR's list returns. */
const groupListLimit = 200;
const faqListLimit = 500;

const dayFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

/** Open groups, the most recently opened first. */
export function newestFirst(groups: QuestionGroupListing[]): QuestionGroupListing[] {
  return [...groups].sort((a, b) => b.createdOn.getTime() - a.createdOn.getTime());
}

export function OpenQuestions({ groups }: { groups: QuestionGroupListing[] | null }) {
  return (
    <Queue
      id="open-questions"
      title="Open questions"
      note={
        <>
          Topics no FAQ answered, the most recently opened first. {underFiveNote}{" "}
          <Link href="/admin/questions" prefetch={false}>
            All questions
          </Link>
        </>
      }
    >
      {groups === null ? (
        <NotAvailable />
      ) : groups.length === 0 ? (
        nothingWaiting
      ) : (
        <>
          {groups.length >= groupListLimit ? (
            <p className={styles.note}>
              Showing the newest {groupListLimit} open topics; there may be more.
            </p>
          ) : null}
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col">Topic</th>
                <th scope="col">Opened</th>
                <th scope="col" className={styles.figure}>
                  Asked
                </th>
              </tr>
            </thead>
            <tbody>
              {newestFirst(groups).map((group) => (
                <tr key={group.id}>
                  <td>{group.representative ?? "The words are no longer kept."}</td>
                  <td>
                    <time dateTime={group.createdOn.toISOString().slice(0, 10)}>
                      {dayFormat.format(group.createdOn)}
                    </time>
                  </td>
                  <td className={styles.figure}>{figure(group)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </Queue>
  );
}

function FaqList({ faqs }: { faqs: FaqItem[] }) {
  return (
    <ul>
      {faqs.map((faq) => (
        <li key={faq.id}>
          <Link href={`/admin/faq/${faq.id}`} prefetch={false}>
            {faq.question}
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function FaqsToReview({ faqs }: { faqs: FaqItem[] | null }) {
  return (
    <Queue
      id="faqs-to-review"
      title="FAQs to review"
      note={
        <>
          FAQs a policy publish marked for review, until each is confirmed or edited.{" "}
          <Link href="/admin/faq?status=needs_review" prefetch={false}>
            Open in the FAQ list
          </Link>
        </>
      }
    >
      {faqs === null ? (
        <NotAvailable />
      ) : faqs.length === 0 ? (
        nothingWaiting
      ) : (
        <>
          {faqs.length >= faqListLimit ? (
            <p className={styles.note}>Showing the first {faqListLimit}; there may be more.</p>
          ) : null}
          <FaqList faqs={faqs} />
        </>
      )}
    </Queue>
  );
}

export function UnhelpfulAnswers({
  faqs,
  checkedLimit,
}: {
  faqs: FaqItem[] | null;
  /** The number of FAQs checked when the FAQ list stopped at its limit, else null. */
  checkedLimit: number | null;
}) {
  return (
    <Queue
      id="unhelpful-answers"
      title="Answers marked unhelpful"
      note={
        <>
          FAQs that at least five askers said did not answer their question, over the last 12
          complete weeks; the current week is counted once it ends.
          {checkedLimit === null ? null : ` Only the first ${checkedLimit} FAQs are checked.`}
        </>
      }
    >
      {faqs === null ? (
        <NotAvailable />
      ) : faqs.length === 0 ? (
        nothingWaiting
      ) : (
        <FaqList faqs={faqs} />
      )}
    </Queue>
  );
}

/**
 * The requests waiting on HR: a count; how many have no manager to decide, which HR may move on or
 * close; how many are from people who have left; and the oldest few, each with its flag.
 */
export function RequestsToDecide({ queue }: { queue: RequestQueue | null }) {
  const left = queue?.requests.filter((request) => request.requesterLeft).length ?? 0;
  const noManager =
    queue?.requests.filter((request) => !request.requesterLeft && request.needsManager).length ?? 0;
  const ofWhich = [
    noManager > 0 ? `${noManager} with no manager to decide (move on or close)` : "",
    left > 0 ? `${left} from people who have left` : "",
  ].filter(Boolean);
  const count = queue ? `${queue.requests.length}${queue.full ? " or more" : ""}` : "";
  return (
    <Queue
      id="requests-to-decide"
      title="Requests to decide"
      note={
        <>
          Requests at the HR step, and those only HR can end, oldest first.{" "}
          <Link href="/admin/requests" prefetch={false}>
            All requests
          </Link>
        </>
      }
    >
      {queue === null ? (
        <NotAvailable />
      ) : queue.requests.length === 0 ? (
        nothingWaiting
      ) : (
        <>
          <p>
            {count} waiting
            {ofWhich.length > 0 ? `, of which ${ofWhich.join(" and ")}` : ""}.
          </p>
          <ul>
            {queue.requests.slice(0, 5).map((request) => (
              <li key={request.id}>
                <Link href={`/admin/requests/${request.id}`} prefetch={false}>
                  {request.formTitle}
                </Link>
                , submitted {dayFormat.format(request.submittedAt)}
                {hrFlag(request) ? ` (${hrFlag(request)})` : ""}
              </li>
            ))}
          </ul>
        </>
      )}
    </Queue>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
