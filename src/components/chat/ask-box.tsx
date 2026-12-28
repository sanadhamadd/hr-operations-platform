"use client";

import { useActionState } from "react";
import Link from "next/link";

import { paragraphsOf } from "@/components/policies/policy-view";

import styles from "./chat.module.css";
import {
  formLinkText,
  type ChatAction,
  type ChatResult,
  type ShownFaq,
  type ShownForm,
  type ShownPassage,
} from "./types";

/*
 * The ask box: one question, and what came of it. An answer is the FAQ's answer and the policy
 * passages it cites, each linked to its section; all of it is rendered as text, never as markup. A possible match offers each FAQ with "Yes, this answers it" and one "No, send to HR";
 * the asker's choice is posted with the question's id, and the server keeps it only if that FAQ
 * was offered. After an answer, and after "Yes, this answers it", the box asks "Was this
 * answered?"; the yes or no is kept once, and a no suggests asking in other words.
 */

/**
 * What happens to a question, under the box. The question service keeps its words and asker for
 * 90 days, and HR's view of questions lists groups with a count and words, never who asked.
 */
export const retentionNotice =
  "Your question is kept for 90 days so HR can improve answers. HR sees questions grouped, without your name.";

/** The longest question the box takes; the server checks it again. */
export const questionMaxLength = 300;

/** Text as paragraphs, with single line breaks kept, and never as markup. */
function Paragraphs({ text }: { text: string }) {
  return paragraphsOf(text).map((paragraph, index) => (
    <p key={index}>
      {paragraph.split("\n").map((line, lineIndex) => (
        <span key={lineIndex}>
          {lineIndex > 0 ? <br /> : null}
          {line}
        </span>
      ))}
    </p>
  ));
}

/** Policy passages as text, each headed by a link to its section. */
function Passages({ passages, label }: { passages: readonly ShownPassage[]; label: string }) {
  if (passages.length === 0) return null;
  return (
    <section aria-label={label}>
      {passages.map((passage) => (
        <blockquote key={passage.href} className={styles.passage}>
          <h3>
            <Link href={passage.href} prefetch={false}>
              {passage.title}: {passage.heading}
            </Link>
          </h3>
          <Paragraphs text={passage.body} />
        </blockquote>
      ))}
    </section>
  );
}

/** The form an answer suggests, as a link; nothing when there is none. */
export function SuggestedForm({ form }: { form: ShownForm | null }) {
  if (!form) return null;
  return (
    <p>
      <Link href={form.href} prefetch={false}>
        {formLinkText(form.title)}
      </Link>
    </p>
  );
}

/** Shown above an answer HR is reviewing because a policy it cites changed. */
export const reviewCaution = "This policy changed recently and HR is reviewing this answer.";

function Answer({ faq }: { faq: ShownFaq }) {
  return (
    <>
      <h2 className={styles.question}>{faq.question}</h2>
      {faq.underReview === true ? (
        <p role="note" className={styles.caution}>
          {reviewCaution}
        </p>
      ) : null}
      <Paragraphs text={faq.answer} />
      <Passages passages={faq.passages} label="From the policies" />
      <SuggestedForm form={faq.form} />
    </>
  );
}

const messages: Partial<Record<ChatResult["kind"], string>> = {
  clarify:
    "We couldn't find an answer, so your question has gone to HR. These policy sections may help, or try asking in other words.",
  out_of_scope: "This isn't something the assistant can answer, so your question has gone to HR.",
  refused: "We couldn't record that.",
  busy: "Your last question is still being answered. Please wait a moment.",
  crowded: "Many questions are being asked right now. Please try again in a moment.",
  unavailable: "Asking isn't available right now. Please try again later.",
  forbidden: "This request was refused.",
};

/** The words for a result with no FAQ to show. */
export function messageFor(result: ChatResult): string | null {
  switch (result.kind) {
    case "invalid":
      return result.reason === "too_short"
        ? "Please write a few more words."
        : `Please keep your question to ${questionMaxLength} characters or fewer.`;
    case "limit":
      return `You've reached today's limit of ${result.limit} questions. Please try again tomorrow.`;
    case "settled":
      return result.choice === "answered"
        ? "Thanks, we've noted that this answered it."
        : "Your question has gone to HR.";
    default:
      return messages[result.kind] ?? null;
  }
}

/** What the box says once the asker has said whether the answer helped. */
export const markedMessages = {
  yes: "Thanks for telling us.",
  no: "Thanks for telling us. You could try asking in other words.",
} as const;

/** "Was this answered? Yes / No" for an answered question; one answer, then a thank-you. */
function WasThisAnswered({ questionId, mark }: { questionId: string; mark: ChatAction }) {
  const [marked, submit, pending] = useActionState(mark, null);
  if (marked?.kind === "marked") {
    return <p role="status">{marked.helpful ? markedMessages.yes : markedMessages.no}</p>;
  }
  // A mark that failed for a moment keeps the buttons; a refused one is final.
  const retry = marked?.kind === "unavailable" || marked?.kind === "busy";
  if (marked && !retry) return <p role="status">{messageFor(marked)}</p>;
  return (
    <section aria-label="Was this answered?" className={styles.feedback}>
      {retry ? <p role="status">{messageFor(marked)}</p> : null}
      <p>Was this answered?</p>
      {(["yes", "no"] as const).map((helpful) => (
        <form key={helpful} action={submit}>
          <input type="hidden" name="questionId" value={questionId} />
          <input type="hidden" name="helpful" value={helpful} />
          <button type="submit" disabled={pending}>
            {helpful === "yes" ? "Yes" : "No"}
          </button>
        </form>
      ))}
    </section>
  );
}

function Choices({
  questionId,
  faqs,
  settle,
  mark,
}: {
  questionId: string;
  faqs: readonly ShownFaq[];
  settle: ChatAction;
  mark: ChatAction;
}) {
  const [settled, submit, pending] = useActionState(settle, null);
  // A settle that failed for a moment keeps the choices, so the question can still reach HR.
  const retry = settled?.kind === "unavailable" || settled?.kind === "busy";
  if (settled?.kind === "settled" && settled.choice === "answered") {
    return (
      <>
        <p role="status">{messageFor(settled)}</p>
        <WasThisAnswered questionId={questionId} mark={mark} />
      </>
    );
  }
  if (settled && !retry) return <p role="status">{messageFor(settled)}</p>;
  return (
    <>
      {retry ? <p role="status">{messageFor(settled)}</p> : null}
      <p>These might answer your question.</p>
      <ol className={styles.list}>
        {faqs.map((faq) => (
          <li key={faq.id} className={styles.row}>
            <Answer faq={faq} />
            <form action={submit}>
              <input type="hidden" name="questionId" value={questionId} />
              <input type="hidden" name="choice" value="answered" />
              <input type="hidden" name="faqId" value={faq.id} />
              <button type="submit" disabled={pending}>
                Yes, this answers it
              </button>
            </form>
          </li>
        ))}
      </ol>
      <form action={submit}>
        <input type="hidden" name="questionId" value={questionId} />
        <input type="hidden" name="choice" value="sent_to_hr" />
        <p className={styles.muted}>If none of these answers it, send your question to HR.</p>
        <button type="submit" disabled={pending}>
          No, send to HR
        </button>
      </form>
    </>
  );
}

/** What came of the last question. */
export function AskResult({
  result,
  settle,
  mark,
}: {
  result: ChatResult;
  settle: ChatAction;
  mark: ChatAction;
}) {
  if (result.kind === "answered") {
    return (
      <article className={styles.row}>
        <Answer faq={result.faq} />
        <WasThisAnswered key={result.questionId} questionId={result.questionId} mark={mark} />
      </article>
    );
  }
  if (result.kind === "possible") {
    return (
      <Choices
        key={result.questionId}
        questionId={result.questionId}
        faqs={result.faqs}
        settle={settle}
        mark={mark}
      />
    );
  }
  if (result.kind === "clarify") {
    return (
      <>
        <p role="status">{messageFor(result)}</p>
        <Passages passages={result.passages} label="Related policy sections" />
      </>
    );
  }
  return <p role="status">{messageFor(result)}</p>;
}

export function AskBox({
  ask,
  settle,
  mark,
}: {
  ask: ChatAction;
  settle: ChatAction;
  mark: ChatAction;
}) {
  const [result, submit, pending] = useActionState(ask, null);
  return (
    <>
      <form action={submit} className={styles.form}>
        <label htmlFor="ask-question">Your question</label>
        <textarea
          id="ask-question"
          name="question"
          rows={3}
          maxLength={questionMaxLength}
          required
        />
        <button type="submit" disabled={pending}>
          {pending ? "Asking…" : "Ask"}
        </button>
      </form>
      <p className={styles.muted}>{retentionNotice}</p>
      {result ? <AskResult result={result} settle={settle} mark={mark} /> : null}
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
