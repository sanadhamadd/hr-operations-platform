/*
 * The synthetic store the explain run measures: anonymous question records only, as the question
 * service writes them, from a fixed seed. No words, no askers, no people: every value is drawn from
 * the seed, so the same seed gives the same records, in the same order, every time.
 */

export type SeedSettings = {
  seed: number;
  records: number;
  weeks: number;
  faqs: number;
  now: string;
};

export const seedSettings: Readonly<SeedSettings> = {
  seed: 20261216,
  records: 50_000,
  weeks: 26,
  faqs: 40,
  /** Wednesday 16 December 2026: the window is the twelve complete weeks before its Monday. */
  now: "2026-12-16T10:30:00.000Z",
};

const dayMs = 86_400_000;

/** A small, fast, seeded generator of numbers in [0, 1): mulberry32. */
export function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** 24 hex characters drawn from `next`, for an FAQ id. */
function hex(next: () => number, length: number): string {
  return Array.from({ length }, () => Math.floor(next() * 16).toString(16)).join("");
}

/** A version 4 UUID drawn from `next`, as the question records' ids are. */
function uuid(next: () => number): string {
  const h = hex(next, 32).split("");
  h[12] = "4";
  h[16] = "89ab"[Math.floor(next() * 4)]!;
  const s = h.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

/** A record before its FAQ ids become ObjectIds: `faqId` and `candidateIds` hold 24-hex strings. */
export type SyntheticQuestion = {
  _id: string;
  askedOn: Date;
  outcome: "answered" | "possible" | "not_answered" | "sent_to_hr";
  faqId?: string;
  candidateIds?: string[];
  helpful?: boolean;
  helpfulOn?: Date;
};

/** The FAQ ids the records answer with: `faqs` of them, from the seed. */
export function syntheticFaqIds(settings: SeedSettings = seedSettings): string[] {
  const next = generator(settings.seed ^ 0x5eed);
  return Array.from({ length: settings.faqs }, () => hex(next, 24));
}

/** Monday 00:00 UTC of the week holding `at`. */
function weekStart(at: Date): Date {
  const day = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  return new Date(day.getTime() - ((day.getUTCDay() + 6) % 7) * dayMs);
}

/**
 * The records: asked on a day uniform over the `weeks` complete weeks before `now`'s week; 55%
 * answered outright, 20% offered FAQs (then 60% chose one, 25% sent to HR, 15% left possible),
 * 25% not answered; about 30% of the answered given a yes or no 0 to 20 days after the ask, never
 * after `now`.
 */
export function syntheticQuestions(settings: SeedSettings = seedSettings): SyntheticQuestion[] {
  const next = generator(settings.seed);
  const faqIds = syntheticFaqIds(settings);
  const now = new Date(settings.now);
  const first = weekStart(now).getTime() - settings.weeks * 7 * dayMs;
  const days = settings.weeks * 7;
  const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;

  return Array.from({ length: settings.records }, () => {
    const askedOn = new Date(first + Math.floor(next() * days) * dayMs);
    const record: SyntheticQuestion = { _id: uuid(next), askedOn, outcome: "not_answered" };
    const how = next();
    if (how < 0.55) {
      record.outcome = "answered";
      record.faqId = pick(faqIds);
    } else if (how < 0.75) {
      const offered = [pick(faqIds), pick(faqIds), pick(faqIds)];
      record.candidateIds = [...new Set(offered)];
      const settle = next();
      if (settle < 0.6) {
        record.outcome = "answered";
        record.faqId = pick(record.candidateIds);
      } else {
        record.outcome = settle < 0.85 ? "sent_to_hr" : "possible";
      }
    }
    if (record.outcome === "answered" && next() < 0.3) {
      const marked = askedOn.getTime() + Math.floor(next() * 21) * dayMs;
      record.helpful = next() < 0.7;
      record.helpfulOn = new Date(Math.min(marked, weekStart(now).getTime() - dayMs));
    }
    return record;
  });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
