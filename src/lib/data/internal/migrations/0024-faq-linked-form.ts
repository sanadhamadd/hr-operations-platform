import type { Db, Document } from "mongodb";

import { collections } from "../collections";
import { faqVersionSchema } from "./0011-faqs";
import { faqSchemaWithReview } from "./0012-faq-review";
import { ensureCollection } from "./helpers";
import type { Migration } from "./types";

/*
 * A form an FAQ suggests. HR may link one form to an FAQ; the link is the form's id or null, never
 * free text or a URL. It is part of the FAQ's content, so every version's snapshot holds it and a
 * restore brings it back. It is optional in both validators: FAQs and versions written before
 * this migration have none, which reads as no link, so no existing document needs changing.
 */

const linkedForm: Document = { bsonType: ["objectId", "null"] };

/** The FAQ validator with its linked form. */
export function faqSchemaWithLinkedForm(): Document {
  const schema = faqSchemaWithReview();
  schema.properties.linkedForm = linkedForm;
  return schema;
}

/** The FAQ version validator, whose snapshot may hold the linked form. */
export function faqVersionSchemaWithLinkedForm(): Document {
  const schema = structuredClone(faqVersionSchema);
  schema.properties.snapshot.properties.linkedForm = linkedForm;
  return schema;
}

export const faqLinkedFormMigration: Migration = {
  id: 24,
  name: "let an FAQ suggest one form",
  async up(db: Db) {
    await ensureCollection(db, collections.faqs, faqSchemaWithLinkedForm());
    await ensureCollection(db, collections.faqVersions, faqVersionSchemaWithLinkedForm());
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
