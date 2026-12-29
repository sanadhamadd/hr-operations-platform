/*
 * `npm run data:forms`: publishes the sample forms; `npm run data:forms -- retire <slug>` retires
 * one, and `npm run data:forms -- reactivate <slug>` makes a retired sample form active again.
 * It connects as the hr-forms user, whose URL is read from .env.data and never from the
 * application's environment; the database name comes from .env.local. The files are parsed
 * here rather than loaded, so the other passwords in them never enter the process. Nothing secret
 * is printed. Running it again changes nothing unless a sample form changed, and it never makes a
 * retired form active again: that form is skipped, and the output says so.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { FormDefinition } from "../../../forms/fields";
import { addressChange, equipmentRequest, leaveRequest } from "../../../forms/samples";
import { readDataConfig } from "../config";
import { createMongoClient } from "../connection";
import {
  createFormPublisher,
  FormPublisherError,
  type FormPublisher,
  type PublishResult,
} from "../privileged/form-publisher";

/** The forms a new installation starts with: synthetic examples, not real HR processes. */
export const seedForms: readonly FormDefinition[] = [leaveRequest, equipmentRequest, addressChange];

/**
 * What the seed command did with one form: published it, skipped it as retired, or couldn't set it
 * up, with the publisher's reason, whose words hold no value.
 */
export type SeedResult =
  | PublishResult
  | { slug: string; outcome: "skipped_retired" }
  | { slug: string; outcome: "failed"; reason: string };

/**
 * Publishes every seed form, in order, and reports what happened to each. A retired form is
 * skipped, never made active again: someone retired it on purpose. A form the publisher refuses,
 * for example one whose audience names a department since deleted, is reported and the rest are
 * still set up. Any other error, the database's included, stops the run.
 */
export async function publishSeedForms(
  publisher: FormPublisher,
  forms: readonly FormDefinition[] = seedForms,
): Promise<SeedResult[]> {
  const results: SeedResult[] = [];
  for (const definition of forms) {
    try {
      results.push(await publisher.publish(definition));
    } catch (error) {
      if (!(error instanceof FormPublisherError)) throw error;
      results.push(
        error.code === "retired"
          ? { slug: definition.slug, outcome: "skipped_retired" }
          : { slug: definition.slug, outcome: "failed", reason: error.message },
      );
    }
  }
  return results;
}

/** The closing line when some seed forms couldn't be set up, or null when all were. */
export function seedFailures(results: readonly SeedResult[]): string | null {
  const failed = results.filter((result) => result.outcome === "failed").map(({ slug }) => slug);
  if (failed.length === 0) return null;
  return `${failed.length} of ${results.length} sample forms couldn't be set up: ${failed.join(", ")}.`;
}

/** Makes the retired seed form with `slug` active again, as its sample defines it now. */
export async function reactivateSeedForm(
  publisher: FormPublisher,
  slug: string,
): Promise<PublishResult> {
  const definition = seedForms.find((form) => form.slug === slug);
  if (!definition) throw new FormPublisherError("not_found", "No sample form has that slug.");
  return publisher.publish(definition, { reactivate: true });
}

/** The only settings the command uses, and the file each is read from when unset. */
const commandKeys = { MONGODB_DATABASE: ".env.local", MONGODB_FORMS_URL: ".env.data" } as const;

/** Reads exactly the command's two settings: from the environment when set, else from its file. */
export function formsEnvironment(
  directory: string = process.cwd(),
  env: Record<string, string | undefined> = process.env,
): Record<keyof typeof commandKeys, string | undefined> {
  const settings = {} as Record<keyof typeof commandKeys, string | undefined>;
  for (const [key, file] of Object.entries(commandKeys) as [keyof typeof commandKeys, string][]) {
    const path = join(directory, file);
    const text = existsSync(path) ? readFileSync(path, "utf8") : "";
    const matches = [...text.matchAll(new RegExp(`^\\s*(?:export\\s+)?${key}=(.*)$`, "gm"))];
    if (matches.length > 1) {
      throw new FormsCommandError(`${key} appears more than once in ${file}.`);
    }
    const raw = matches[0]?.[1]?.trim();
    const quoted = raw ? /^(["'])(.*)\1$/.exec(raw) : null;
    settings[key] = env[key] || (quoted ? quoted[2] : raw) || undefined;
  }
  return settings;
}

const outcomeWords: Record<PublishResult["outcome"], string> = {
  created: "published as version 1",
  new_version: "published as a new version",
  reactivated: "made active again",
  already_active: "already active, nothing changed",
  unchanged: "unchanged",
};

export const formsUsage = "Usage: forms.ts [publish] | retire <slug> | reactivate <slug>";

/** A refusal of the command's own, whose words are safe to print. */
export class FormsCommandError extends Error {}

/**
 * What the command prints when it fails. Its own refusals and the publisher's say what to fix and
 * never hold a value; any other error, a driver's included, may carry a host or a URL, so only its
 * name is printed.
 */
export function failureLine(error: unknown): string {
  if (error instanceof FormsCommandError || error instanceof FormPublisherError) {
    return `The forms command did not run: ${error.message}`;
  }
  const name = error instanceof Error ? error.name : "unknown error";
  return `The forms command did not run (${name}). Check the database is running and the settings are right.`;
}

export type FormsCommand =
  { command: "publish" } | { command: "retire" | "reactivate"; slug: string };

/** The command's arguments, or a usage error for anything else. */
export function parseFormsArgs(args: readonly string[]): FormsCommand {
  const [command = "publish", slug, ...rest] = args;
  if (command === "publish" && slug === undefined) return { command };
  if ((command === "retire" || command === "reactivate") && slug && rest.length === 0) {
    return { command, slug };
  }
  throw new FormsCommandError(formsUsage);
}

/** The line the command prints for one seed form. */
export function seedLine(result: SeedResult): string {
  if (result.outcome === "skipped_retired") {
    return `${result.slug}: skipped, it is retired (reactivate <slug> makes it active again).`;
  }
  if (result.outcome === "failed") return `${result.slug}: couldn't be set up. ${result.reason}`;
  return `${result.slug}: ${outcomeWords[result.outcome]} (version ${result.number}).`;
}

async function main(args: string[]): Promise<void> {
  const parsed = parseFormsArgs(args);
  const env = formsEnvironment();
  if (!env.MONGODB_FORMS_URL)
    throw new FormsCommandError(
      "MONGODB_FORMS_URL must be set (npm run data:setup writes it to .env.data).",
    );
  const { url, database } = readDataConfig({
    MONGODB_URL: env.MONGODB_FORMS_URL,
    MONGODB_DATABASE: env.MONGODB_DATABASE,
  });
  const client = createMongoClient(url);
  try {
    const publisher = createFormPublisher({ client, database });
    if (parsed.command === "retire") {
      const { slug } = parsed;
      const { outcome } = await publisher.retire(slug);
      console.log(outcome === "retired" ? `Retired ${slug}.` : `${slug} was already retired.`);
      return;
    }
    if (parsed.command === "reactivate") {
      console.log(seedLine(await reactivateSeedForm(publisher, parsed.slug)));
      return;
    }
    const results = await publishSeedForms(publisher);
    for (const result of results) console.log(seedLine(result));
    const failures = seedFailures(results);
    if (failures) {
      console.error(failures);
      process.exitCode = 1;
    }
  } finally {
    await client.close();
  }
}

const isEntryPoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(failureLine(error));
    process.exitCode = 1;
  });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
