import { randomUUID } from "node:crypto";

import { ObjectId, type MongoClient } from "mongodb";

import { checkDefinition, type Field, type FormDefinition } from "../../../forms/fields";
import { auditActor, cliActor, objectIdPattern } from "./rules";
import { inFormTransaction, type FormTx } from "./transaction";

/*
 * The form publisher: the only writer of forms and their versions. It runs from the command line
 * as the hr-forms user, whose role can insert and update forms, insert versions and insert audit
 * events, and nothing else. The web process can read forms but never change a chain, an audience
 * or a field.
 *
 * A publish is idempotent. A definition the same as the form's current version writes nothing; a
 * changed one inserts the next version and points the form at it, in one transaction; a new slug
 * makes the form and its first version. Versions are only ever inserted, so a request always names
 * the exact version it was made with. Retiring a form stops new drafts and submits; requests
 * already waiting run on. A retired form stays retired: publishing it is refused unless the
 * caller asks to reactivate it, which makes it active again as a new version, audited as a
 * publish marked as a reactivation. Asking to reactivate a form that is already active writes
 * nothing and says so. So running the seed command again never undoes a retire. An
 * audience naming a department that doesn't exist is refused.
 */

/** The database user the publisher must connect as. */
export const formPublisherUser = "hr-forms";

export type FormPublisherErrorCode = "invalid_definition" | "not_found" | "conflict" | "retired";

export class FormPublisherError extends Error {
  constructor(
    readonly code: FormPublisherErrorCode,
    message: string,
    /** For an invalid definition, each problem by position and rule; never a value. */
    readonly problems: readonly string[] = [],
  ) {
    super(message);
    this.name = "FormPublisherError";
  }
}

export type PublishResult = {
  slug: string;
  formId: string;
  number: number;
  outcome: "created" | "new_version" | "reactivated" | "already_active" | "unchanged";
};

export type RetireResult = { slug: string; outcome: "retired" | "unchanged" };

export type PublishOptions = {
  /** Make a retired form active again. Without it, publishing a retired form is refused. */
  reactivate?: boolean;
};

export type FormPublisher = {
  publish(definition: FormDefinition, options?: PublishOptions): Promise<PublishResult>;
  retire(slug: string): Promise<RetireResult>;
};

/**
 * A field as stored: only the properties its type has, in a fixed order, so nothing else a
 * definition carries can reach the store and two equal definitions store equal documents.
 */
export function storedField(field: Field): Record<string, unknown> {
  const base: Record<string, unknown> = { key: field.key, label: field.label };
  if (field.help !== undefined) base.help = field.help;
  base.type = field.type;
  base.required = field.required;
  switch (field.type) {
    case "text":
    case "longText":
      return { ...base, maxLength: field.maxLength };
    case "date":
      return { ...base, minDaysAhead: field.minDaysAhead, maxDaysAhead: field.maxDaysAhead };
    case "dateRange":
      return {
        ...base,
        minDaysAhead: field.minDaysAhead,
        maxDaysAhead: field.maxDaysAhead,
        maxSpanDays: field.maxSpanDays,
      };
    case "integer":
      return { ...base, min: field.min, max: field.max };
    case "choice":
      return {
        ...base,
        options: field.options.map(({ value, label }) => ({ value, label })),
      };
    case "checkbox":
      return base;
  }
}

/** A version's content as stored, without its ids, number or time. */
export function storedContent(definition: FormDefinition) {
  return {
    title: definition.title,
    description: definition.description,
    audiences: [...definition.audiences],
    chain: [...definition.chain],
    fields: definition.fields.map(storedField),
  };
}

/** A canonical text of a value, keys sorted, for comparing stored content with a definition. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const sameContent = (version: Record<string, unknown>, content: ReturnType<typeof storedContent>) =>
  canonical({
    title: version.title,
    description: version.description,
    audiences: version.audiences,
    chain: version.chain,
    fields: version.fields,
  }) === canonical(content);

/** Refuses a client that is not authenticated as the publisher user of `database`. */
function assertPublisherClient(client: MongoClient, database: string): void {
  const credentials = client.options?.credentials;
  if (credentials?.username !== formPublisherUser || credentials.source !== database) {
    throw new Error("The form publisher must connect as the hr-forms user of its database.");
  }
}

const duplicateKey = (error: unknown) =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === 11000;

/**
 * Refuses an audience naming a department that doesn't exist: a mistyped id would hide the form
 * from everyone it was meant for, with nothing to show why. Read in the publish's transaction.
 * The problem names the audience's position, never its value.
 */
async function checkDepartments(tx: FormTx, audiences: readonly string[]): Promise<void> {
  const problems: string[] = [];
  for (const [index, audience] of audiences.entries()) {
    if (!objectIdPattern.test(audience)) continue;
    const found = await tx.departments.findOne(
      { _id: new ObjectId(audience) },
      { projection: { _id: 1 } },
    );
    if (!found) problems.push(`audience ${index + 1}: no such department`);
  }
  if (problems.length > 0) {
    throw new FormPublisherError(
      "invalid_definition",
      `The form definition can't be published: ${problems.join("; ")}.`,
      problems,
    );
  }
}

/** Writes the audit event for a change to a form: its number and status only, never content. */
async function audit(
  tx: FormTx,
  action: "forms.published" | "forms.retired",
  formId: ObjectId,
  before: { number: number; status: string } | null,
  after: { number: number; status: string; reactivated?: true },
  requestId: string,
  at: Date,
): Promise<void> {
  await tx.auditEvents.insertOne({
    at,
    actor: auditActor(cliActor),
    action,
    target: { type: "form", id: formId },
    before,
    after,
    requestId,
  });
}

export function createFormPublisher({
  client,
  database,
  now = () => new Date(),
}: {
  client: MongoClient;
  database: string;
  now?: () => Date;
}): FormPublisher {
  assertPublisherClient(client, database);

  async function publish(
    definition: FormDefinition,
    { reactivate = false }: PublishOptions = {},
  ): Promise<PublishResult> {
    const problems = checkDefinition(definition);
    if (problems.length > 0) {
      throw new FormPublisherError(
        "invalid_definition",
        `The form definition can't be published: ${problems.join("; ")}.`,
        problems,
      );
    }
    const content = storedContent(definition);
    // One id per publish, carried by its audit event, as the provisioner does: a command run
    // that publishes three forms writes three.
    const requestId = randomUUID();
    try {
      return await inFormTransaction(client, database, async (tx) => {
        const at = now();
        const form = await tx.forms.findOne({ slug: definition.slug });
        if (!form) {
          await checkDepartments(tx, definition.audiences);
          const formId = new ObjectId();
          const versionId = new ObjectId();
          await tx.formVersions.insertOne({
            _id: versionId,
            formId,
            number: 1,
            ...content,
            publishedAt: at,
          });
          await tx.forms.insertOne({
            _id: formId,
            slug: definition.slug,
            status: "active",
            current: { versionId, number: 1 },
            createdAt: at,
            updatedAt: at,
          });
          await audit(
            tx,
            "forms.published",
            formId,
            null,
            { number: 1, status: "active" },
            requestId,
            at,
          );
          return { slug: definition.slug, formId: String(formId), number: 1, outcome: "created" };
        }

        const number = Number(form.current?.number);
        const current = await tx.formVersions.findOne({
          _id: form.current?.versionId,
          formId: form._id,
        });
        if (!current || !Number.isInteger(number)) {
          throw new Error(`Form ${definition.slug} points at a version that doesn't exist.`);
        }
        const before = { number, status: String(form.status) };

        if (form.status === "retired" && !reactivate) {
          throw new FormPublisherError(
            "retired",
            `Form ${definition.slug} is retired; it is made active again only when asked to.`,
          );
        }
        // Reactivating is for a retired form: an active one is left as it is, even if its
        // definition changed, since a change is published by a plain publish.
        if (reactivate && form.status === "active") {
          return {
            slug: definition.slug,
            formId: String(form._id),
            number,
            outcome: "already_active",
          };
        }
        // The two status answers above come before the audience check, so a retired form whose
        // department was since deleted is still skipped as retired. Anything that publishes,
        // reactivating included, checks its departments here.
        await checkDepartments(tx, definition.audiences);
        if (form.status === "active" && sameContent(current, content)) {
          return { slug: definition.slug, formId: String(form._id), number, outcome: "unchanged" };
        }

        // A changed form, or a retired one reactivated, gets the next version. Reactivating
        // a retired form is a new version too, so the version a request names always says
        // whether the form was taking requests when it was published.
        const reactivated = form.status === "retired";
        const next = number + 1;
        const versionId = new ObjectId();
        // The unique { formId, number } index refuses a second version with this number.
        await tx.formVersions.insertOne({
          _id: versionId,
          formId: form._id,
          number: next,
          ...content,
          publishedAt: at,
        });
        await setForm(tx, form._id, number, {
          status: "active",
          current: { versionId, number: next },
          updatedAt: at,
        });
        await audit(
          tx,
          "forms.published",
          form._id,
          before,
          reactivated
            ? { number: next, status: "active", reactivated: true }
            : { number: next, status: "active" },
          requestId,
          at,
        );
        return {
          slug: definition.slug,
          formId: String(form._id),
          number: next,
          outcome: reactivated ? "reactivated" : "new_version",
        };
      });
    } catch (error) {
      if (duplicateKey(error)) {
        throw new FormPublisherError(
          "conflict",
          `Form ${definition.slug} was published by another run at the same time; run the command again.`,
        );
      }
      throw error;
    }
  }

  async function retire(slug: string): Promise<RetireResult> {
    const requestId = randomUUID();
    return inFormTransaction(client, database, async (tx) => {
      const form = typeof slug === "string" ? await tx.forms.findOne({ slug }) : null;
      if (!form) throw new FormPublisherError("not_found", "No form has that slug.");
      if (form.status === "retired") return { slug, outcome: "unchanged" };
      const number = Number(form.current?.number);
      if (!Number.isInteger(number)) throw new Error(`Form ${slug} has no current version.`);
      const at = now();
      await setForm(tx, form._id, number, { status: "retired", updatedAt: at });
      await audit(
        tx,
        "forms.retired",
        form._id,
        { number, status: "active" },
        { number, status: "retired" },
        requestId,
        at,
      );
      return { slug, outcome: "retired" };
    });
  }

  return { publish, retire };
}

/**
 * The only fields a form's update may change. The hr-forms role's update covers the whole
 * document, which the database can't narrow to fields, so this is the limit: a slug or creation
 * time is never rewritten.
 */
export const formChanges = Object.freeze(["status", "current", "updatedAt"] as const);

/**
 * Updates a form only if it is still at the version this attempt read, so a change made in
 * between is never overwritten; the transaction then conflicts and the driver retries it. This is
 * the publisher's only update.
 */
async function setForm(
  tx: FormTx,
  formId: ObjectId,
  number: number,
  set: Partial<Record<(typeof formChanges)[number], unknown>>,
): Promise<void> {
  const extra = Object.keys(set).filter((key) => !(formChanges as readonly string[]).includes(key));
  if (extra.length > 0) throw new Error("A form update may change only its status and version.");
  const { matchedCount } = await tx.forms.updateOne(
    { _id: formId, "current.number": number },
    { $set: set },
  );
  if (matchedCount !== 1) {
    throw new FormPublisherError(
      "conflict",
      "The form changed while it was being published; run the command again.",
    );
  }
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
