import styles from "@/components/forms/forms.module.css";
import { dayFormat, stateWords } from "@/components/forms/words";
import { anonymisedLabel } from "@/components/people/format";
import type { OpenedRequest, PersonName, RequestForDecision } from "@/lib/data/access/approvals";
import { answerText } from "@/lib/forms/validate";

import { deciderStepWords, noteLabelFor, outcomeWords } from "./labels";

/*
 * A request as a decider sees it: where it is, each step with how it ended and any note, and the
 * requester's answers. Who decided is shown to HR only (the read leaves the name out for anyone
 * else). Every answer and note is shown as text, never as markup.
 */

/** A requester's or decider's name, or the anonymised label. */
export function nameOf(name: PersonName | null): string {
  if (!name) return anonymisedLabel;
  return name.preferred
    ? `${name.preferred} ${name.family} (${name.given})`
    : `${name.given} ${name.family}`;
}

/** One line for where a request is, from a decider's side. */
export function deciderStateLine(
  request: Pick<RequestForDecision, "state" | "stepKind" | "finalAt">,
) {
  if (request.state === "pending") {
    return request.stepKind
      ? `Waiting for the ${deciderStepWords[request.stepKind]} step`
      : "Waiting";
  }
  const day = request.finalAt ? `, ${dayFormat.format(request.finalAt)}` : "";
  return `${stateWords[request.state]}${day}`;
}

export function RequestSummary({ request }: { request: OpenedRequest }) {
  const decisionAt = new Map(request.decisions.map((decision) => [decision.stepIndex, decision]));
  return (
    <>
      <section aria-labelledby="steps">
        <h2 id="steps">Approval steps</h2>
        <ol className={styles.list}>
          {request.steps.map((step, index) => {
            const decision = decisionAt.get(index);
            return (
              <li key={index}>
                <span>
                  {deciderStepWords[step.kind]}:{" "}
                  {decision
                    ? outcomeWords[decision.outcome]
                    : step.state === "pending"
                      ? "Deciding now"
                      : "Not reached yet"}
                  {decision ? `, ${dayFormat.format(decision.at)}` : ""}
                  {decision?.deciderName ? ` by ${nameOf(decision.deciderName)}` : ""}
                </span>
                {decision?.note ? (
                  <span className={styles.meta}>
                    {noteLabelFor(decision.outcome)}: {decision.note}
                  </span>
                ) : null}
              </li>
            );
          })}
        </ol>
      </section>

      <section aria-labelledby="answers">
        <h2 id="answers">Their answers</h2>
        {request.answers ? (
          <dl className={styles.answers}>
            {request.fields.map((field) => (
              <div key={field.key} style={{ display: "contents" }}>
                <dt>{field.label}</dt>
                <dd>{answerText(field, request.answers?.[field.key])}</dd>
              </div>
            ))}
          </dl>
        ) : request.answersHidden ? (
          <p>The answers are hidden while access recording is down.</p>
        ) : (
          <p>The answers to this request are no longer kept.</p>
        )}
      </section>
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
