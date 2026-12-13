/*
 * The challenge page's failure counter: a convenience that gives a member on the page a clear
 * message, not a security control. Auth itself applies no limit to MFA verify, so the control,
 * which must also cover anyone calling Auth directly with the publishable key, is the MFA
 * verification attempt hook in the database, which is the real limit; this counter only shapes the
 * message.
 *
 * Kept in this process's memory: a restart or a second instance starts afresh, which is accepted
 * because the counter is not the control. It is bounded, so it cannot grow without limit: expired
 * failures are dropped, and past maxKeys accounts the oldest is evicted.
 */

export const challengeFailureLimit = 5;
export const challengeWindowMs = 15 * 60 * 1000;

export class ChallengeFailures {
  /** Per account, the times of its failed verifies; Map order is the order of last failure. */
  private readonly failures = new Map<string, number[]>();

  constructor(
    private readonly limit = challengeFailureLimit,
    private readonly windowMs = challengeWindowMs,
    private readonly maxKeys = 10_000,
  ) {}

  /** The account's failures still inside the window, dropping the expired ones. */
  private live(key: string, now: number): number[] {
    const times = (this.failures.get(key) ?? []).filter((at) => now - at < this.windowMs);
    if (times.length === 0) this.failures.delete(key);
    else this.failures.set(key, times);
    return times;
  }

  /** Whether the account may try a code now. Checked before the verify; records nothing. */
  allows(key: string, now = Date.now()): boolean {
    return this.live(key, now).length < this.limit;
  }

  /** Records a failed verify, only after Auth answered that the code was wrong. */
  recordFailure(key: string, now = Date.now()): void {
    const times = this.live(key, now);
    this.failures.delete(key);
    if (this.failures.size >= this.maxKeys) this.prune(now);
    this.failures.set(key, [...times, now]);
  }

  /** How many accounts the counter holds; for its tests. */
  get size(): number {
    return this.failures.size;
  }

  private prune(now: number): void {
    for (const key of [...this.failures.keys()]) this.live(key, now);
    while (this.failures.size >= this.maxKeys) {
      const oldest = this.failures.keys().next().value;
      if (oldest === undefined) break;
      this.failures.delete(oldest);
    }
  }
}

/** The one counter of this process, shared by every request to the challenge. */
export const challengeFailures = new ChallengeFailures();

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
