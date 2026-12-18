import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { expect, it } from "vitest";

import {
  analyticsWindow,
  collections,
  containerHost,
  createExplainDatabase,
  databaseNames,
  helpfulPipeline,
  outcomesPipeline,
  type ExplainDatabase,
} from "../data/analytics-loader";
import { hostRefusal, refusal } from "./guard";
import {
  pipelineShape,
  planOf,
  reportPath,
  reportText,
  timingOf,
  type ExplainReport,
  type PipelineReport,
} from "./report";
import { seedSettings, syntheticFaqIds, syntheticQuestions } from "./seed";

/*
 * `npm run analytics:explain [-- --check]`: seeds a fresh database on the local container with the
 * synthetic store, explains every analytics pipeline on it, and writes the numbers to
 * tests/analytics/reports/explain.json (with --check, compares them with that file instead). The
 * database is created here, checked before anything is written to it, and dropped afterwards,
 * on failure too. Timings are printed only.
 */

const check = process.env.ANALYTICS_EXPLAIN_CHECK === "1";
const batch = 5_000;

it("explains every analytics pipeline on the synthetic store", async () => {
  const host = containerHost();
  const remote = hostRefusal(host);
  if (remote) throw new Error(`Refused: ${remote}.`);

  const before = await databaseNames();
  let store: ExplainDatabase | undefined;
  try {
    store = await createExplainDatabase(import.meta.url);
    const { root } = store;
    const questions = root.collection(collections.questions);
    const refused = refusal({
      host,
      name: store.name,
      before,
      questions: await questions.estimatedDocumentCount(),
    });
    if (refused) throw new Error(`Refused: ${refused}.`);

    const records = syntheticQuestions().map((record) => ({
      ...record,
      ...(record.faqId ? { faqId: store!.objectId(record.faqId) } : {}),
      ...(record.candidateIds
        ? { candidateIds: record.candidateIds.map((id) => store!.objectId(id)) }
        : {}),
    }));
    for (let at = 0; at < records.length; at += batch) {
      await questions.insertMany(records.slice(at, at + batch) as never[]);
    }
    expect(await questions.countDocuments()).toBe(seedSettings.records);

    const window = analyticsWindow(new Date(seedSettings.now));
    const askedInWindow = { askedOn: { $gte: window.from, $lt: window.to } };
    const faqIds = syntheticFaqIds().map((id) => store!.objectId(id));
    // The read's cap: the store's 40 FAQs and 160 that have no question.
    const atCap = faqIds.concat(
      Array.from({ length: 160 }, (_, index) =>
        store!.objectId(index.toString(16).padStart(24, "f")),
      ),
    );
    const answeredInWindow = {
      faqId: { $in: faqIds },
      helpful: { $exists: true },
      helpfulOn: { $gte: window.from, $lt: window.to },
    };

    const measure = async (
      name: string,
      pipeline: Record<string, unknown>[],
      bound: number,
      ids?: number,
    ): Promise<PipelineReport> => {
      const explain = await questions.aggregate(pipeline).explain("executionStats");
      const groups = (await questions.aggregate(pipeline).toArray()).length;
      const timing = timingOf(explain);
      console.log(`${name}: ${timing === null ? "no timing" : `${timing} ms`}`);
      return {
        shape: pipelineShape(pipeline),
        ...planOf(explain),
        groups,
        bound,
        ...(ids === undefined ? {} : { faqIds: ids }),
      };
    };

    const answers = await questions.countDocuments(answeredInWindow);
    const build = (await root.admin().command({ buildInfo: 1 })) as { version: string };
    const report: ExplainReport = {
      seed: seedSettings.seed,
      records: seedSettings.records,
      weeks: seedSettings.weeks,
      mongodb: build.version.split(".").slice(0, 2).join("."),
      window: { from: window.from.toISOString(), to: window.to.toISOString() },
      pipelines: {
        outcomes: await measure(
          "outcomes",
          outcomesPipeline(window),
          await questions.countDocuments(askedInWindow),
        ),
        helpful: await measure(
          "helpful",
          helpfulPipeline(faqIds as never, window),
          answers,
          faqIds.length,
        ),
        helpfulAtCap: await measure(
          "helpfulAtCap",
          helpfulPipeline(atCap as never, window),
          answers,
          atCap.length,
        ),
      },
    };

    const text = await reportText(report);
    if (check) {
      const committed = existsSync(reportPath) ? readFileSync(reportPath, "utf8") : "";
      if (committed !== text) {
        const was = committed.split("\n");
        const now = text.split("\n");
        for (let line = 0; line < Math.max(was.length, now.length); line++) {
          if (was[line] !== now[line]) {
            console.log(
              `line ${line + 1}: committed ${was[line] ?? "(none)"}, now ${now[line] ?? "(none)"}`,
            );
          }
        }
        throw new Error(
          `The numbers differ from ${reportPath} (seed ${report.seed}, MongoDB ${report.mongodb}).`,
        );
      }
      console.log(`The numbers match ${reportPath}.`);
    } else {
      mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, text);
      console.log(`Wrote ${reportPath}.`);
    }
  } finally {
    if (store) {
      const name = store.name;
      await store.drop();
      if ((await databaseNames()).includes(name)) {
        throw new Error("The run's database is still on the container after the drop.");
      }
    }
  }
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
