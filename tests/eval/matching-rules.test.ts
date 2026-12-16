import { describe, expect, it } from "vitest";

import { bands } from "@/lib/matching/bands";
import { guards } from "@/lib/matching/guards";

import { assertFrozen, settingsHash } from "./matching-rules";

/* The freeze a holdout run checks before it measures anything. */

const hash = settingsHash(bands, guards, 3);
const report = (settingsHash: string) => JSON.stringify({ settingsHash });

describe("the holdout freeze", () => {
  it("lets a clean checkout with the committed hash through", () => {
    expect(() => assertFrozen({ hash, committedReport: report(hash), dirty: false })).not.toThrow();
  });

  it("refuses uncommitted changes, a missing report and a different hash", () => {
    expect(() => assertFrozen({ hash, committedReport: report(hash), dirty: true })).toThrow(
      /uncommitted/,
    );
    expect(() => assertFrozen({ hash, committedReport: null, dirty: false })).toThrow(/differ/);
    expect(() => assertFrozen({ hash, committedReport: report("other"), dirty: false })).toThrow(
      /differ/,
    );
  });

  it("changes the hash with any setting, the candidate limit included", () => {
    expect(settingsHash(bands, guards, 4)).not.toBe(hash);
    expect(settingsHash({ ...bands, possible: 0.8 }, guards, 3)).not.toBe(hash);
    expect(settingsHash(bands, { ...guards, margin: 0.05 }, 3)).not.toBe(hash);
    expect(settingsHash(bands, { ...guards, contrast: guards.contrast.slice(1) }, 3)).not.toBe(
      hash,
    );
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
