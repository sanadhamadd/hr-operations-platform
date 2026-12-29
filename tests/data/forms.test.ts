import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Field, FormDefinition } from "@/lib/forms/fields";
import { addressChange, equipmentRequest, leaveRequest } from "@/lib/forms/samples";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import {
  createFormPublisher,
  formChanges,
  FormPublisherError,
  storedContent,
  type FormPublisher,
} from "@/lib/data/internal/privileged/form-publisher";
import {
  formsEnvironment,
  failureLine,
  FormsCommandError,
  formsUsage,
  parseFormsArgs,
  publishSeedForms,
  reactivateSeedForm,
  seedFailures,
  seedForms,
  seedLine,
} from "@/lib/data/internal/seed/forms";

import { addOrg, useAppDatabase } from "./access/fixtures";
import type { TestDatabase } from "./support";

// The shared fixtures load server-only modules; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

/*
 * The form publisher, over the hr-forms user: idempotent publishing, a new version for a changed
 * form, retiring and making active again, each audited with the command-line actor and never with
 * a form's content. What it stores is what migration 23's validators accept, at every limit.
 */

let db: TestDatabase;
let root: Db;
let publisher: FormPublisher;
let departmentId: string;

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  await addOrg(root);
  const department = await root.collection(collections.departments).findOne({});
  departmentId = String(department?._id);
  departmentObject = department?._id as object;
  const forms = await db.as("forms");
  publisher = createFormPublisher({ client: forms.client, database: db.name });
});

afterAll(async () => {
  await db?.drop();
});

let sequence = 0;
/** A definition of a form of its own, so the tests don't share forms. */
const definition = (change: Partial<FormDefinition> = {}): FormDefinition => ({
  ...leaveRequest,
  slug: `test-form-${++sequence}`,
  ...change,
});

/** A department's stored id, whose class makes other ids the driver's own way. */
let departmentObject: object;
const oid = (hex: string) => new (departmentObject.constructor as new (hex: string) => never)(hex);

const formBySlug = (slug: string) => root.collection(collections.forms).findOne({ slug });
const versionsOf = async (slug: string) => {
  const form = await formBySlug(slug);
  return root
    .collection(collections.formVersions)
    .find({ formId: form?._id })
    .sort({ number: 1 })
    .toArray();
};
const auditOf = async (slug: string) => {
  const form = await formBySlug(slug);
  return root
    .collection(collections.auditEvents)
    .find({ "target.type": "form", "target.id": form?._id })
    .sort({ _id: 1 })
    .toArray();
};
const withoutIds = ({ _id, formId, number, publishedAt, ...content }: Document) => {
  void [_id, formId, number, publishedAt];
  return content;
};

describe("publishing", () => {
  it("publishes the seed forms as version 1, and a second run changes nothing", async () => {
    const first = await publishSeedForms(publisher);
    expect(
      first.map((result) => [result.slug, "number" in result && result.number, result.outcome]),
    ).toEqual([
      ["leave-request", 1, "created"],
      ["equipment-request", 1, "created"],
      ["address-change", 1, "created"],
    ]);
    for (const form of seedForms) {
      const [version] = await versionsOf(form.slug);
      expect(withoutIds(version)).toEqual(storedContent(form));
      expect(await formBySlug(form.slug)).toMatchObject({
        status: "active",
        current: { versionId: version._id, number: 1 },
      });
    }

    const audited = await root.collection(collections.auditEvents).countDocuments();
    const documents = await root.collection(collections.forms).find({}).toArray();
    const again = await publishSeedForms(publisher);
    expect(again.map(({ outcome }) => outcome)).toEqual(["unchanged", "unchanged", "unchanged"]);
    expect(await root.collection(collections.formVersions).countDocuments()).toBe(3);
    expect(await root.collection(collections.auditEvents).countDocuments()).toBe(audited);
    // The form documents are untouched, their update times included.
    expect(await root.collection(collections.forms).find({}).toArray()).toEqual(documents);
  });

  it("sends leave and equipment to the manager then HR, and an address change to HR alone", async () => {
    const chains = await Promise.all(
      [leaveRequest, equipmentRequest, addressChange].map(async (form) => {
        const [version] = await versionsOf(form.slug);
        return version.chain;
      }),
    );
    expect(chains).toEqual([["manager", "hr"], ["manager", "hr"], ["hr"]]);
  });

  it("audits a publish with the command-line actor, the number and status only", async () => {
    const form = definition();
    const { formId } = await publisher.publish(form);
    const [event] = await auditOf(form.slug);
    expect(event).toMatchObject({
      actor: { kind: "cli" },
      action: "forms.published",
      target: { type: "form", id: (await formBySlug(form.slug))?._id },
      before: null,
      after: { number: 1, status: "active" },
    });
    expect(String(event.target.id)).toBe(formId);
    expect(typeof event.requestId).toBe("string");
    // No title, label, help or option reaches the audit history.
    expect(JSON.stringify(event)).not.toContain(form.title);
  });

  it("inserts a new version for a changed form and leaves the old one as it was", async () => {
    const form = definition();
    await publisher.publish(form);
    const [v1Before] = await versionsOf(form.slug);
    const changed = { ...form, title: "Request leave (updated)" };
    await expect(publisher.publish(changed)).resolves.toMatchObject({
      number: 2,
      outcome: "new_version",
    });
    const [v1, v2] = await versionsOf(form.slug);
    expect(v1).toEqual(v1Before);
    expect(withoutIds(v2)).toEqual(storedContent(changed));
    expect(await formBySlug(form.slug)).toMatchObject({
      current: { versionId: v2._id, number: 2 },
    });
    expect((await auditOf(form.slug)).map(({ before, after }) => [before, after])).toEqual([
      [null, { number: 1, status: "active" }],
      [
        { number: 1, status: "active" },
        { number: 2, status: "active" },
      ],
    ]);
    // Going back to the first definition is a new version too: versions are never reused.
    await expect(publisher.publish(form)).resolves.toMatchObject({ number: 3 });
  });

  it("treats a definition that differs only in key order as the same", async () => {
    const form = definition();
    await publisher.publish(form);
    const reordered = {
      ...form,
      fields: form.fields.map(
        (field) => Object.fromEntries(Object.entries(field).reverse()) as unknown as Field,
      ),
    };
    await expect(publisher.publish(reordered)).resolves.toMatchObject({ outcome: "unchanged" });
  });

  it("stores only the properties a field's type has", async () => {
    const form = definition({
      fields: [
        {
          key: "reason",
          label: "Reason",
          type: "text",
          required: true,
          maxLength: 50,
          placeholder: "x",
          min: 1,
          $where: "1",
        } as unknown as Field,
      ],
    });
    await publisher.publish(form);
    const [version] = await versionsOf(form.slug);
    expect(version.fields).toEqual([
      { key: "reason", label: "Reason", type: "text", required: true, maxLength: 50 },
    ]);
  });

  it("stores a form at every limit, as the validators accept it", async () => {
    const dayFields: Field[] = [
      {
        key: "early",
        label: "Early",
        type: "date",
        required: false,
        minDaysAhead: -366,
        maxDaysAhead: 730,
      },
      {
        key: "span",
        label: "Span",
        type: "dateRange",
        required: false,
        minDaysAhead: -366,
        maxDaysAhead: 730,
        maxSpanDays: 730,
      },
      {
        key: "wide",
        label: "Wide",
        type: "integer",
        required: false,
        min: -2_147_483_648,
        max: 2_147_483_647,
      },
      {
        key: "pick",
        label: "L".repeat(120),
        help: "H".repeat(300),
        type: "choice",
        required: false,
        options: Array.from({ length: 20 }, (_, index) => ({
          value: `o${index}`,
          label: "O".repeat(80),
        })),
      },
      { key: "ok", label: "Confirm", type: "checkbox", required: false },
    ];
    const texts: Field[] = Array.from({ length: 15 }, (_, index) => ({
      // Keys at the 40-character limit: t0xxx…, t1xxx…, distinct by their prefix.
      key: `t${index}${"x".repeat(40)}`.slice(0, 40),
      label: `Text ${index}`,
      help: "No sensitive detail.",
      type: "longText",
      required: false,
      maxLength: 2_000,
    }));
    const form = definition({
      title: "T".repeat(120),
      description: "D".repeat(600),
      audiences: ["all", "managers", departmentId],
      fields: [...dayFields, ...texts],
    });
    expect(form.fields).toHaveLength(20);
    await expect(publisher.publish(form)).resolves.toMatchObject({ outcome: "created" });
  });
});

describe("refusals", () => {
  it.each([
    ["a chain of HR then the manager", { chain: ["hr", "manager"] as never }],
    ["no fields", { fields: [] }],
    ["a bad slug", { slug: "Leave Request" }],
    [
      "a long-text field without help",
      {
        fields: [
          { key: "note", label: "Note", type: "longText", required: false, maxLength: 10 } as Field,
        ],
      },
    ],
  ])("refuses %s and writes nothing", async (_, change) => {
    const form = definition(change);
    const before = await root.collection(collections.formVersions).countDocuments();
    const refusal = await publisher.publish(form).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(FormPublisherError);
    expect(refusal).toMatchObject({ code: "invalid_definition" });
    expect((refusal as FormPublisherError).problems.length).toBeGreaterThan(0);
    expect(await root.collection(collections.formVersions).countDocuments()).toBe(before);
    expect(await formBySlug(form.slug)).toBeNull();
  });

  it("refuses an audience naming a department that doesn't exist, without echoing it", async () => {
    const missing = "65a1b2c3d4e5f60718293a4b";
    expect(
      await root.collection(collections.departments).countDocuments({ _id: oid(missing) }),
    ).toBe(0);
    const form = definition({ audiences: [departmentId, missing] });
    const refusal = await publisher.publish(form).catch((error: unknown) => error);
    expect(refusal).toMatchObject({
      code: "invalid_definition",
      problems: ["audience 2: no such department"],
    });
    expect(JSON.stringify(refusal) + String((refusal as Error).message)).not.toContain(missing);
    expect(await formBySlug(form.slug)).toBeNull();
    // An existing department publishes.
    await expect(publisher.publish({ ...form, audiences: [departmentId] })).resolves.toMatchObject({
      outcome: "created",
    });
  });

  it("refuses a client that isn't the hr-forms user", async () => {
    const contentAdmin = await db.as("contentAdmin");
    expect(() => createFormPublisher({ client: contentAdmin.client, database: db.name })).toThrow(
      /hr-forms/,
    );
    const forms = await db.as("forms");
    expect(() => createFormPublisher({ client: forms.client, database: "another" })).toThrow(
      /hr-forms/,
    );
  });
});

/** A rejected publish's code, or a fulfilled one's outcome. */
const outcomeOf = (result: PromiseSettledResult<{ outcome: string }>) =>
  result.status === "fulfilled" ? result.value.outcome : (result.reason as FormPublisherError).code;

/** Waits `ms`, then runs `work`: the later side of a race. */
const after = <T>(ms: number, work: () => Promise<T>) =>
  new Promise((resolve) => setTimeout(resolve, ms)).then(work);

/** Each round delays one side by a cycled amount, so each side goes first in some rounds. */
const delays = [0, 0, 5, 20, 60, 150];
const rounds = 24;

describe("two runs at once", { timeout: 120_000 }, () => {
  let other: FormPublisher;
  beforeAll(async () => {
    other = createFormPublisher({ client: (await db.connect("forms")).client, database: db.name });
  });

  it("publish one new version for the same change, whichever goes first", async () => {
    const firsts = new Set<string>();
    for (let round = 0; round < rounds; round++) {
      const form = definition();
      await publisher.publish(form);
      const changed = { ...form, description: `Changed in round ${round}.` };
      const late = delays[round % delays.length]!;
      const [a, b] = await Promise.allSettled(
        round % 2 === 0
          ? [publisher.publish(changed), after(late, () => other.publish(changed))]
          : [after(late, () => publisher.publish(changed)), other.publish(changed)],
      );
      const outcomes = [outcomeOf(a!), outcomeOf(b!)];
      expect(
        outcomes.filter((outcome) => outcome === "new_version"),
        `round ${round}`,
      ).toHaveLength(1);
      expect(outcomes.every((o) => ["new_version", "unchanged", "conflict"].includes(o))).toBe(
        true,
      );
      expect((await versionsOf(form.slug)).map(({ number }) => number)).toEqual([1, 2]);
      firsts.add(outcomes[0] === "new_version" ? "a" : "b");
    }
    expect([...firsts].sort()).toEqual(["a", "b"]);
  });

  it("create one form and one version for a new slug published twice at once", async () => {
    for (let round = 0; round < rounds; round++) {
      const form = definition();
      const late = delays[round % delays.length]!;
      const results = await Promise.allSettled([
        publisher.publish(form),
        after(late, () => other.publish(form)),
      ]);
      const outcomes = results.map(outcomeOf);
      expect(
        outcomes.filter((outcome) => outcome === "created"),
        `round ${round}`,
      ).toHaveLength(1);
      expect(outcomes.every((o) => ["created", "unchanged", "conflict"].includes(o))).toBe(true);
      expect(await root.collection(collections.forms).countDocuments({ slug: form.slug })).toBe(1);
      expect((await versionsOf(form.slug)).map(({ number }) => number)).toEqual([1]);
    }
  });

  it("leave a form retired when a retire races a changed publish, in either order", async () => {
    const orders = new Set<string>();
    for (let round = 0; round < rounds; round++) {
      const form = definition();
      await publisher.publish(form);
      const changed = { ...form, description: `Changed in round ${round}.` };
      const late = delays[round % delays.length]!;
      const [published, retired] = await Promise.allSettled(
        round % 2 === 0
          ? [publisher.publish(changed), after(late, () => other.retire(form.slug))]
          : [after(late, () => publisher.publish(changed)), other.retire(form.slug)],
      );
      expect(outcomeOf(retired!), `round ${round}`).toBe("retired");
      const outcome = outcomeOf(published!);
      expect(["new_version", "retired", "conflict"]).toContain(outcome);
      const numbers = (await versionsOf(form.slug)).map(({ number }) => number);
      // The publish went first (version 2, then retired) or was refused as retired (no version).
      expect(numbers).toEqual(outcome === "new_version" ? [1, 2] : [1]);
      expect(await formBySlug(form.slug)).toMatchObject({
        status: "retired",
        current: { number: numbers.length },
      });
      orders.add(outcome === "new_version" ? "publish first" : "retire first");
    }
    expect([...orders].sort()).toEqual(["publish first", "retire first"]);
  });
});

describe("retiring", () => {
  it("retires a form, refuses to publish it again, and reactivates it only when asked", async () => {
    const form = definition();
    await publisher.publish(form);
    await expect(publisher.retire(form.slug)).resolves.toEqual({
      slug: form.slug,
      outcome: "retired",
    });
    expect(await formBySlug(form.slug)).toMatchObject({
      status: "retired",
      current: { number: 1 },
    });
    await expect(publisher.retire(form.slug)).resolves.toEqual({
      slug: form.slug,
      outcome: "unchanged",
    });

    // Publishing it again, changed or not, is refused and writes nothing.
    const auditsRetired = (await auditOf(form.slug)).length;
    for (const again of [form, { ...form, description: "Changed while retired." }]) {
      await expect(publisher.publish(again)).rejects.toMatchObject({ code: "retired" });
    }
    expect((await versionsOf(form.slug)).map(({ number }) => number)).toEqual([1]);
    expect(await auditOf(form.slug)).toHaveLength(auditsRetired);
    expect(await formBySlug(form.slug)).toMatchObject({ status: "retired" });

    // Asked to, it is made active again, as version 2.
    await expect(publisher.publish(form, { reactivate: true })).resolves.toMatchObject({
      number: 2,
      outcome: "reactivated",
    });
    const [v1, v2] = await versionsOf(form.slug);
    expect(withoutIds(v2)).toEqual(withoutIds(v1));
    expect(await formBySlug(form.slug)).toMatchObject({
      status: "active",
      current: { versionId: v2._id, number: 2 },
    });
    expect(
      (await auditOf(form.slug)).map(({ action, before, after }) => [action, before, after]),
    ).toEqual([
      ["forms.published", null, { number: 1, status: "active" }],
      ["forms.retired", { number: 1, status: "active" }, { number: 1, status: "retired" }],
      [
        "forms.published",
        { number: 1, status: "retired" },
        { number: 2, status: "active", reactivated: true },
      ],
    ]);
    // Once active, the same definition again changes nothing.
    await expect(publisher.publish(form)).resolves.toMatchObject({ outcome: "unchanged" });
  });

  it("answers not found for a slug with no form", async () => {
    await expect(publisher.retire("no-such-form")).rejects.toMatchObject({ code: "not_found" });
    await expect(reactivateSeedForm(publisher, "no-such-form")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("leaves a retired seed form retired when the seed command runs again, until reactivated", async () => {
    await publishSeedForms(publisher);
    const slug = leaveRequest.slug;
    await publisher.retire(slug);
    const versions = (await versionsOf(slug)).length;
    const audits = (await auditOf(slug)).length;
    const documents = () => Promise.all(seedForms.map((form) => formBySlug(form.slug)));
    const before = await documents();

    const rerun = await publishSeedForms(publisher);
    expect(rerun.find((result) => result.slug === slug)).toEqual({
      slug,
      outcome: "skipped_retired",
    });
    expect(rerun.filter((result) => result.slug !== slug).map(({ outcome }) => outcome)).toEqual([
      "unchanged",
      "unchanged",
    ]);
    expect(await formBySlug(slug)).toMatchObject({ status: "retired" });
    // Every form document is exactly as it was, its update time included.
    expect(await documents()).toEqual(before);
    expect(await versionsOf(slug)).toHaveLength(versions);
    expect(await auditOf(slug)).toHaveLength(audits);

    const reactivated = await reactivateSeedForm(publisher, slug);
    expect(reactivated).toMatchObject({ outcome: "reactivated", number: versions + 1 });
    expect(await formBySlug(slug)).toMatchObject({ status: "active" });
    expect((await auditOf(slug)).at(-1)).toMatchObject({
      action: "forms.published",
      after: { number: versions + 1, status: "active", reactivated: true },
    });
  });

  it("answers already active when asked to reactivate an active form, and writes nothing", async () => {
    const form = definition();
    await publisher.publish(form);
    const before = await formBySlug(form.slug);
    const versions = (await versionsOf(form.slug)).length;
    const audits = (await auditOf(form.slug)).length;
    // The same definition, and a changed one: neither is published by a reactivation.
    for (const asked of [form, { ...form, description: "A changed description." }]) {
      await expect(publisher.publish(asked, { reactivate: true })).resolves.toMatchObject({
        outcome: "already_active",
        number: 1,
      });
    }
    expect(await formBySlug(form.slug)).toEqual(before);
    expect(await versionsOf(form.slug)).toHaveLength(versions);
    expect(await auditOf(form.slug)).toHaveLength(audits);
  });

  it("sets up the other seed forms when one can't be published, and says which", async () => {
    // A department like the fixture's, deleted once a form names it.
    const existing = await root.collection(collections.departments).findOne({});
    const department = {
      ...existing,
      _id: oid("65a1b2c3d4e5f60718293a4c"),
      code: "GONE",
      name: "Gone soon",
    };
    await root.collection(collections.departments).insertOne(department);
    const forms = [definition(), definition({ audiences: [String(department._id)] }), definition()];
    await expect(publisher.publish(forms[1]!)).resolves.toMatchObject({ outcome: "created" });
    await root.collection(collections.departments).deleteOne({ _id: department._id });
    const refused = { ...forms[1]!, description: "Changed after the department went." };

    const results = await publishSeedForms(publisher, [forms[0]!, refused, forms[2]!]);
    expect(results.map(({ slug, outcome }) => [slug, outcome])).toEqual([
      [forms[0]!.slug, "created"],
      [refused.slug, "failed"],
      [forms[2]!.slug, "created"],
    ]);
    expect(results[1]).toMatchObject({ reason: expect.stringContaining("no such department") });
    expect(await formBySlug(forms[2]!.slug)).toMatchObject({ status: "active" });
    expect(await versionsOf(refused.slug)).toHaveLength(1);
    expect(seedFailures(results)).toBe(`1 of 3 sample forms couldn't be set up: ${refused.slug}.`);
  });

  it("skips a retired seed form whose department was deleted, and checks it on reactivation", async () => {
    const existing = await root.collection(collections.departments).findOne({});
    const department = { ...existing, _id: oid("65a1b2c3d4e5f60718293a4d"), code: "GONE2" };
    await root.collection(collections.departments).insertOne(department);
    const retired = definition({ audiences: [String(department._id)] });
    const active = definition({ audiences: [String(department._id)] });
    await publisher.publish(retired);
    await publisher.publish(active);
    await publisher.retire(retired.slug);
    await root.collection(collections.departments).deleteOne({ _id: department._id });

    const results = await publishSeedForms(publisher, [retired]);
    expect(results).toEqual([{ slug: retired.slug, outcome: "skipped_retired" }]);
    expect(seedFailures(results)).toBeNull();
    // An active form asked to reactivate is answered as such, whatever its audience names now.
    await expect(publisher.publish(active, { reactivate: true })).resolves.toMatchObject({
      outcome: "already_active",
    });
    // Reactivating the retired one publishes, so its departments are checked.
    await expect(publisher.publish(retired, { reactivate: true })).rejects.toMatchObject({
      code: "invalid_definition",
      problems: ["audience 1: no such department"],
    });
    expect(await formBySlug(retired.slug)).toMatchObject({ status: "retired" });
    expect(await versionsOf(retired.slug)).toHaveLength(1);
  });

  it("changes only a form's status, version and time, whatever it does to it", async () => {
    const form = definition();
    await publisher.publish(form);
    const steps = [
      () => publisher.publish({ ...form, description: "A second version." }),
      () => publisher.retire(form.slug),
      () => publisher.publish(form, { reactivate: true }),
    ];
    for (const step of steps) {
      const before = (await formBySlug(form.slug))!;
      await step();
      const after = (await formBySlug(form.slug))!;
      const changed = Object.keys({ ...before, ...after }).filter(
        (key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]),
      );
      expect(changed.every((key) => (formChanges as readonly string[]).includes(key))).toBe(true);
      expect(after).toMatchObject({
        _id: before._id,
        slug: before.slug,
        createdAt: before.createdAt,
      });
    }
    // The publisher's only update goes through setForm, which refuses any other field.
    const source = readFileSync("src/lib/data/internal/privileged/form-publisher.ts", "utf8");
    expect(source.match(/\.updateOne\(/g)).toHaveLength(1);
    expect(source).toContain("{ $set: set }");
    expect([...formChanges]).toEqual(["status", "current", "updatedAt"]);
  });
});

describe("the command's entry", () => {
  it("reads publish, retire <slug> and reactivate <slug>, and nothing else", () => {
    expect(parseFormsArgs([])).toEqual({ command: "publish" });
    expect(parseFormsArgs(["publish"])).toEqual({ command: "publish" });
    expect(parseFormsArgs(["retire", "leave-request"])).toEqual({
      command: "retire",
      slug: "leave-request",
    });
    expect(parseFormsArgs(["reactivate", "leave-request"])).toEqual({
      command: "reactivate",
      slug: "leave-request",
    });
    for (const args of [
      ["publish", "leave-request"],
      ["retire"],
      ["reactivate"],
      ["retire", "a", "b"],
      ["remove", "leave-request"],
      ["--force"],
    ]) {
      expect(() => parseFormsArgs(args), args.join(" ")).toThrow(formsUsage);
    }
  });

  it("prints its own and the publisher's refusals, and only the name of any other error", () => {
    expect(failureLine(new FormsCommandError(formsUsage))).toBe(
      `The forms command did not run: ${formsUsage}`,
    );
    expect(failureLine(new FormPublisherError("retired", "Form x is retired."))).toContain(
      "Form x is retired.",
    );
    const driver = Object.assign(
      new Error("connect ECONNREFUSED mongodb://hr-forms:secret@db.internal:27017"),
      { name: "MongoServerSelectionError" },
    );
    const line = failureLine(driver);
    expect(line).toContain("MongoServerSelectionError");
    expect(line).not.toMatch(/secret|db\.internal|mongodb:/);
  });

  it("prints one line per form, saying when a retired one was skipped", () => {
    expect(seedLine({ slug: "leave-request", formId: "x", number: 1, outcome: "created" })).toBe(
      "leave-request: published as version 1 (version 1).",
    );
    expect(seedLine({ slug: "leave-request", formId: "x", number: 3, outcome: "unchanged" })).toBe(
      "leave-request: unchanged (version 3).",
    );
    expect(seedLine({ slug: "leave-request", outcome: "skipped_retired" })).toBe(
      "leave-request: skipped, it is retired (reactivate <slug> makes it active again).",
    );
    expect(
      seedLine({ slug: "leave-request", formId: "x", number: 2, outcome: "already_active" }),
    ).toBe("leave-request: already active, nothing changed (version 2).");
    expect(seedLine({ slug: "leave-request", outcome: "failed", reason: "No such thing." })).toBe(
      "leave-request: couldn't be set up. No such thing.",
    );
    expect(seedFailures([{ slug: "leave-request", outcome: "skipped_retired" }])).toBeNull();
  });
});

describe("the command's settings", () => {
  it("reads only the database name and the forms URL, the environment first", () => {
    const directory = mkdtempSync(join(tmpdir(), "forms-env-"));
    writeFileSync(join(directory, ".env.local"), "MONGODB_DATABASE=hr_demo\nMONGODB_URL=app-url\n");
    writeFileSync(
      join(directory, ".env.data"),
      'MONGODB_FORMS_URL="forms-url"\nMONGODB_RETENTION_URL=retention-url\n',
    );
    expect(formsEnvironment(directory, {})).toEqual({
      MONGODB_DATABASE: "hr_demo",
      MONGODB_FORMS_URL: "forms-url",
    });
    expect(formsEnvironment(directory, { MONGODB_FORMS_URL: "from-env" })).toMatchObject({
      MONGODB_FORMS_URL: "from-env",
    });
  });

  it("refuses a setting written twice", () => {
    const directory = mkdtempSync(join(tmpdir(), "forms-env-"));
    writeFileSync(join(directory, ".env.data"), "MONGODB_FORMS_URL=a\nMONGODB_FORMS_URL=b\n");
    expect(() => formsEnvironment(directory, {})).toThrow(/more than once/);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
