import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import styles from "@/components/forms/forms.module.css";
import { dayFormat, stateLine, stepStateWords, stepWords } from "@/components/forms/words";
import { PageHeader } from "@/components/ui/page-header";
import { requireEmployeeAccess } from "@/lib/auth/session";
import type { MyDecision } from "@/lib/data/access/requests";
import { getMyRequest } from "@/lib/data/access/requests";
import { answerText } from "@/lib/forms/validate";

export const metadata: Metadata = { title: "Request" };

const outcomeWords: Record<MyDecision["outcome"], string> = {
  approved: "Approved",
  rejected: "Rejected",
  skipped: "Skipped",
  withdrawn: "Withdrawn by you",
  closed: "Closed by HR",
};

/*
 * One of the member's own requests: where it is, their answers on the form version they used,
 * and each decision with its reason. Who decided is not shown, only the step. A request that
 * isn't theirs is not found, the same as one that doesn't exist. Every answer and reason is shown
 * as text, never as markup.
 */
export default async function RequestPage({ params }: PageProps<"/requests/[id]">) {
  const { capabilities } = await requireEmployeeAccess();
  const { id } = await params;
  const request = await getMyRequest(capabilities, id);
  if (!request) notFound();
  const decisionAt = new Map(request.decisions.map((decision) => [decision.stepIndex, decision]));

  return (
    <>
      <PageHeader
        title={request.formTitle}
        description={`Submitted ${dayFormat.format(request.submittedAt)}. ${stateLine(request)}.`}
      />

      <section aria-labelledby="steps">
        <h2 id="steps">Approval steps</h2>
        <ol className={styles.list}>
          {request.steps.map((step, index) => {
            const decision = decisionAt.get(index);
            return (
              <li key={index}>
                <span>
                  {stepWords[step.kind]}:{" "}
                  {decision ? outcomeWords[decision.outcome] : stepStateWords[step.state]}
                  {decision ? `, ${dayFormat.format(decision.at)}` : ""}
                </span>
                {decision?.note ? (
                  <span className={styles.meta}>Reason: {decision.note}</span>
                ) : null}
              </li>
            );
          })}
        </ol>
      </section>

      <section aria-labelledby="answers">
        <h2 id="answers">Your answers</h2>
        {request.answers ? (
          <dl className={styles.answers}>
            {request.fields.map((field) => (
              <div key={field.key} style={{ display: "contents" }}>
                <dt>{field.label}</dt>
                <dd>{answerText(field, request.answers?.[field.key])}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <p>The answers to this request are no longer kept.</p>
        )}
      </section>

      <p>
        <Link href="/requests" prefetch={false}>
          Back to My Requests
        </Link>
      </p>
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
