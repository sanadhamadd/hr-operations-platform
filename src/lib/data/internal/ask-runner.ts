import type { AskResult, SettleResult } from "../access/ask";
import { actingUserFor } from "../access/acting-user";
import { buildAnswer, relatedPassages, type Answer } from "../access/answers";
import { match, type MatchSettings } from "../access/matching";
import { grouping as groupingSetting, type Grouping } from "@/lib/matching/grouping";

import type { Embedder } from "./embeddings";
import { questionLimits } from "./migrations/0017-questions";
import { assertCapabilities, DataUnavailable, type Capabilities } from "./policy";
import { QuestionServiceError, type QuestionService } from "./privileged/question-service";

/*
 * The ask box's steps, with what they depend on passed in: askQuestion in access/ask.ts calls it
 * with the frozen bands, the local model and the question service, and the data tests with a
 * model-free embedder and their own service. Nothing outside the data layer can reach it, so no
 * page can match with other bands.
 *
 * An ask is refused before it costs anything, in this order: words too short or too long, asking
 * unavailable, another ask of the same member still running here, the day's limit, and too many
 * matches already running in this process; only then is the question embedded and matched. Each
 * FAQ the match names is built into an evidence answer for this asker, its citations checked, and
 * only those that build are shown and recorded. A question none answers is recorded as not
 * answered, so it goes to HR, and the asker sees the related policy sections the same search
 * found (clarify) or that nothing was found (out_of_scope).
 */

/** The daily limit when ASK_LIMIT_PER_DAY is not set. */
export const defaultAskLimit = 30;
const highestAskLimit = 1_000;

/** The daily limit `value` sets: the default when unset, null when it is anything but 1-1,000. */
export function askLimitFrom(value: string | undefined): number | null {
  if (value === undefined || value.trim() === "") return defaultAskLimit;
  if (!/^\d+$/.test(value.trim())) return null;
  const limit = Number(value.trim());
  return limit >= 1 && limit <= highestAskLimit ? limit : null;
}

export type AskDependencies = {
  /** The model, or null when it is not there. */
  embedder: () => Promise<Embedder | null>;
  settings: MatchSettings;
  questions: () => Pick<QuestionService, "recordAsk" | "asksToday">;
  /** The day's limit, or null when it is set wrongly and asking is unavailable. */
  dailyLimit: number | null;
  /** How long embedding and matching may take; askTimeLimitMs unless a test sets it. */
  timeLimitMs?: number;
  /** How long a timed-out match may still hold its member and slot; askHoldCeilingMs unless set. */
  holdCeilingMs?: number;
  /** How many matches may run at once in this process; askMatchCap unless a test sets it. */
  matchCap?: number;
};

/** How long a question's embedding and match may take before the ask is given up. */
export const askTimeLimitMs = 10_000;

/**
 * How long a match that outlived its time limit keeps its member busy and its slot taken. The
 * model call cannot be cancelled, so until it settles a new ask would only add to the load; past
 * this ceiling the member and the slot are freed anyway, so a hung call never locks anyone out.
 */
export const askHoldCeilingMs = 60_000;

/**
 * Matches that may run at once in this process, timed-out ones still running included: each
 * embeds on the server's CPU, so more at once only make every ask slower.
 */
export const askMatchCap = 4;

/** `work`'s result, or null once `limitMs` has passed; a late failure is then ignored. */
async function within<T>(work: Promise<T>, limitMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), limitMs)));
  work.catch(() => {});
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Members with an ask running in this process: a second at once is told to wait. */
const running = new Set<string>();
/** Matches running in this process, timed-out ones included until they settle or the ceiling. */
let matching = 0;

/** Calls `free` once, when `work` settles or `ceilingMs` passes, whichever comes first. */
function freeWhenSettled(work: Promise<unknown>, ceilingMs: number, free: () => void): void {
  let freed = false;
  const once = () => {
    if (freed) return;
    freed = true;
    clearTimeout(timer);
    free();
  };
  const timer = setTimeout(once, ceilingMs);
  timer.unref?.();
  work.then(once, once);
}

/** The words the asker typed, spaces collapsed, as the question service will keep them. */
function wordsOf(text: unknown): string | { reason: "too_short" | "too_long" } {
  const words = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  if (words.length < questionLimits.textMin) return { reason: "too_short" };
  if (words.length > questionLimits.text) return { reason: "too_long" };
  return words;
}

/**
 * The evidence answers for the FAQs, built for the asker, in the order given, without any that no
 * longer read and without repeats (two merged ids can lead to one FAQ).
 */
async function answersFor(caps: Capabilities, ids: readonly string[]): Promise<Answer[]> {
  const found: Answer[] = [];
  for (const id of ids) {
    const answer = await buildAnswer(caps, id);
    if (!answer || found.some((shown) => shown.faq.id === answer.faq.id)) continue;
    found.push(answer);
  }
  return found;
}

export async function runAsk(
  caps: Capabilities,
  text: unknown,
  dependencies: AskDependencies,
): Promise<AskResult> {
  assertCapabilities(caps);
  const words = wordsOf(text);
  if (typeof words !== "string") return { kind: "invalid", reason: words.reason };
  const limit = dependencies.dailyLimit;
  if (limit === null) return { kind: "unavailable" };
  const embedder = await dependencies.embedder();
  if (!embedder) return { kind: "unavailable" };

  const member = caps.authUserId;
  if (running.has(member)) return { kind: "busy" };
  running.add(member);
  // Set when the match outlives its time limit: the member is then freed only once it settles.
  let stillMatching: Promise<void> | null = null;
  try {
    const questions = dependencies.questions();
    const acting = actingUserFor(caps);
    // A first check, so an ask past the limit never reaches the model; recordAsk checks again,
    // and only its check holds when asks arrive at once.
    if ((await questions.asksToday(acting)) >= limit) return { kind: "limit", limit };

    // The slot is checked and taken with no await between, so two asks cannot both take the last.
    if (matching >= (dependencies.matchCap ?? askMatchCap)) return { kind: "busy" };
    matching += 1;
    const work = Promise.resolve().then(() => match(caps, words, embedder, dependencies.settings));
    // The slot is freed only when the match itself ends, even past the time limit, or at the
    // ceiling; `ended` then frees a member whose ask gave up on it.
    const ended = new Promise<void>((resolve) =>
      freeWhenSettled(work, dependencies.holdCeilingMs ?? askHoldCeilingMs, () => {
        matching -= 1;
        resolve();
      }),
    );
    // Past the time limit the ask is unavailable and nothing is recorded; the member stays busy
    // until the match running on settles (see the finally below).
    const found = await within(work, dependencies.timeLimitMs ?? askTimeLimitMs);
    if (!found) {
      stillMatching = ended;
      return { kind: "unavailable" };
    }
    let result: AskResult | null = null;
    let input:
      | { outcome: "answered"; faqId: string }
      | { outcome: "possible"; candidateIds: string[] }
      | { outcome: "not_answered" } = { outcome: "not_answered" };
    if (found.state === "answered" && found.faqId !== null) {
      const [answer] = await answersFor(caps, [found.faqId]);
      if (answer) {
        result = { kind: "answered", answer };
        input = { outcome: "answered", faqId: answer.faq.id };
      }
    } else if (found.state === "possible") {
      const answers = await answersFor(
        caps,
        found.candidates.map((candidate) => candidate.faqId),
      );
      if (answers.length > 0) {
        result = { kind: "possible", questionId: "", answers };
        input = { outcome: "possible", candidateIds: answers.map((answer) => answer.faq.id) };
      }
    }

    // No FAQ the asker reads: the sections the same search found, each read and checked again.
    if (!result) {
      const passages = await relatedPassages(caps, found.sections);
      result = passages.length > 0 ? { kind: "clarify", passages } : { kind: "out_of_scope" };
    }

    const { questionId } = await questions.recordAsk(
      acting,
      { text: words, ...input },
      // The same model groups an unanswered question by meaning.
      { dailyLimit: limit, embedder },
    );
    return result.kind === "possible" ? { ...result, questionId } : result;
  } catch (error) {
    if (error instanceof QuestionServiceError) {
      if (error.code === "rate_limited") return { kind: "limit", limit };
      if (error.code === "busy" || error.code === "conflict") return { kind: "busy" };
      if (error.code === "not_authorized") return { kind: "unavailable" };
    }
    if (error instanceof DataUnavailable) return { kind: "unavailable" };
    throw error;
  } finally {
    if (stillMatching) {
      void stillMatching.then(() => running.delete(member));
    } else {
      running.delete(member);
    }
  }
}

/** How long a settle waits for the model before grouping a question by its words. */
export const settleModelWaitMs = 2_000;

export async function runSettle(
  caps: Capabilities,
  input: { questionId: unknown; choice: unknown; faqId?: unknown },
  dependencies: {
    questions: () => Pick<QuestionService, "settleAsk">;
    /** The model, to group a question sent to HR by meaning; without it, by its words. */
    embedder?: () => Promise<Embedder | null>;
    /** The question service's grouping setting; grouping.ts's unless a test sets its own. */
    grouping?: Grouping;
  },
): Promise<SettleResult> {
  assertCapabilities(caps);
  const { questionId, choice, faqId } = input;
  if (typeof questionId !== "string" || (choice !== "answered" && choice !== "sent_to_hr")) {
    return { kind: "refused" };
  }
  if (choice === "answered" && typeof faqId !== "string") return { kind: "refused" };
  try {
    // The model is only for grouping by meaning: with that off it is never waited for, and a load
    // that takes too long leaves the question grouped by its words, as the question service does
    // with a slow embed or search.
    const byMeaning = (dependencies.grouping ?? groupingSetting).joinThreshold !== null;
    const embedder =
      choice === "sent_to_hr" && byMeaning && dependencies.embedder
        ? await Promise.race([
            dependencies.embedder(),
            new Promise<null>((resolve) => {
              setTimeout(() => resolve(null), settleModelWaitMs).unref?.();
            }),
          ])
        : null;
    await dependencies
      .questions()
      .settleAsk(
        actingUserFor(caps),
        questionId,
        choice,
        choice === "answered" ? (faqId as string) : undefined,
        { embedder },
      );
    return { kind: "settled", choice };
  } catch (error) {
    if (error instanceof QuestionServiceError) {
      return error.code === "busy" ? { kind: "unavailable" } : { kind: "refused" };
    }
    if (error instanceof DataUnavailable) return { kind: "unavailable" };
    throw error;
  }
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
