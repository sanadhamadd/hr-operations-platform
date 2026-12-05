import type { Collection, Db, Document, IndexDescription } from "mongodb";

import { errorCodes, isServerError } from "../connection";
import { MigrationError } from "./types";

const enforcement = { validationLevel: "strict", validationAction: "error" } as const;

/**
 * Creates `name` with a `$jsonSchema` validator, or replaces the validator of an existing
 * collection.
 *
 * MongoDB 8.0 does not check existing documents against a new validator. When the collection
 * already exists, the new validator is applied first, so no further invalid writes can land, and
 * the existing documents are then checked. If any violate it, the previous validator is restored
 * and the migration fails, naming up to five of the documents.
 *
 * `insertExpr` adds an $expr condition for collections that are only ever inserted into, such as
 * one that compares a field with the server clock ($$NOW). It holds at the moment of the insert, so
 * it is left out when existing documents are checked: an old document is not invalid for being old.
 */
export async function ensureCollection(
  db: Db,
  name: string,
  schema: Document,
  { insertExpr }: { insertExpr?: Document } = {},
): Promise<void> {
  const validator = { $jsonSchema: schema, ...(insertExpr ? { $expr: insertExpr } : {}) };

  const [existing] = await db.listCollections({ name }).toArray();
  if (!existing) {
    try {
      await db.createCollection(name, { validator, ...enforcement });
      return;
    } catch (error) {
      // Another runner created it between the check and the create: fall through and update it.
      if (!isServerError(error, errorCodes.namespaceExists)) throw error;
    }
  }

  const previous = await collectionOptions(db, name);
  await db.command({ collMod: name, validator, ...enforcement });

  const violating = { $nor: [{ $jsonSchema: schema }] };
  const sample = await db
    .collection(name)
    .find(violating, { projection: { _id: 1 }, limit: 5 })
    .toArray();
  if (sample.length === 0) return;

  const count = await db.collection(name).countDocuments(violating);
  await db.command({
    collMod: name,
    validator: previous.validator ?? {},
    validationLevel: previous.validationLevel ?? "strict",
    validationAction: previous.validationAction ?? "error",
  });

  const ids = sample.map((document) => String(document._id)).join(", ");
  throw new MigrationError(
    `${count} existing document(s) in ${name} violate the new validator (for example ${ids}). ` +
      "The previous validator was restored.",
  );
}

async function collectionOptions(db: Db, name: string): Promise<Document> {
  const [info] = await db.listCollections({ name }).toArray();
  return (info as { options?: Document } | undefined)?.options ?? {};
}

/**
 * Creates indexes by explicit name. Creating an identical index again is a no-op; an index whose
 * name or key conflicts with an existing one fails, so a changed index needs a migration that
 * drops the old one deliberately.
 */
export async function ensureIndexes(
  collection: Collection,
  indexes: readonly (IndexDescription & { name: string })[],
): Promise<void> {
  if (indexes.length === 0) return;
  await collection.createIndexes([...indexes]);
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
