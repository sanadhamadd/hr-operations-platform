import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  explainDatabasePattern,
  hostRefusal,
  refusal,
  urlRefusal,
} from "../../../../../tests/analytics/guard";
import {
  pipelineShape,
  reportPath,
  reportText,
  type ExplainReport,
} from "../../../../../tests/analytics/report";
import {
  seedSettings,
  syntheticFaqIds,
  syntheticQuestions,
} from "../../../../../tests/analytics/seed";
import { analyticsWindow } from "./banding";
import { helpfulPipeline, outcomesPipeline } from "./pipelines";

/*
 * The committed explain report (`npm run analytics:explain`), checked without a database: that it
 * is well formed, numbers and plan names only; that every pipeline it measured is the one the
 * application runs now and used its index; and that the explain run's guard refuses any database
 * but the fresh local one it creates. Re-running the measurement itself is `-- --check`.
 */

const report = JSON.parse(readFileSync(join(process.cwd(), reportPath), "utf8")) as ExplainReport;
const window = analyticsWindow(new Date(seedSettings.now));

describe("the committed explain report", () => {
  it("holds exactly the expected keys, and only numbers, plan names and the window", async () => {
    expect(Object.keys(report)).toEqual([
      "seed",
      "records",
      "weeks",
      "mongodb",
      "window",
      "pipelines",
    ]);
    expect(Object.keys(report.pipelines)).toEqual(["outcomes", "helpful", "helpfulAtCap"]);
    const keys = ["shape", "stages", "index", "keysExamined", "docsExamined", "nReturned"];
    for (const [name, pipeline] of Object.entries(report.pipelines)) {
      expect(Object.keys(pipeline), name).toEqual(
        name === "outcomes" ? [...keys, "groups", "bound"] : [...keys, "groups", "bound", "faqIds"],
      );
      for (const key of ["keysExamined", "docsExamined", "nReturned", "groups", "bound"] as const) {
        expect(Number.isInteger(pipeline[key]), `${name}.${key}`).toBe(true);
      }
      expect(pipeline.shape).toMatch(/^[0-9a-f]{16}$/);
      for (const stage of pipeline.stages) expect(stage).toMatch(/^[A-Z_]+$/);
    }
    expect(report.mongodb).toMatch(/^\d+\.\d+$/);
    expect(report.window).toEqual({
      from: window.from.toISOString(),
      to: window.to.toISOString(),
    });
    // No timing, id or day beyond the window's two dates.
    const text = JSON.stringify(report);
    expect(text).not.toMatch(/Millis|[0-9a-f]{24}|[0-9a-f]{8}-[0-9a-f]{4}/);
    expect(text.match(/\d{4}-\d{2}-\d{2}/g)).toHaveLength(2);
    // As the run writes it, so formatting the repository leaves it unchanged.
    expect(readFileSync(join(process.cwd(), reportPath), "utf8")).toBe(await reportText(report));
  });

  it("was measured on the synthetic store the seed describes", () => {
    expect(report).toMatchObject({
      seed: seedSettings.seed,
      records: seedSettings.records,
      weeks: seedSettings.weeks,
    });
    expect(report.pipelines.helpful.faqIds).toBe(seedSettings.faqs);
    expect(report.pipelines.helpfulAtCap.faqIds).toBe(200);
  });

  it("measured the pipelines the application runs now", () => {
    // A pipeline changed since the report was written needs the report written again.
    expect(report.pipelines.outcomes.shape).toBe(pipelineShape(outcomesPipeline(window)));
    expect(report.pipelines.helpful.shape).toBe(pipelineShape(helpfulPipeline([], window)));
    expect(report.pipelines.helpfulAtCap.shape).toBe(report.pipelines.helpful.shape);
  });

  it("read every pipeline by its index, within the records it is bounded by", () => {
    const { outcomes, helpful, helpfulAtCap } = report.pipelines;
    expect(outcomes.index).toBe("askedOn_outcome");
    expect(helpful.index).toBe("faqId_helpful_helpfulOn");
    expect(helpfulAtCap.index).toBe("faqId_helpful_helpfulOn");
    for (const [name, pipeline] of Object.entries(report.pipelines)) {
      expect(pipeline.stages.at(-1), name).toBe("IXSCAN");
      expect(pipeline.stages, name).not.toContain("COLLSCAN");
      expect(pipeline.bound, name).toBeGreaterThan(0);
      expect(pipeline.docsExamined, name).toBeLessThanOrEqual(pipeline.bound * 1.1);
      expect(pipeline.keysExamined, name).toBeLessThanOrEqual(pipeline.bound * 1.1);
    }
    // Twelve weeks of three ways of asking; forty FAQs of a yes and a no.
    expect(outcomes.groups).toBeLessThanOrEqual(12 * 3);
    expect(helpful.groups).toBeLessThanOrEqual(seedSettings.faqs * 2);
    // Asking about 160 FAQs no question names costs nothing more.
    expect(helpfulAtCap.keysExamined).toBe(helpful.keysExamined);
    expect(helpfulAtCap.docsExamined).toBe(helpful.docsExamined);
  });
});

describe("the synthetic store", () => {
  it("is the same for the same seed, and anonymous", () => {
    const small = { ...seedSettings, records: 500 };
    expect(syntheticQuestions(small)).toEqual(syntheticQuestions(small));
    expect(syntheticFaqIds()).toEqual(syntheticFaqIds());
    expect(syntheticQuestions({ ...small, seed: small.seed + 1 })).not.toEqual(
      syntheticQuestions(small),
    );
    for (const record of syntheticQuestions(small)) {
      expect(
        Object.keys(record).every((key) =>
          ["_id", "askedOn", "outcome", "faqId", "candidateIds", "helpful", "helpfulOn"].includes(
            key,
          ),
        ),
      ).toBe(true);
      // Never in the current week, never a yes or no before the question.
      expect(record.askedOn.getTime()).toBeLessThan(window.to.getTime());
      if (record.helpfulOn) {
        expect(record.helpfulOn.getTime()).toBeGreaterThanOrEqual(record.askedOn.getTime());
        expect(record.helpfulOn.getTime()).toBeLessThan(window.to.getTime());
      }
      // A possible match, or one settled from it, keeps the FAQs it offered.
      if (record.outcome === "possible" || record.outcome === "sent_to_hr") {
        expect(record.candidateIds?.length).toBeGreaterThan(0);
      }
    }
  });
});

describe("the explain run's guard", () => {
  const fresh = {
    host: "127.0.0.1",
    name: "test_analytics_explain_0a1b2c3d",
    before: [],
    questions: 0,
  };

  it("lets the run seed only the fresh local database it created", () => {
    expect(refusal(fresh)).toBeNull();
    for (const host of ["localhost", "::1", "[::1]"])
      expect(refusal({ ...fresh, host })).toBeNull();
  });

  it("refuses a container on another machine, before anything is created", () => {
    for (const host of ["db.example.com", "10.0.0.5", "127.0.0.2", "cluster0.mongodb.net", ""]) {
      expect(hostRefusal(host), host).toMatch(/not on this machine/);
      expect(refusal({ ...fresh, host }), host).toMatch(/not on this machine/);
    }
  });

  it("connects only with a direct URL to this machine, never one naming a replica set", () => {
    const local = "mongodb://root:x@127.0.0.1:27018/?directConnection=true&authSource=admin";
    expect(urlRefusal(local)).toBeNull();
    expect(urlRefusal("mongodb://root:x@localhost:27038/?directconnection=true")).toBeNull();
    const refused: [string, RegExp][] = [
      ["mongodb://root:x@db.example.com:27017/?directConnection=true", /not on this machine/],
      [
        "mongodb://root:x@127.0.0.1:27017,10.0.0.5:27017/?directConnection=true",
        /not on this machine|cannot be read/,
      ],
      ["mongodb+srv://root:x@localhost/?directConnection=true", /not a plain mongodb/],
      [`${local}&replicaSet=rs0`, /replica set/],
      [`${local}&ReplicaSet=rs0`, /replica set/],
      ["mongodb://root:x@127.0.0.1:27018/?authSource=admin", /directConnection=true/],
      ["mongodb://root:x@127.0.0.1:27018/?directConnection=false", /directConnection=true/],
      ["not a url", /cannot be read/],
    ];
    for (const [url, reason] of refused) expect(urlRefusal(url), url).toMatch(reason);
  });

  it("refuses any database but one this run names", () => {
    for (const name of [
      "hr",
      "hr-app",
      "admin",
      "test_analytics_0a1b2c3d",
      "test_analytics_explain_0A1B2C3D",
      "test_analytics_explain_0a1b2c3d_x",
    ]) {
      expect(explainDatabasePattern.test(name), name).toBe(false);
      expect(refusal({ ...fresh, name }), name).toMatch(/not one this run creates/);
    }
  });

  it("refuses a database that was there before the run, or already holds questions", () => {
    expect(refusal({ ...fresh, before: ["admin", fresh.name] })).toMatch(/existed before/);
    expect(refusal({ ...fresh, questions: 1 })).toMatch(/already holds questions/);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
