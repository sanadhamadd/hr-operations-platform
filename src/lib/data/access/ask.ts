import "server-only";

import { bands } from "@/lib/matching/bands";
import { guards } from "@/lib/matching/guards";

import { loadLocalEmbedder, type Embedder } from "../internal/embeddings";
import {
  askLimitFrom,
  askMatchCapFrom,
  runAsk,
  runHelpful,
  runSettle,
} from "../internal/ask-runner";
import { assertCapabilities, type Capabilities } from "../internal/policy";
import { questionService } from "../internal/privileged/question-service";
import type { Answer, Passage } from "./answers";

/*
 * A member's question to HR's FAQs, for the ask box. It always matches with the frozen bands and
 * guards and the local model: no caller can pass its own, and nothing here falls back to another
 * embedder or to keyword search, since the bands were chosen for this model alone. Every ask that
 * reaches the matcher is recorded once through the question service, with only the FAQ ids the
 * matcher gave this asker in this request. Without the model, or with the limit set wrongly, asking
 * is unavailable and nothing is recorded.
 *
 * A result carries evidence answers from answers.ts, built again for this asker: an FAQ's answer,
 * whether HR is reviewing it, the policy passages it cites and the checked citations; never a
 * score, a band, a guard or a group. A question no FAQ the asker reads answers goes to HR, and
 * the result is clarify, with the related policy passages the asker may read, or out_of_scope
 * when there are none. Neither ever names an FAQ.
 */

export type AskResult =
  | { kind: "answered"; questionId: string; answer: Answer }
  | { kind: "possible"; questionId: string; answers: Answer[] }
  | { kind: "clarify"; passages: Passage[] }
  | { kind: "out_of_scope" }
  | { kind: "invalid"; reason: "too_short" | "too_long" }
  | { kind: "limit"; limit: number }
  | { kind: "busy" }
  /** Too many questions being matched in this process at once: other members' asks, not theirs. */
  | { kind: "crowded" }
  | { kind: "unavailable" };

export type HelpfulResult =
  { kind: "marked"; helpful: boolean } | { kind: "refused" } | { kind: "unavailable" };

export type SettleResult =
  | { kind: "settled"; choice: "answered" | "sent_to_hr" }
  | { kind: "refused" }
  /** Another ask or settle of the same member is still running. */
  | { kind: "busy" }
  | { kind: "unavailable" };

let embedder: Promise<Embedder | null> | undefined;

/**
 * The local model, loaded once per process from EMBEDDING_MODEL_DIR. A failed load is kept as
 * "no model" until the server restarts, so a broken install is not retried on every ask.
 */
function askEmbedder(): Promise<Embedder | null> {
  if (!embedder) {
    const directory = process.env.EMBEDDING_MODEL_DIR;
    embedder = directory
      ? loadLocalEmbedder(directory).catch((error: unknown) => {
          // The cause names a file or the runtime, never a question or a credential.
          const cause = error instanceof Error ? `${error.name}: ${error.message}` : "unknown";
          console.error(
            `The ask box could not load the local model (${cause}); asking is unavailable.`,
          );
          return null;
        })
      : Promise.resolve(null);
  }
  return embedder;
}

let limitWarned = false;

/** ASK_LIMIT_PER_DAY, or null when it is set to anything but a whole number from 1 to 1,000. */
function dailyLimit(): number | null {
  const limit = askLimitFrom(process.env.ASK_LIMIT_PER_DAY);
  if (limit === null && !limitWarned) {
    limitWarned = true;
    console.error(
      "ASK_LIMIT_PER_DAY is not a whole number from 1 to 1,000; asking is unavailable.",
    );
  }
  return limit;
}

let capWarned = false;

/** ASK_MATCH_CAP, or null when it is set to anything but a whole number from 1 to 32. */
function matchCap(): number | null {
  const cap = askMatchCapFrom(process.env.ASK_MATCH_CAP);
  if (cap === null && !capWarned) {
    capWarned = true;
    console.error("ASK_MATCH_CAP is not a whole number from 1 to 32; asking is unavailable.");
  }
  return cap;
}

/** Matches the viewer's question, records it, and returns what the asker may see. */
export async function askQuestion(caps: Capabilities, text: unknown): Promise<AskResult> {
  assertCapabilities(caps);
  return runAsk(caps, text, {
    embedder: askEmbedder,
    settings: { bands, guards },
    questions: questionService,
    dailyLimit: dailyLimit(),
    matchCap: matchCap(),
  });
}

/**
 * The asker's answer to a possible match: one of the FAQs offered answered it, or it goes to HR.
 * `faqId` is only the asker's choice; the question service accepts it only if it was offered.
 */
export async function settleQuestion(
  caps: Capabilities,
  questionId: unknown,
  choice: unknown,
  faqId?: unknown,
): Promise<SettleResult> {
  assertCapabilities(caps);
  return runSettle(
    caps,
    { questionId, choice, faqId },
    { questions: questionService, embedder: askEmbedder },
  );
}

/**
 * The asker's yes or no to "Was this answered?" for a question of theirs that was answered: kept
 * once, and refused alike for a second answer, another member's question or a forged id.
 */
export async function markQuestionHelpful(
  caps: Capabilities,
  questionId: unknown,
  helpful: unknown,
): Promise<HelpfulResult> {
  assertCapabilities(caps);
  return runHelpful(caps, { questionId, helpful }, { questions: questionService });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
