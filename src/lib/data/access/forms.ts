import "server-only";

import { ObjectId, type Document } from "mongodb";

import type { Chain, Field } from "@/lib/forms/fields";
import { fieldCaps, slugPattern } from "@/lib/forms/fields";

import { getDatabase } from "../internal/client";
import { collections } from "../internal/collections";
import { assertCapabilities, readAccessData, type Capabilities } from "../internal/policy";
import { formAudiences } from "./audiences";
import { readTimeLimitMs } from "./read-limits";

/*
 * Forms, as a member finds and fills them. A member sees a form when it is active and one of its
 * current version's audiences matches them. HR are members like any other here: unlike FAQs, a
 * form for one department is not shown to HR outside it, since only its audience may submit it.
 *
 * A form is reached by its slug, checked against the slug pattern before any read. An unknown,
 * retired or out-of-audience slug answers exactly as a missing one, so a slug never tells a member
 * that a form exists. The request service checks the audience and status again when a draft is
 * saved or submitted; this module only decides what is shown.
 */

/** A form in the catalog: enough to choose it. */
export type FormListing = {
  slug: string;
  title: string;
  description: string;
};

/** A form opened to fill in: its current version, with the fields a draft is checked against. */
export type FormForFilling = FormListing & {
  formId: string;
  versionId: string;
  number: number;
  chain: Chain;
  fields: Field[];
};

/** A form as an FAQ links it: where to open it, and what it is called. */
export type FormLink = { slug: string; title: string };

/** The most forms the catalog lists; there are a handful, and the read stays bounded. */
const catalogLimit = 200;

const forms = () => getDatabase().collection(collections.forms);
const versions = () => getDatabase().collection(collections.formVersions);

/** The slug, when it could name a form; anything else is never read. */
function slugOf(value: unknown): string | null {
  return typeof value === "string" &&
    value.length >= fieldCaps.slugMin &&
    value.length <= fieldCaps.slugMax &&
    slugPattern.test(value)
    ? value
    : null;
}

const listingOf = (slug: string, version: Document): FormListing => ({
  slug,
  title: String(version.title),
  description: String(version.description),
});

/** The forms the viewer may fill in, by slug. Retired forms and other audiences' are left out. */
export async function listForms(caps: Capabilities): Promise<FormListing[]> {
  const audiences = formAudiences(caps);
  const active = await readAccessData(() =>
    forms()
      .find(
        { status: "active" },
        {
          projection: { slug: 1, "current.versionId": 1 },
          sort: { slug: 1 },
          // The slug index keeps the read off a collection scan, and the limit keeps it bounded.
          hint: "slug_unique",
          limit: catalogLimit,
          maxTimeMS: readTimeLimitMs,
        },
      )
      .toArray(),
  );
  if (active.length === 0) return [];
  const slugByVersion = new Map(
    active.map((form) => [String(form.current?.versionId), String(form.slug)]),
  );
  const current = await readAccessData(() =>
    versions()
      .find(
        {
          _id: { $in: active.map((form) => form.current?.versionId as ObjectId) },
          audiences: { $in: audiences },
        },
        { projection: { title: 1, description: 1 }, maxTimeMS: readTimeLimitMs },
      )
      .toArray(),
  );
  return current
    .map((version) => listingOf(slugByVersion.get(String(version._id)) ?? "", version))
    .filter((form) => form.slug !== "")
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
}

/**
 * The current version of this active form, when one of its audiences is the viewer's; otherwise
 * null. getForm and formLinkFor both read it here, so a link never shows a form the viewer can't
 * open.
 */
async function currentVersionFor(
  caps: Capabilities,
  form: Document,
  projection: Document,
): Promise<Document | null> {
  return readAccessData(() =>
    versions().findOne(
      {
        _id: form.current?.versionId as ObjectId,
        formId: form._id,
        audiences: { $in: formAudiences(caps) },
      },
      { projection, maxTimeMS: readTimeLimitMs },
    ),
  );
}

/**
 * The form with this slug, at its current version, when the viewer may fill it in; otherwise
 * null, the same for a slug that is malformed, unknown, retired or for another audience.
 */
export async function getForm(caps: Capabilities, slug: unknown): Promise<FormForFilling | null> {
  assertCapabilities(caps);
  const wanted = slugOf(slug);
  if (wanted === null) return null;
  const form = await readAccessData(() =>
    forms().findOne(
      { slug: wanted, status: "active" },
      { projection: { slug: 1, current: 1 }, maxTimeMS: readTimeLimitMs },
    ),
  );
  if (!form) return null;
  const version = await currentVersionFor(caps, form, {
    number: 1,
    title: 1,
    description: 1,
    chain: 1,
    fields: 1,
  });
  if (!version) return null;
  return {
    ...listingOf(wanted, version),
    formId: String(form._id),
    versionId: String(version._id),
    number: Number(version.number),
    chain: version.chain as Chain,
    fields: version.fields as Field[],
  };
}

/**
 * The form with this id as a link the viewer may follow: its slug and its current title, when it
 * is active and for the viewer, by the same rule as getForm; otherwise null, the same for an id
 * that is malformed, unknown, retired or for another audience. An FAQ's form link is read here.
 */
export async function formLinkFor(caps: Capabilities, formId: unknown): Promise<FormLink | null> {
  assertCapabilities(caps);
  const id =
    typeof formId === "string" && /^[0-9a-f]{24}$/.test(formId) ? new ObjectId(formId) : null;
  if (!id) return null;
  const form = await readAccessData(() =>
    forms().findOne(
      { _id: id, status: "active" },
      { projection: { slug: 1, current: 1 }, maxTimeMS: readTimeLimitMs },
    ),
  );
  const slug = slugOf(form?.slug);
  if (!form || slug === null) return null;
  const version = await currentVersionFor(caps, form, { title: 1 });
  return version ? { slug, title: String(version.title) } : null;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
