import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { buildAnswer } from "@/lib/data/access/answers";
import * as reads from "@/lib/data/access/faqs";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import type { Capabilities } from "@/lib/data/internal/policy";
import {
  createContentService,
  type ContentService,
  type FaqInput,
} from "@/lib/data/internal/privileged/content-service";
import { actingUser } from "@/lib/data/internal/privileged/people-service";

import {
  addMember,
  addOrg,
  capsFor,
  sessionFor,
  useAppDatabase,
  type Org,
} from "./access/fixtures";
import type { TestDatabase } from "./support";

// The services and reads are server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

/*
 * An FAQ's linked form (design section 6). The link is a form id or null, checked on write to be an
 * active form, kept in every version so a restore brings it back, kept by a merge's survivor and
 * given to a split's new FAQ only when asked. It is shown only for an active form whose audiences
 * include the viewer, by the forms' own rule: no HR see-all, and "hr" matching HR members.
 */

let db: TestDatabase;
let root: Db;
let org: Org;
let service: ContentService;
let writer: ReturnType<typeof actingUser>;
let engineeringId: unknown;
const viewers: Record<"payroll" | "engineering" | "hr", Capabilities> = {} as never;

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const contentAdmin = await db.as("contentAdmin");
  service = createContentService({ client: contentAdmin.client, database: db.name });
  org = await addOrg(root);
  engineeringId = (await root.collection(collections.departments).findOne({ code: "ENG" }))?._id;
  const hr = await addMember(root, org, { role: "hr", permissions: [] });
  writer = actingUser({ userId: hr.authUserId });
  viewers.hr = await capsFor(sessionFor(hr.authUserId));
  const payroll = await addMember(root, org, { role: "employee" });
  viewers.payroll = await capsFor(sessionFor(payroll.authUserId));
  const engineering = await addMember(
    root,
    org,
    { role: "employee" },
    { departmentId: engineeringId },
  );
  viewers.engineering = await capsFor(sessionFor(engineering.authUserId));
});

afterAll(async () => {
  await db?.drop();
});

let sequence = 0;
const requestId = () => `req-linked-form-${++sequence}`;
const change = () => ({ reason: "Test change", requestId: requestId() });

const input = (extra: Partial<FaqInput> = {}): FaqInput => ({
  question: `How do I ask for equipment (${++sequence})?`,
  answer: "Use the equipment request form.",
  audiences: ["all"],
  phrasings: [`Where do I order a monitor (${sequence})?`],
  linkedSections: [],
  ...extra,
});

/** A form as the publisher stores one, written directly for the test. */
async function addForm({
  status = "active",
  audiences = ["all"],
}: { status?: "active" | "retired"; audiences?: string[] } = {}) {
  const formId = org.newId();
  const versionId = org.newId();
  const slug = `linked-form-${++sequence}`;
  const title = `Request equipment ${sequence}`;
  const at = new Date();
  await root.collection(collections.formVersions).insertOne({
    _id: versionId,
    formId,
    number: 1,
    title,
    description: "",
    audiences,
    chain: ["hr"],
    fields: [{ key: "item", label: "Item", type: "text", required: true, maxLength: 50 }],
    publishedAt: at,
  } as Document);
  await root.collection(collections.forms).insertOne({
    _id: formId,
    slug,
    status,
    current: { versionId, number: 1 },
    createdAt: at,
    updatedAt: at,
  } as Document);
  return { id: String(formId), slug, title };
}

const retire = (formId: string) =>
  root
    .collection(collections.forms)
    .updateOne({ _id: oidOf(formId) }, { $set: { status: "retired" } });
const oidOf = (hex: string) => {
  const make = (org.newId() as object).constructor as new (hex: string) => unknown;
  return new make(hex) as never;
};
const faqOf = (id: string) => root.collection(collections.faqs).findOne({ _id: oidOf(id) });
const linkOf = async (id: string) => {
  const link = (await faqOf(id))?.linkedForm;
  return link == null ? null : String(link);
};
const versionOf = async (id: string) => Number((await faqOf(id))?.version);

describe("writing a link", () => {
  it("stores an active form's id and shows it to a viewer in its audiences", async () => {
    const form = await addForm();
    const { faqId } = await service.createFaq(writer, input({ linkedForm: form.id }), change());
    expect(await linkOf(faqId)).toBe(form.id);
    const shown = { slug: form.slug, title: form.title };
    expect(await reads.getFaq(viewers.payroll, faqId)).toMatchObject({ form: shown });
    expect(await buildAnswer(viewers.payroll, faqId)).toMatchObject({ form: shown });
  });

  it.each([
    ["a form id that doesn't exist", () => "65a1b2c3d4e5f60718293a4b"],
    ["a retired form", async () => (await addForm({ status: "retired" })).id],
    ["text that isn't an id", () => "/forms/leave-request"],
    ["an operator object", () => ({ $ne: null }) as never],
    ["a number", () => 42 as never],
  ])("refuses %s and writes nothing", async (_, linkedForm) => {
    const before = await root.collection(collections.faqs).countDocuments();
    await expect(
      service.createFaq(writer, input({ linkedForm: await linkedForm() }), change()),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(await root.collection(collections.faqs).countDocuments()).toBe(before);
  });

  it("keeps the link when an edit leaves it out, and clears it only when told", async () => {
    const form = await addForm();
    const { faqId } = await service.createFaq(writer, input({ linkedForm: form.id }), change());
    const kept = input();
    await service.editFaq(writer, faqId, 1, kept, change());
    expect(await linkOf(faqId)).toBe(form.id);

    await service.editFaq(writer, faqId, 2, { ...kept, linkedForm: null }, change());
    expect(await linkOf(faqId)).toBeNull();
    const audit = await root
      .collection(collections.auditEvents)
      .find({ "target.id": oidOf(faqId), action: "faq.edit" }, { sort: { _id: 1 } })
      .toArray();
    expect(audit.map((event) => event.after.changed)).toEqual([
      expect.not.arrayContaining(["linkedForm"]),
      ["linkedForm"],
    ]);
  });

  it("refuses an edit to a forged link, leaving the FAQ as it was", async () => {
    const form = await addForm();
    const { faqId } = await service.createFaq(writer, input({ linkedForm: form.id }), change());
    await expect(
      service.editFaq(
        writer,
        faqId,
        1,
        input({ linkedForm: "65a1b2c3d4e5f60718293a4c" }),
        change(),
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(await linkOf(faqId)).toBe(form.id);
    expect(await versionOf(faqId)).toBe(1);
  });
});

describe("who sees the link", () => {
  it("shows a department's form only to that department, HR included only if in it", async () => {
    const form = await addForm({ audiences: [String(engineeringId)] });
    const { faqId } = await service.createFaq(writer, input({ linkedForm: form.id }), change());
    expect((await reads.getFaq(viewers.engineering, faqId))?.form).toEqual({
      slug: form.slug,
      title: form.title,
    });
    // The FAQ itself is for everyone; only its link is held back.
    expect(await reads.getFaq(viewers.payroll, faqId)).toMatchObject({ id: faqId, form: null });
    expect(await reads.getFaq(viewers.hr, faqId)).toMatchObject({ id: faqId, form: null });
    expect(await buildAnswer(viewers.payroll, faqId)).toMatchObject({ form: null });
  });

  it("shows an HR form to HR members only", async () => {
    const form = await addForm({ audiences: ["hr"] });
    const { faqId } = await service.createFaq(writer, input({ linkedForm: form.id }), change());
    expect((await reads.getFaq(viewers.hr, faqId))?.form).toMatchObject({ slug: form.slug });
    expect((await reads.getFaq(viewers.payroll, faqId))?.form).toBeNull();
  });

  it("hides a form retired after linking, and still allows unrelated edits", async () => {
    const form = await addForm();
    const { faqId } = await service.createFaq(writer, input({ linkedForm: form.id }), change());
    await retire(form.id);
    expect((await reads.getFaq(viewers.payroll, faqId))?.form).toBeNull();
    // The link stays stored, so an edit that doesn't touch it isn't refused for it.
    await service.editFaq(writer, faqId, 1, input(), change());
    expect(await linkOf(faqId)).toBe(form.id);
  });

  it("reads an FAQ written before links existed as having none", async () => {
    const { faqId } = await service.createFaq(writer, input(), change());
    await root
      .collection(collections.faqs)
      .updateOne({ _id: oidOf(faqId) }, { $unset: { linkedForm: "" } });
    expect((await reads.getFaq(viewers.payroll, faqId))?.form).toBeNull();
    await service.editFaq(writer, faqId, 1, input(), change());
    expect(await linkOf(faqId)).toBeNull();
  });
});

describe("history, merge and split", () => {
  it("brings a link back on restore, and refuses to restore one to a retired form", async () => {
    const form = await addForm();
    const { faqId } = await service.createFaq(writer, input({ linkedForm: form.id }), change());
    await service.editFaq(writer, faqId, 1, input({ linkedForm: null }), change());
    await service.restoreFaq(writer, faqId, 2, 1, change());
    expect(await linkOf(faqId)).toBe(form.id);

    await service.editFaq(writer, faqId, 3, input({ linkedForm: null }), change());
    await retire(form.id);
    await expect(service.restoreFaq(writer, faqId, 4, 1, change())).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("has since been retired"),
    });
    expect(await linkOf(faqId)).toBeNull();
  });

  it("keeps the survivor's own link on a merge", async () => {
    const kept = await addForm();
    const other = await addForm();
    const survivor = await service.createFaq(writer, input({ linkedForm: kept.id }), change());
    const merged = await service.createFaq(writer, input({ linkedForm: other.id }), change());
    await service.mergeFaq(writer, merged.faqId, 1, survivor.faqId, 1, change());
    expect(await linkOf(survivor.faqId)).toBe(kept.id);
  });

  it("gives a survivor with no link the merged FAQ's, unless that form is retired", async () => {
    const other = await addForm();
    const unlinked = await service.createFaq(writer, input(), change());
    const linked = await service.createFaq(writer, input({ linkedForm: other.id }), change());
    await service.mergeFaq(writer, linked.faqId, 1, unlinked.faqId, 1, change());
    expect(await linkOf(unlinked.faqId)).toBe(other.id);

    const retiring = await addForm();
    const plain = await service.createFaq(writer, input(), change());
    const stale = await service.createFaq(writer, input({ linkedForm: retiring.id }), change());
    await retire(retiring.id);
    await service.mergeFaq(writer, stale.faqId, 1, plain.faqId, 1, change());
    expect(await linkOf(plain.faqId)).toBeNull();
  });

  it("gives a split's new FAQ no link unless the split gives one, and the source keeps its own", async () => {
    const form = await addForm();
    const other = await addForm();
    const source = input({ linkedForm: form.id, phrasings: ["Monitor?", "Keyboard?", "Mouse?"] });
    const { faqId } = await service.createFaq(writer, source, change());

    const plain = await service.splitFaq(
      writer,
      faqId,
      1,
      input({ phrasings: ["Monitor?"] }),
      change(),
    );
    expect(await linkOf(plain.faqId)).toBeNull();
    expect(await linkOf(faqId)).toBe(form.id);

    const given = await service.splitFaq(
      writer,
      faqId,
      plain.sourceVersion,
      input({ phrasings: ["Keyboard?"], linkedForm: other.id }),
      change(),
    );
    expect(await linkOf(given.faqId)).toBe(other.id);
    expect(await linkOf(faqId)).toBe(form.id);
  });
});

describe("the editor's choices", () => {
  it("lists every active form for HR by title, with no retired form, and refuses anyone else", async () => {
    const active = await addForm({ audiences: [String(engineeringId)] });
    const retired = await addForm({ status: "retired" });
    const listed = await reads.listLinkableForms(viewers.hr);
    expect(listed).toContainEqual({ id: active.id, slug: active.slug, title: active.title });
    expect(listed.map((form) => form.id)).not.toContain(retired.id);
    const titles = listed.map((form) => form.title);
    expect(titles).toEqual([...titles].sort());
    await expect(reads.listLinkableForms(viewers.payroll)).rejects.toThrow();
  });

  it("gives the editor the FAQ's link even when its form is retired", async () => {
    const form = await addForm();
    const { faqId } = await service.createFaq(writer, input({ linkedForm: form.id }), change());
    expect((await reads.getFaqForEdit(viewers.hr, faqId))?.linkedForm).toBe(form.id);
    await retire(form.id);
    expect((await reads.getFaqForEdit(viewers.hr, faqId))?.linkedForm).toBe(form.id);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
