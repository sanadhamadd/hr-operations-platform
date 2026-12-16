# 0002: Vector search as the retriever, with hybrid kept for comparison

- **Status:** Proposed. Dev numbers only; the holdout run is still to come.
- **Scope:** which retriever finds the FAQs and policy sections for a member's question.

## Context

Three retrievers sit behind one interface, each filtering by the reader's audiences inside the search itself and
answering every hit from its source as the reader may read it now:

- **keyword:** the `$search` index over the chunks' text;
- **vector:** the `$vectorSearch` index over the chunks' embeddings from a local model, `bge-small-en-v1.5`,
  quantised;
- **hybrid:** both, fused by reciprocal rank (k = 60) in the application, since the local MongoDB has no
  `$rankFusion`.

Each is measured on the labelled dev set. One rule sets each retriever's confidence threshold, so none is compared
at a hand-picked cut-off: the lowest top score at which confidently wrong FAQs stay within 1% of the questions.

## Decision

Vector search, by the rule set before the numbers were seen: hybrid is adopted only if its recall@5 beats both
others without a lower high-band precision; otherwise the higher recall@5 wins, then the higher precision.

| Retriever | Recall@5  | High-band precision | Wrong FAQ | Duplicates |
| --------- | --------- | ------------------- | --------- | ---------- |
| keyword   | 86.67%    | 86.36%              | 0.97%     | 0.00%      |
| vector    | 96.25%    | 90.24%              | 0.97%     | 0.00%      |
| hybrid    | about 93% | none answered       | 0.00%     | 0.00%      |

The full table, with thresholds and commits, is
[`tests/eval/reports/comparison.md`](../../tests/eval/reports/comparison.md), written from the committed reports.

Hybrid finds fewer targets in its top 5 than vector alone. Its recall moves by one question between runs (92.92%
to 93.33%), since the keyword ranking it draws on breaks ties below the top results by ids that each loaded corpus
gets afresh; the committed report holds one such run. Its fused score, which only says where a source ranked,
also gives no usable confidence: even a source ranked first by both searches is a wrong FAQ for 11% of the questions, so the rule leaves hybrid with no confident answers. Hybrid stays in the
code and in the evaluation, so it can be measured again when the corpus or the model changes.

## Not decided yet

- **The holdout.** The chosen retriever is run once on the holdout set; its numbers are added here.
- **The 0.95 precision gate.** Vector's high-band precision is 90.24% on dev, below the gate. Most confident
  misses are an FAQ and the policy section on the same topic swapping places, by a small margin. The guards
  that could close the gap belong where answers are shown: answering only when the top result leads the second
  by a margin, answering only when keyword search agrees, and answering repeated questions from their question
  group. Their dev numbers are in the comparison's appendix; a guard is set on dev data only and confirmed on
  the holdout. If none reaches the gate while still answering enough questions, the results are shown as
  suggestions instead of an answer.

## Matching bands (dev)

FAQ matching answers from vector search in three bands, set on dev by two fixed rules and frozen before the
holdout:

- **possible:** the lowest score at which at least 90% of the questions whose answer is an FAQ still have it
  offered. A possible match is a suggestion the asker confirms, so missing an answerable question costs more than
  offering one: on dev, 28 of 69 questions with no answer (40.6%) are offered an FAQ.
- **high:** the lowest score above possible at which answered wrong FAQs stay within 1% of the questions, with
  every guard on.

On dev they land at 0.8371 and 0.8385, almost together, so scores alone place few questions in the middle band:
138 of its 140 matches are confident ones that a guard lowered (a narrow lead, a policy section ranked first, a
question contrasting two things, or an FAQ needing review). Answered precision is 96.43% on dev, with wrong FAQs
at 0.97%; the holdout decides whether the high band stays.

## Question groups (dev)

Questions no FAQ answers, and those an asker sends to HR, are grouped for HR. The same words join their open
group; otherwise a question joins the open group of the kept question nearest it by meaning when that scores at
least the join threshold, and opens a group when none does. The vectors are made from the question's words as
passages, kept in their own collection that only the question service can read, and deleted with the words at 90
days. Searches never read them. Without the model, or when the vector search fails, a question is grouped by its
words alone.

The threshold is set on the synthetic dev set only, with no holdout and no freeze: a wrong join costs HR a
glance, not an employee an answer. tests/eval/groups.eval.ts measures it by replaying the question service's
rule (same words first, then the nearest kept question at or above the threshold, open groups only) over cached
passage vectors of every dev text, in the set's order; it is not a run of the service, whose data tests hold it
to the same rule. Texts belong together when they expect the same FAQ or section, or come from one entry
expecting none: 309 texts in 107 intended groups.

The rule is the lowest score at which texts meant apart and grouped together stay within 1% of all pairs. On dev
it lands at 0.7887. Lower thresholds trade wrong merges for fewer split groups, but none comes near the 5% the
owner set for duplicates:

| Threshold | Groups | Pairs wrongly merged | Intended groups split |
| --------- | ------ | -------------------- | --------------------- |
| 0.7       | 50     | 8,555 (17.98%)       | 36 of 107 (33.6%)     |
| 0.725     | 70     | 5,368 (11.28%)       | 38 of 107 (35.5%)     |
| 0.75      | 102    | 2,228 (4.68%)        | 43 of 107 (40.2%)     |
| 0.775     | 138    | 1,267 (2.66%)        | 51 of 107 (47.7%)     |
| 0.7887    | 160    | 410 (0.86%)          | 54 of 107 (50.5%)     |

On this model, meaning alone roughly halves the duplicates HR would see and no more; whether that is worth
having, or the bar should change, is the owner's decision.

Two questions asked at the same moment can each open a group, since neither sees the other's vector; the
nearest search looks at the 50 nearest kept questions, so a join is missed when all 50 sit in resolved groups.
Group counts under five are shown, and audited, only as "under 5".

<!-- Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE. -->
