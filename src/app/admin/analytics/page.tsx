import type { Metadata } from "next";

import {
  AnswerRateSection,
  HelpfulnessTable,
  OlderAnswers,
  UnansweredTopics,
  WeeklyQuestions,
} from "@/components/analytics/analytics-sections";
import { PageHeader } from "@/components/ui/page-header";
import { requireHrAccess } from "@/lib/auth/session";
import { answerRate, helpfulnessByFaq, questionOutcomesByWeek } from "@/lib/data/access/analytics";
import { listFaqsForHr, staleAnswerCounts } from "@/lib/data/access/faqs";
import { questionGroups } from "@/lib/data/access/questions";
import { orUnavailable } from "@/lib/data/access/unavailable";

export const metadata: Metadata = { title: "Analytics" };
export const dynamic = "force-dynamic";

/** The most FAQs the helpfulness figure is read for at once. */
const helpfulnessFaqLimit = 200;

/**
 * A figure, or null when the records can't be reached: that section says so and the rest still
 * shows. Anything else, a real bug included, is thrown on, never shown as an outage.
 */
function orNull<T>(read: Promise<T>): Promise<T | null> {
  return orUnavailable(read, null);
}

export default async function AnalyticsPage() {
  const { capabilities } = await requireHrAccess();

  const [weeks, rate, groups, faqs] = await Promise.all([
    orNull(questionOutcomesByWeek(capabilities)),
    orNull(answerRate(capabilities)),
    orNull(questionGroups(capabilities, { state: "open" })),
    orNull(listFaqsForHr(capabilities)),
  ]);
  const rows = (faqs ?? []).map(({ id, question }) => ({ id, question }));
  const counted = rows.slice(0, helpfulnessFaqLimit);
  const [helpfulness, stale] =
    faqs === null
      ? [null, null]
      : await Promise.all([
          orNull(
            helpfulnessByFaq(
              capabilities,
              counted.map(({ id }) => id),
            ),
          ),
          orNull(
            staleAnswerCounts(
              capabilities,
              rows.map(({ id }) => id),
            ),
          ),
        ]);

  return (
    <>
      <PageHeader
        title="Analytics"
        description="How employees' questions are answered, and where answers are missing."
      />
      <WeeklyQuestions weeks={weeks} />
      <AnswerRateSection rate={rate} />
      <UnansweredTopics groups={groups} />
      <HelpfulnessTable
        faqs={counted}
        helpfulness={helpfulness}
        limited={rows.length > counted.length ? rows.length : null}
      />
      <OlderAnswers faqs={rows} stale={stale} />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
