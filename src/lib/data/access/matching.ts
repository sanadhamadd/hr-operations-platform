import "server-only";

import { bands, checkedBands, type Bands } from "@/lib/matching/bands";
import {
  guards,
  loweringGuards,
  lowerOnly,
  type GuardName,
  type Guards,
} from "@/lib/matching/guards";

import type { Capabilities } from "../internal/policy";
import type { Embedder } from "../internal/embeddings";
import { vectorSearch } from "./retrieval";

/*
 * Matches a member's question to an FAQ they may read, by vector search, the retriever the
 * evaluation chose. It reads only through vectorSearch, so the same audience filter, merged-FAQ
 * rule and re-read apply, and it writes nothing: a match never attaches a phrasing or counts an
 * ask by itself. The only model call is the question's own embedding by `embedder`, the local
 * model; nothing here uses the network.
 *
 * - answered: the top FAQ scores in the high band and no guard lowers it;
 * - possible: the top FAQ scores at least the possible band, or a guard lowered it; up to three
 *   FAQs at or above the possible band are offered for the asker to confirm;
 * - not_answered: no FAQ reaches the possible band.
 *
 * On every state, `sections` names at most three policy sections from the same search at or above
 * the possible band, best first, so a question no FAQ answers can point at related policy text.
 *
 * A match carries ids and scores only. The caller reads each FAQ through faqs.ts to show it;
 * when that read finds nothing (merged, or its audiences changed since), the caller shows the
 * question as not answered, or drops that candidate, and never shows anything it did not read.
 */

export type MatchState = "answered" | "possible" | "not_answered";

export type Match = {
  state: MatchState;
  band: "high" | "possible" | "low";
  /** The top FAQ, for answered and possible; null for not_answered. */
  faqId: string | null;
  score: number | null;
  /** For possible only: at most three FAQs at or above the possible band, best first. */
  candidates: { faqId: string; score: number }[];
  /** The guards that lowered a high-band score to possible. */
  loweredBy: GuardName[];
  /** At most three policy sections at or above the possible band, best first, on every state. */
  sections: { policyId: string; sectionId: string; score: number }[];
};

export type MatchSettings = { bands: Bands; guards: Guards };

/** The most FAQs offered for the asker to choose from. */
export const candidateLimit = 3;

const notAnswered: Match = {
  state: "not_answered",
  band: "low",
  faqId: null,
  score: null,
  candidates: [],
  loweredBy: [],
  sections: [],
};

/** The FAQ that answers `question` for the viewer, or those that might, by the bands. */
export async function match(
  caps: Capabilities,
  question: unknown,
  embedder: Embedder,
  settings: MatchSettings = { bands, guards },
): Promise<Match> {
  const { high, possible } = checkedBands(settings.bands);
  if (embedder.model !== settings.bands.model) {
    throw new Error(`The bands are for ${settings.bands.model}, not ${embedder.model}.`);
  }
  const results = await vectorSearch(caps, question, embedder);
  const faqs = results.flatMap((result) => (result.kind === "faq" ? [result] : []));
  const sections = results
    .flatMap((result) => (result.kind === "policy_section" ? [result] : []))
    .filter((section) => section.score >= possible)
    .slice(0, candidateLimit)
    .map((section) => ({
      policyId: section.id,
      sectionId: section.sectionId,
      score: section.score,
    }));
  const top = faqs[0];
  if (!top || top.score < possible) return { ...notAnswered, sections };

  const confident = high !== null && top.score >= high;
  const lowered = confident
    ? loweringGuards(
        String(question),
        results.map((result) =>
          result.kind === "faq"
            ? { kind: "faq", id: result.id, score: result.score, status: result.status }
            : { kind: "policy_section", id: result.id, score: result.score },
        ),
        settings.guards,
      )
    : [];
  const band = lowerOnly(confident ? "high" : "possible", lowered.length > 0 ? "possible" : "high");
  if (band === "high") {
    return { ...notAnswered, state: "answered", band, faqId: top.id, score: top.score, sections };
  }
  return {
    state: "possible",
    band: "possible",
    faqId: top.id,
    score: top.score,
    candidates: faqs
      .filter((faq) => faq.score >= possible)
      .slice(0, candidateLimit)
      .map((faq) => ({ faqId: faq.id, score: faq.score })),
    loweredBy: lowered,
    sections,
  };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
