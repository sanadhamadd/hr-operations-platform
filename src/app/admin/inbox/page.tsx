import type { Metadata } from "next";

import {
  FaqsToReview,
  OpenQuestions,
  RequestsToDecide,
  UnhelpfulAnswers,
} from "@/components/inbox/inbox-queues";
import { PageHeader } from "@/components/ui/page-header";
import { requireHrAccess } from "@/lib/auth/session";
import { unhelpfulFaqIds } from "@/lib/data/access/analytics";
import { hrQueue } from "@/lib/data/access/approvals";
import { listFaqsForHr, type FaqListing } from "@/lib/data/access/faqs";
import { questionGroups } from "@/lib/data/access/questions";
import { orUnavailable } from "@/lib/data/access/unavailable";

export const metadata: Metadata = { title: "HR Inbox" };
export const dynamic = "force-dynamic";

type Capabilities = Parameters<typeof unhelpfulFaqIds>[0];

/** The most FAQ ids the unhelpful read takes at once; more are read in further batches. */
const idsPerRead = 200;
/** The most FAQs HR's list returns; a list this long may have stopped short. */
const faqListLimit = 500;

/**
 * A queue's items, or null when the records can't be reached: that queue says so, the rest still
 * show. Anything else, a real bug included, is thrown on, never shown as an outage.
 */
function orNull<T>(read: Promise<T>): Promise<T | null> {
  return orUnavailable(read, null);
}

/**
 * The FAQs among `faqs` with at least five "no" answers, checked in batches so none past the
 * read's limit is skipped. A failed batch fails the whole queue rather than showing part of it.
 */
async function unhelpful(caps: Capabilities, faqs: FaqListing[]): Promise<FaqListing[]> {
  const answering = faqs.filter((faq) => faq.status !== "merged");
  const batches = Array.from({ length: Math.ceil(answering.length / idsPerRead) }, (_, index) =>
    answering.slice(index * idsPerRead, (index + 1) * idsPerRead).map((faq) => faq.id),
  );
  const found = new Set(
    (await Promise.all(batches.map((ids) => unhelpfulFaqIds(caps, ids)))).flat(),
  );
  return answering.filter((faq) => found.has(faq.id));
}

export default async function InboxPage() {
  const { capabilities } = await requireHrAccess();

  const [requests, groups, toReview, faqs] = await Promise.all([
    orNull(hrQueue(capabilities)),
    orNull(questionGroups(capabilities, { state: "open" })),
    orNull(listFaqsForHr(capabilities, { status: "needs_review" })),
    orNull(listFaqsForHr(capabilities)),
  ]);
  const unhelpfulFaqs = faqs === null ? null : await orNull(unhelpful(capabilities, faqs));
  const items = (list: FaqListing[] | null) =>
    list === null ? null : list.map(({ id, question }) => ({ id, question }));

  return (
    <>
      <PageHeader
        title="HR Inbox"
        description="Work that needs attention from the HR team, gathered in one place."
      />
      <RequestsToDecide queue={requests} />
      <OpenQuestions groups={groups} />
      <FaqsToReview faqs={items(toReview)} />
      <UnhelpfulAnswers
        faqs={items(unhelpfulFaqs)}
        checkedLimit={faqs !== null && faqs.length >= faqListLimit ? faqs.length : null}
      />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
