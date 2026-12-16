import { describe, expect, it } from "vitest";

import { bands } from "@/lib/matching/bands";
import { guards } from "@/lib/matching/guards";

import { join } from "node:path";

import { assertFrozen, resultPath, settingsHash } from "./matching-rules";

/* The freeze a holdout run checks before it measures anything. */

const logic = ["guard code", "band code"];
const hash = settingsHash(bands, guards, 3, logic);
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
    expect(settingsHash(bands, guards, 4, logic)).not.toBe(hash);
    expect(settingsHash({ ...bands, possible: 0.8 }, guards, 3, logic)).not.toBe(hash);
    expect(settingsHash(bands, { ...guards, margin: 0.05 }, 3, logic)).not.toBe(hash);
    expect(
      settingsHash(bands, { ...guards, contrast: guards.contrast.slice(1) }, 3, logic),
    ).not.toBe(hash);
    expect(settingsHash(bands, guards, 3, ["guard code changed", "band code"])).not.toBe(hash);
  });
});

describe("where a run writes its result", () => {
  const repository = "/work/repo";
  const devReport = join(repository, "tests", "eval", "reports", "matching.json");

  it("lets only the dev set write the committed report", () => {
    expect(resultPath({ dev: true, requested: undefined, devReport, repository })).toBe(devReport);
  });

  it("needs a set kept elsewhere to name a file outside the repository", () => {
    expect(() => resultPath({ dev: false, requested: undefined, devReport, repository })).toThrow(
      /needs EVAL_OUT/,
    );
    for (const inside of [devReport, "/work/repo/elsewhere.json", "/work/repo"]) {
      expect(() => resultPath({ dev: false, requested: inside, devReport, repository })).toThrow(
        /outside the repository/,
      );
    }
    expect(
      resultPath({ dev: false, requested: "/records/holdout.json", devReport, repository }),
    ).toBe("/records/holdout.json");
    // A sibling whose name only starts like the repository's is outside it.
    expect(
      resultPath({ dev: false, requested: "/work/repo-records/h.json", devReport, repository }),
    ).toBe("/work/repo-records/h.json");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
