import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { bands } from "@/lib/matching/bands";
import { guards } from "@/lib/matching/guards";

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertFrozen,
  insideRepository,
  linkRefusal,
  resultPath,
  settingsHash,
} from "./matching-rules";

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

describe("an output file named inside the repository", () => {
  let top: string;
  let repository: string;
  let outside: string;

  beforeAll(() => {
    top = mkdtempSync(join(tmpdir(), "eval-out-"));
    repository = join(top, "Repo");
    outside = join(top, "records");
    mkdirSync(join(repository, "tests", "eval", "reports"), { recursive: true });
    mkdirSync(outside);
    // A folder outside that is only a link into the repository.
    symlinkSync(join(repository, "tests"), join(top, "linked"));
  });

  afterAll(() => {
    rmSync(top, { recursive: true, force: true });
  });

  const devReport = () => join(repository, "tests", "eval", "reports", "matching.json");

  it("is refused for the dev set too, while the dev set without one writes its report", () => {
    expect(
      resultPath({ dev: true, requested: undefined, devReport: devReport(), repository }),
    ).toBe(devReport());
    for (const dev of [true, false]) {
      expect(() =>
        resultPath({ dev, requested: devReport(), devReport: devReport(), repository }),
      ).toThrow(/outside the repository/);
    }
    const kept = join(outside, "dev.json");
    expect(resultPath({ dev: true, requested: kept, devReport: devReport(), repository })).toBe(
      kept,
    );
  });

  it("is found through a link, in any letter case, and in folders not made yet", () => {
    const named = [
      join(top, "linked", "eval", "reports", "matching.json"),
      join(top, "linked", "new", "folder", "out.json"),
      join(top, "REPO", "out.json"),
      join(top, "repo", "tests", "OUT.json"),
    ];
    for (const requested of named) {
      expect(insideRepository(requested, repository)).toBe(true);
      expect(() =>
        resultPath({ dev: false, requested, devReport: devReport(), repository }),
      ).toThrow(/outside the repository/);
    }
    expect(insideRepository(join(top, "Repo-records", "h.json"), repository)).toBe(false);
    expect(insideRepository(join(outside, "new", "h.json"), repository)).toBe(false);
  });

  it("refuses a file that is a link, wherever it points, and a dangling link on the way", () => {
    writeFileSync(join(outside, "real.json"), "{}");
    const cases: [string, string][] = [
      // A link outside to a file inside, to a file outside, and to nothing inside or outside.
      [join(outside, "to-inside.json"), join(repository, "tests", "out.json")],
      [join(outside, "to-outside.json"), join(outside, "real.json")],
      [join(outside, "dangling-in.json"), join(repository, "tests", "new", "x.json")],
      [join(outside, "dangling-out.json"), join(top, "nowhere", "x.json")],
    ];
    for (const [link, target] of cases) {
      symlinkSync(target, link);
      expect(linkRefusal(link), link).toBe("the file named is a symbolic link");
      expect(() =>
        resultPath({ dev: false, requested: link, devReport: devReport(), repository }),
      ).toThrow(/symbolic link/);
    }
    // A folder link that leads nowhere, inside or not, cannot be compared: refused.
    symlinkSync(join(repository, "not-yet"), join(outside, "dangling-folder"));
    const through = join(outside, "dangling-folder", "out.json");
    expect(linkRefusal(through)).toBe("a folder on the way is a symbolic link that leads nowhere");
    expect(() =>
      resultPath({ dev: true, requested: through, devReport: devReport(), repository }),
    ).toThrow(/leads nowhere/);
  });

  it("allows a plain file outside, a new one, and one through a folder link that resolves outside", () => {
    symlinkSync(outside, join(top, "records-link"));
    for (const requested of [
      join(outside, "plain.json"),
      join(outside, "new", "deep", "h.json"),
      join(top, "records-link", "h.json"),
    ]) {
      expect(linkRefusal(requested), requested).toBeNull();
      expect(resultPath({ dev: false, requested, devReport: devReport(), repository })).toBe(
        requested,
      );
    }
  });

  it("refuses a case-only spelling of the repository", () => {
    const requested = join(top, "rEPO", "tests", "h.json");
    expect(linkRefusal(requested)).toBeNull();
    expect(() => resultPath({ dev: false, requested, devReport: devReport(), repository })).toThrow(
      /outside the repository/,
    );
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
