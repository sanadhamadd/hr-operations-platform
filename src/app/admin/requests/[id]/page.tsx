import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import formStyles from "@/components/forms/forms.module.css";
import { dayFormat } from "@/components/forms/words";
import { DecisionForm, ReasonForm } from "@/components/requests/decision-forms";
import { deciderStateLine, nameOf, RequestSummary } from "@/components/requests/request-summary";
import { PageHeader } from "@/components/ui/page-header";
import { requireHrAccess } from "@/lib/auth/session";
import { freshChallengePath, freshProof } from "@/lib/auth/two-factor";
import { requestForDecision } from "@/lib/data/access/approvals";
import { requestFreshChanges } from "@/lib/data/access/request-changes";

import { closeRequestAction, decideHrStepAction, skipManagerStepAction } from "../actions";

export const metadata: Metadata = { title: "Request" };
export const dynamic = "force-dynamic";

/** The form whose approval HR applies by hand on the People record. */
const addressChange = "address-change";

/*
 * A request opened by HR: its steps with who decided each, the answers, and what this member may
 * do now. The read decides that: never on their own request, and never the HR step for whoever
 * decided the manager step. A step no manager can decide may be moved on; a leaver's request is
 * closed, never moved on. Every change asks for a recent code, so without one the page asks for it
 * first and shows no field: a note or reason typed and then sent away for a code would be lost,
 * and it is never put in the address or the browser's storage to keep it.
 */
export default async function HrRequestPage({ params }: PageProps<"/admin/requests/[id]">) {
  const { capabilities, assurance } = await requireHrAccess();
  const { id } = await params;
  const request = await requestForDecision(capabilities, id);
  if (!request) notFound();
  const page = `/admin/requests/${request.id}`;
  const binding =
    request.stepIndex !== null && request.stepKind !== null
      ? {
          id: request.id,
          version: request.version,
          stepIndex: request.stepIndex,
          stepKind: request.stepKind,
        }
      : null;
  const deciding = binding?.stepKind === "hr" && request.may.approve;
  const skipping = binding?.stepKind === "manager" && request.may.skip && !request.requesterLeft;
  const closing = binding !== null && request.may.close;
  // The strictest window of the changes this page offers, as the actions and the service check it.
  const fresh = freshProof(assurance, Math.min(...Object.values(requestFreshChanges)));
  const acting = deciding || skipping || closing;

  return (
    <>
      <PageHeader
        title={request.formTitle}
        description={`From ${nameOf(request.requesterName)}. Submitted ${dayFormat.format(request.submittedAt)}. ${deciderStateLine(request)}.`}
      />
      {request.requesterPersonId ? (
        <p>
          <Link href={`/admin/people/${request.requesterPersonId}`} prefetch={false}>
            Open their People record
          </Link>
        </p>
      ) : null}
      {request.form.slug === addressChange ? (
        <p className={formStyles.notice}>
          Approving records the decision only. Change the address on their People record.
        </p>
      ) : null}
      {request.requesterLeft && request.stepKind === "hr" ? (
        <p className={formStyles.notice}>
          They have left the organisation. Close this request unless it still needs HR&apos;s
          decision.
        </p>
      ) : request.requesterLeft ? (
        <p className={formStyles.notice}>
          They have left the organisation. Only HR can end this request, by closing it.
        </p>
      ) : request.needsManager ? (
        <p className={formStyles.notice}>
          No manager can decide this step. Move it on to HR, or close the request.
        </p>
      ) : null}
      <RequestSummary request={request} />

      {acting && !fresh ? (
        <section aria-labelledby="code">
          <h2 id="code">Enter a code to act on this request</h2>
          <p>
            HR&apos;s decisions need a code from the last five minutes. Enter one first, then write
            your note or reason here: what you type isn&apos;t kept if you&apos;re sent for a code
            afterwards.
          </p>
          <p>
            <Link href={freshChallengePath(page)} prefetch={false}>
              Enter a code
            </Link>
          </p>
        </section>
      ) : null}
      <DecisionForm
        action={decideHrStepAction}
        binding={binding}
        open={deciding && fresh}
        heading="HR decision"
        page={page}
        done="/admin/requests?done=decided"
      />
      <ReasonForm
        kind="skip"
        action={skipManagerStepAction}
        binding={binding}
        open={skipping && fresh}
        heading="Move on the manager step"
        page={page}
        done="/admin/requests?done=skipped"
        label="Reason"
        submitLabel="Move on to HR"
      />
      <ReasonForm
        kind="close"
        action={closeRequestAction}
        binding={binding}
        open={closing && fresh}
        heading="Close this request"
        page={page}
        done="/admin/requests?done=closed"
        label="Reason"
        submitLabel="Close request"
      />
      <p>
        <Link href="/admin/requests" prefetch={false}>
          Back to Requests
        </Link>
      </p>
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
