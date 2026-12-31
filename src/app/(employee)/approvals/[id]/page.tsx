import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { DecisionForm } from "@/components/requests/decision-forms";
import { FreshCodeNotice } from "@/components/requests/fresh-code";
import { decidesManagerSteps } from "@/components/requests/results";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { deciderStateLine, nameOf, RequestSummary } from "@/components/requests/request-summary";
import { dayFormat } from "@/components/forms/words";
import { PageHeader } from "@/components/ui/page-header";
import { requireEmployeeAccess } from "@/lib/auth/session";
import { freshProof } from "@/lib/auth/two-factor";
import { openRequestAnswers } from "@/lib/data/access/approvals";
import { AnswersHidden } from "@/components/requests/answers-hidden";
import { requestFreshChanges } from "@/lib/data/access/request-changes";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

import { decideManagerStepAction } from "../actions";

export const metadata: Metadata = { title: "Request to approve" };
export const dynamic = "force-dynamic";

/*
 * A request opened by the requester's manager: waiting on their step, or one whose step they
 * decided. Anyone else, the requester included, is told it doesn't exist, the same as a missing
 * request. HR opens requests on its own pages, so an HR member sees one here only while it waits
 * on them as the requester's manager, and decides it with a code from the last five minutes:
 * without one the page asks for it first and shows no field, as HR's own request page does.
 */
export default async function ApprovalPage({ params }: PageProps<"/approvals/[id]">) {
  const { capabilities, assurance } = await requireEmployeeAccess();
  if (!decidesManagerSteps(capabilities)) notFound();
  const { id } = await params;
  const request = await orUnavailable(openRequestAnswers(capabilities, id));
  if (request === unavailable) return <ReadUnavailable title="Request to approve" />;
  if (!request) notFound();
  const deciding =
    request.stepKind === "manager" && request.stepIndex !== null && request.may.approve;
  // An HR member reaches a manager step here only while it waits on them as the manager. With the
  // answers hidden approve isn't offered, so whose step it is comes from waitingOnViewer.
  if (capabilities.isHr && !deciding && !(request.answersHidden && request.waitingOnViewer)) {
    notFound();
  }
  const page = `/approvals/${request.id}`;
  // An HR member needs a recent code, as the action and the access layer check it.
  const fresh = !capabilities.isHr || freshProof(assurance, requestFreshChanges.decideManagerStep);

  return (
    <>
      <PageHeader
        title={request.formTitle}
        description={`From ${nameOf(request.requesterName)}. Submitted ${dayFormat.format(request.submittedAt)}. ${deciderStateLine(request)}.`}
      />
      <AnswersHidden
        shown={request.answersHidden !== null}
        page="manager"
        waiting={request.state === "pending"}
      />
      <RequestSummary request={request} />
      {deciding && !fresh ? <FreshCodeNotice page={page} /> : null}
      <DecisionForm
        action={decideManagerStepAction}
        binding={
          deciding
            ? {
                id: request.id,
                version: request.version,
                stepIndex: request.stepIndex!,
                stepKind: "manager",
              }
            : null
        }
        open={deciding && fresh}
        heading="Your decision"
        page={page}
        done="/approvals?done=decided"
      />
      <p>
        <Link href="/approvals" prefetch={false}>
          Back to Approvals
        </Link>
      </p>
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
