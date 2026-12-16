import type { Metrics } from "./metrics";

/*
 * The bars a retriever must clear before its answers are shown without a person checking them.
 * Every report states each one and whether it is met; an evaluation run fails only on a leak, so a
 * retriever can be measured while it is still short of them. They are met on the holdout set, not
 * on the dev set the thresholds were tuned on, before automatic answers ship.
 */

export const gates = {
  recallAt5: { atLeast: 0.9 },
  highBandPrecision: { atLeast: 0.95 },
  wrongFaqRate: { atMost: 0.02 },
  duplicateRate: { atMost: 0.05 },
  audienceLeaks: { atMost: 0 },
} as const;

export type GateResult = { value: number | null; bar: string; met: boolean };

/** Each gate with its bar, the run's value and whether the value meets it. */
export function gateResults(metrics: Metrics): Record<keyof typeof gates, GateResult> {
  return Object.fromEntries(
    Object.entries(gates).map(([name, bar]) => {
      const value = metrics[name as keyof typeof gates];
      const met = value !== null && ("atLeast" in bar ? value >= bar.atLeast : value <= bar.atMost);
      const text = "atLeast" in bar ? `>= ${bar.atLeast}` : `<= ${bar.atMost}`;
      return [name, { value, bar: text, met }];
    }),
  ) as Record<keyof typeof gates, GateResult>;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
