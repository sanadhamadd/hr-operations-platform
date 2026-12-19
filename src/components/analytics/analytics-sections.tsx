import Link from "next/link";
import type { ReactNode } from "react";

import type { AnswerRate, Helpfulness, OutcomeWeek } from "@/lib/data/access/analytics";
import type { StaleAnswerCount } from "@/lib/data/access/faqs";
import type { QuestionGroupListing } from "@/lib/data/access/questions";

import styles from "./analytics.module.css";

/*
 * HR's question figures as plain text tables. A count is shown from five up, as "under 5" below
 * that and not at all for none, exactly as the data layer bands it: nothing here works a number
 * out or adds one up. Weeks are whole ISO weeks, named by their Monday.
 */

type Banded = { count: number | null; countBand: "under_5" | "5_or_more" } | null;

/** A banded count as shown: blank for none, "under 5" without a number, or the count. */
export function figure(value: Banded): string {
  if (value === null) return "";
  return value.count === null ? "under 5" : String(value.count);
}

/**
 * A week's total: exact when every cell is, "at least" the exact cells when one is under five, and
 * not shown when every cell is under five, since "at least" nothing says nothing.
 */
export function totalText(total: OutcomeWeek["total"]): string {
  if ("count" in total) return total.count === 0 ? "" : String(total.count);
  return total.atLeast > 0 ? `at least ${total.atLeast}` : "not shown";
}

const weekFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

/** A week's Monday as a date a reader knows, with the machine date beside it. */
function WeekOf({ start }: { start: Date }) {
  return (
    <>
      Week of <time dateTime={start.toISOString().slice(0, 10)}>{weekFormat.format(start)}</time>
    </>
  );
}

/** The line every figure section opens with. */
export const underFiveNote =
  "A count under 5 is shown as “under 5” without a number, so no one can be singled out.";

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className={styles.section}>
      <h2 id={id}>{title}</h2>
      {children}
    </section>
  );
}

/** What a section shows when its figure could not be read; the rest of the page is unaffected. */
export function NotAvailable() {
  return <p role="status">Not available right now. Try again later.</p>;
}

export function WeeklyQuestions({ weeks }: { weeks: OutcomeWeek[] | null }) {
  return (
    <Section id="weekly-questions" title="Questions per week">
      <p className={styles.note}>
        The last 12 complete weeks. Weeks run from Monday to Sunday (UTC), and the current week is
        counted once it ends. {underFiveNote}
      </p>
      <p className={styles.note}>
        &ldquo;Offered&rdquo; counts every question shown FAQs to choose from, whatever became of
        it: an FAQ chosen, sent to HR, or still open. A week&rsquo;s total is &ldquo;at least&rdquo;
        the counts shown when one of its counts is under 5.
      </p>
      {weeks === null ? (
        <NotAvailable />
      ) : (
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">Week</th>
              <th scope="col" className={styles.figure}>
                Answered outright
              </th>
              <th scope="col" className={styles.figure}>
                Offered
              </th>
              <th scope="col" className={styles.figure}>
                Not answered
              </th>
              <th scope="col" className={styles.figure}>
                Total
              </th>
            </tr>
          </thead>
          <tbody>
            {weeks.map((week) => (
              <tr key={week.weekStart.toISOString()}>
                <th scope="row">
                  <WeekOf start={week.weekStart} />
                </th>
                <td className={styles.figure}>{figure(week.outcomes.answered)}</td>
                <td className={styles.figure}>{figure(week.outcomes.offered)}</td>
                <td className={styles.figure}>{figure(week.outcomes.not_answered)}</td>
                <td className={styles.figure}>{totalText(week.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Section>
  );
}

/** Why the answer rate is withheld, in words a small organisation can act on. */
export const withheldWords: Record<Extract<AnswerRate, { enough: false }>["reason"], string> = {
  too_few:
    "Not shown: fewer than 20 questions were asked in the last 12 weeks, too few for a percentage to say anything.",
  small_weeks:
    "Not shown: in at least one week, one kind of question was asked fewer than 5 times, and a percentage would reveal how many.",
};

export function AnswerRateSection({ rate }: { rate: AnswerRate | null }) {
  return (
    <Section id="answer-rate" title="Answered outright">
      <p className={styles.note}>
        The share of questions in the last 12 complete weeks that an FAQ answered at once, without
        offering a choice.
      </p>
      {rate === null ? (
        <NotAvailable />
      ) : rate.enough ? (
        <p>{rate.answeredOutright.percent}% of questions were answered outright.</p>
      ) : (
        <p>{withheldWords[rate.reason]}</p>
      )}
    </Section>
  );
}

/** How many open topics the page lists; the rest are on the questions page. */
export const topicLimit = 10;

/** Open groups with a count first, largest first; then those under five, most recent first. */
export function topicsInOrder(groups: QuestionGroupListing[]): QuestionGroupListing[] {
  return [...groups]
    .sort(
      (a, b) => (b.count ?? -1) - (a.count ?? -1) || b.updatedOn.getTime() - a.updatedOn.getTime(),
    )
    .slice(0, topicLimit);
}

export function UnansweredTopics({ groups }: { groups: QuestionGroupListing[] | null }) {
  const shown = groups === null ? [] : topicsInOrder(groups);
  return (
    <Section id="unanswered-topics" title="Most asked without an answer">
      <p className={styles.note}>
        Open topics no FAQ answered, by how many asked. {underFiveNote}{" "}
        <Link href="/admin/questions" prefetch={false}>
          All questions
        </Link>
      </p>
      {groups === null ? (
        <NotAvailable />
      ) : shown.length === 0 ? (
        <p>No open topics.</p>
      ) : (
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">Topic</th>
              <th scope="col" className={styles.figure}>
                Asked
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((group) => (
              <tr key={group.id}>
                <td>{group.representative ?? "The words are no longer kept."}</td>
                <td className={styles.figure}>{figure(group)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Section>
  );
}

type FaqRow = { id: string; question: string };

/** The most FAQs HR's list returns: a list this long may have stopped short of them all. */
export const faqListLimit = 500;

/** The FAQs that have a figure, in the FAQ list's order. */
function rowsWith<T>(faqs: FaqRow[], figures: Record<string, T>): (FaqRow & { figure: T })[] {
  return faqs.flatMap((faq) =>
    Object.hasOwn(figures, faq.id) ? [{ ...faq, figure: figures[faq.id]! }] : [],
  );
}

function FaqLink({ faq }: { faq: FaqRow }) {
  return (
    <Link href={`/admin/faq/${faq.id}`} prefetch={false}>
      {faq.question}
    </Link>
  );
}

export function HelpfulnessTable({
  faqs,
  helpfulness,
  limited,
}: {
  faqs: FaqRow[];
  helpfulness: Record<string, Helpfulness> | null;
  /** How many FAQs there are when more than the figure counts, else null. */
  limited: number | null;
}) {
  const rows = helpfulness === null ? [] : rowsWith(faqs, helpfulness);
  return (
    <Section id="helpfulness" title="Whether answers helped">
      <p className={styles.note}>
        Askers&rsquo; replies to &ldquo;Did this answer your question?&rdquo;, counted in the week
        each reply was given, over the last 12 complete weeks. FAQs with no replies are left out.{" "}
        {underFiveNote}
      </p>
      {limited !== null ? (
        <p className={styles.note}>
          Showing the first {faqs.length} FAQs of {limited >= faqListLimit ? "at least " : ""}
          {limited}; the rest are not counted here.
        </p>
      ) : null}
      {helpfulness === null ? (
        <NotAvailable />
      ) : rows.length === 0 ? (
        <p>No replies yet.</p>
      ) : (
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">FAQ</th>
              <th scope="col" className={styles.figure}>
                Yes
              </th>
              <th scope="col" className={styles.figure}>
                No
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td>
                  <FaqLink faq={row} />
                </td>
                <td className={styles.figure}>{figure(row.figure.yes)}</td>
                <td className={styles.figure}>{figure(row.figure.no)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Section>
  );
}

export function OlderAnswers({
  faqs,
  stale,
}: {
  faqs: FaqRow[];
  stale: Record<string, StaleAnswerCount> | null;
}) {
  const rows = stale === null ? [] : rowsWith(faqs, stale);
  return (
    <Section id="older-answers" title="Answers from an older version">
      <p className={styles.note}>
        Questions answered in the last 90 days from a version of the FAQ that has since changed.{" "}
        {underFiveNote}
      </p>
      {faqs.length >= faqListLimit ? (
        <p className={styles.note}>
          At least {faqListLimit} FAQs: older answers are shown for the first {faqListLimit}; any
          past them are left out.
        </p>
      ) : null}
      {stale === null ? (
        <NotAvailable />
      ) : rows.length === 0 ? (
        <p>None.</p>
      ) : (
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">FAQ</th>
              <th scope="col" className={styles.figure}>
                Answers
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td>
                  <FaqLink faq={row} />
                </td>
                <td className={styles.figure}>{figure(row.figure)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Section>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
