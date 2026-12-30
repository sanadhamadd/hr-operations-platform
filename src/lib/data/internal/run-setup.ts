/*
 * `npm run data:setup`: prepares a MongoDB database for the application. It creates or updates
 * the custom roles and their users and applies the migrations, and is safe to run again.
 *
 * The users' passwords live in .env.data beside the root password: generated on the first run,
 * never in .env or .env.local, which Next.js loads into the application. Only the connection
 * strings the application needs are written to .env.local. The provisioner's, the indexer's, the
 * notifier's, the form publisher's and the retention command's go into .env.data with the
 * passwords, since only the command line and those processes use them. Nothing secret is printed.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveExtensionlessImports } from "./provisioner/loader.ts";
import { rootUrlFrom } from "./seed/root-url.ts";
import { isLocalUrl } from "./seed/seed.ts";

export const passwordKeys = {
  appPassword: "MONGODB_APP_PASSWORD",
  peopleAdminPassword: "MONGODB_PEOPLE_ADMIN_PASSWORD",
  adminPassword: "MONGODB_ADMIN_PASSWORD",
  provisionerPassword: "MONGODB_PROVISIONER_PASSWORD",
  contentAdminPassword: "MONGODB_CONTENT_ADMIN_PASSWORD",
  indexerPassword: "MONGODB_INDEXER_PASSWORD",
  questionsPassword: "MONGODB_QUESTIONS_PASSWORD",
  requestsPassword: "MONGODB_REQUESTS_PASSWORD",
  formsPassword: "MONGODB_FORMS_PASSWORD",
  retentionPassword: "MONGODB_RETENTION_PASSWORD",
  notifierPassword: "MONGODB_NOTIFIER_PASSWORD",
  noticesPassword: "MONGODB_NOTICES_PASSWORD",
  suggestionsPassword: "MONGODB_SUGGESTIONS_PASSWORD",
  accessLogPassword: "MONGODB_ACCESS_LOG_PASSWORD",
} as const;

type Passwords = Record<keyof typeof passwordKeys, string>;
const secret = () => randomBytes(24).toString("base64url");

const readKey = (text: string, key: string) => new RegExp(`^${key}=(.+)$`, "m").exec(text)?.[1];

/**
 * The users' passwords from `file`, adding any that is missing as a fresh random value. The file
 * stays readable by its owner only.
 */
export function passwordsIn(file: string): Passwords {
  let text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const passwords = {} as Passwords;
  for (const [field, key] of Object.entries(passwordKeys) as [keyof Passwords, string][]) {
    let value = readKey(text, key);
    if (!value) {
      value = secret();
      text = `${text}${text && !text.endsWith("\n") ? "\n" : ""}${key}=${value}\n`;
    }
    passwords[field] = value;
  }
  writeFileSync(file, text, { mode: 0o600 });
  chmodSync(file, 0o600);
  return passwords;
}

/** Refuses production, and a remote root URL unless the caller says so explicitly. */
export function assertSetupTarget(
  rootUrl: string,
  env: Record<string, string | undefined>,
  allowRemote: boolean,
): void {
  if (env.NODE_ENV === "production") {
    throw new Error("data:setup does not run with NODE_ENV=production.");
  }
  if (!allowRemote && !isLocalUrl(rootUrl)) {
    throw new Error(
      "data:setup prepares the local container only; pass --allow-remote to set up another server.",
    );
  }
}

const localUrl = (database: string, port: string, user: string, password: string) =>
  `mongodb://${user}:${encodeURIComponent(password)}@127.0.0.1:${port}/?directConnection=true&authSource=${database}`;

/** The application's connection strings for the given passwords. */
export function appConnection(database: string, passwords: Passwords, port: string) {
  return {
    appUrl: localUrl(database, port, "hr-app", passwords.appPassword),
    peopleAdminUrl: localUrl(database, port, "hr-people-admin", passwords.peopleAdminPassword),
    contentAdminUrl: localUrl(database, port, "hr-content-admin", passwords.contentAdminPassword),
    questionsUrl: localUrl(database, port, "hr-questions", passwords.questionsPassword),
    requestsUrl: localUrl(database, port, "hr-requests", passwords.requestsPassword),
    noticesUrl: localUrl(database, port, "hr-notices", passwords.noticesPassword),
    suggestionsUrl: localUrl(database, port, "hr-suggestions", passwords.suggestionsPassword),
    accessLogUrl: localUrl(database, port, "hr-access-log", passwords.accessLogPassword),
    database,
  };
}

/** The command-line provisioner's connection string, which never goes to the application. */
export function provisionerConnection(database: string, passwords: Passwords, port: string) {
  return localUrl(database, port, "hr-provisioner", passwords.provisionerPassword);
}

/** The indexer's connection string, which never goes to the application either. */
export function indexerConnection(database: string, passwords: Passwords, port: string) {
  return localUrl(database, port, "hr-indexer", passwords.indexerPassword);
}

/**
 * The connection strings for forms, retention and the notifier, which never go to the
 * application.
 */
export function commandConnections(database: string, passwords: Passwords, port: string) {
  return {
    formsUrl: localUrl(database, port, "hr-forms", passwords.formsPassword),
    retentionUrl: localUrl(database, port, "hr-retention", passwords.retentionPassword),
    notifierUrl: localUrl(database, port, "hr-notifier", passwords.notifierPassword),
  };
}

/**
 * Sets MONGODB_URL, MONGODB_PEOPLE_ADMIN_URL, MONGODB_CONTENT_ADMIN_URL, MONGODB_QUESTIONS_URL,
 * MONGODB_REQUESTS_URL, MONGODB_NOTICES_URL, MONGODB_SUGGESTIONS_URL and MONGODB_ACCESS_LOG_URL in
 * an env file, keeping every other line.
 */
export function writeAppUrls(file: string, connection: ReturnType<typeof appConnection>): void {
  setLines(file, {
    MONGODB_URL: connection.appUrl,
    MONGODB_PEOPLE_ADMIN_URL: connection.peopleAdminUrl,
    MONGODB_CONTENT_ADMIN_URL: connection.contentAdminUrl,
    MONGODB_QUESTIONS_URL: connection.questionsUrl,
    MONGODB_REQUESTS_URL: connection.requestsUrl,
    MONGODB_NOTICES_URL: connection.noticesUrl,
    MONGODB_SUGGESTIONS_URL: connection.suggestionsUrl,
    MONGODB_ACCESS_LOG_URL: connection.accessLogUrl,
    MONGODB_DATABASE: connection.database,
  });
}

/** Sets MONGODB_PROVISIONER_URL in .env.data, which Next.js never loads, keeping every other line. */
export function writeProvisionerUrl(file: string, url: string): void {
  setLines(file, { MONGODB_PROVISIONER_URL: url });
}

/** Sets MONGODB_INDEXER_URL in .env.data, keeping every other line. */
export function writeIndexerUrl(file: string, url: string): void {
  setLines(file, { MONGODB_INDEXER_URL: url });
}

/**
 * Sets MONGODB_FORMS_URL, MONGODB_RETENTION_URL and MONGODB_NOTIFIER_URL in .env.data, keeping
 * every other line.
 */
export function writeCommandUrls(
  file: string,
  connections: ReturnType<typeof commandConnections>,
): void {
  setLines(file, {
    MONGODB_FORMS_URL: connections.formsUrl,
    MONGODB_RETENTION_URL: connections.retentionUrl,
    MONGODB_NOTIFIER_URL: connections.notifierUrl,
  });
}

function setLines(file: string, lines: Record<string, string>): void {
  let text = existsSync(file) ? readFileSync(file, "utf8") : "";
  for (const [key, value] of Object.entries(lines)) {
    const line = `${key}=${value}`;
    const pattern = new RegExp(`^${key}=.*$`, "m");
    text = pattern.test(text)
      ? text.replace(pattern, () => line)
      : `${text}${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`;
  }
  writeFileSync(file, text, { mode: 0o600 });
}

const isEntryPoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  try {
    const argument = (name: string) => process.argv.indexOf(name);
    const generateAt = argument("--generate-into");
    const generateInto = generateAt >= 0 ? process.argv[generateAt + 1] : undefined;
    if (generateAt >= 0 && !generateInto) throw new Error("--generate-into needs a file path.");

    const env = process.env;
    const database = env.MONGODB_DATABASE || "hr_operations";
    const rootUrl = rootUrlFrom(env);
    assertSetupTarget(rootUrl, env, argument("--allow-remote") >= 0);

    // `npm run data:sweep`: lists the test databases a killed run left on the local container,
    // and with --drop removes those over a day old. It never drops without --drop, and never
    // anywhere but this machine, whatever --allow-remote says.
    if (argument("--sweep") >= 0) {
      resolveExtensionlessImports();
      const { sweepTestDatabases } = await import("./setup.ts");
      const drop = argument("--drop") >= 0;
      const swept = await sweepTestDatabases(rootUrl, { drop });
      for (const { name, createdAt, outcome } of swept) {
        console.log(`${outcome.padEnd(11)} ${name} ${createdAt?.toISOString() ?? "age unknown"}`);
      }
      const old = swept.filter((entry) => entry.outcome === "would_drop").length;
      console.log(
        drop
          ? `Dropped ${swept.filter((entry) => entry.outcome === "dropped").length}.`
          : `Dry run: ${old} would be dropped. Run with --drop to drop them.`,
      );
      process.exit(0);
    }

    // The test suites remove their per-run database when they finish; nothing else is dropped.
    if (argument("--drop-test-database") >= 0) {
      resolveExtensionlessImports();
      const { dropTestDatabase } = await import("./setup.ts");
      await dropTestDatabase(rootUrl, database);
      console.log(`Dropped ${database}.`);
      process.exit(0);
    }

    // Test suites get throwaway passwords; a developer's live in .env.data.
    const passwords = generateInto
      ? {
          appPassword: secret(),
          peopleAdminPassword: secret(),
          adminPassword: secret(),
          provisionerPassword: secret(),
          contentAdminPassword: secret(),
          indexerPassword: secret(),
          questionsPassword: secret(),
          requestsPassword: secret(),
          formsPassword: secret(),
          retentionPassword: secret(),
          notifierPassword: secret(),
          noticesPassword: secret(),
          suggestionsPassword: secret(),
          accessLogPassword: secret(),
        }
      : passwordsIn(join(process.cwd(), ".env.data"));

    resolveExtensionlessImports();
    const { setUpDatabase } = await import("./setup.ts");
    const { applied } = await setUpDatabase({ rootUrl, database, ...passwords });
    const port = env.HR_DATA_PORT || "27018";
    const connection = appConnection(database, passwords, port);

    const provisionerUrl = provisionerConnection(database, passwords, port);
    const indexerUrl = indexerConnection(database, passwords, port);
    const commands = commandConnections(database, passwords, port);
    // A test suite's settings file (owner-only, temporary) also carries the provisioner's URL, for
    // its fixtures; the suite never passes it to the application, whose client refuses it. A
    // developer's goes to .env.data alone, never to .env.local.
    if (generateInto) {
      writeFileSync(
        generateInto,
        JSON.stringify({ ...connection, provisionerUrl, indexerUrl, ...commands }),
        { mode: 0o600 },
      );
    } else {
      writeAppUrls(join(process.cwd(), ".env.local"), connection);
      writeProvisionerUrl(join(process.cwd(), ".env.data"), provisionerUrl);
      writeIndexerUrl(join(process.cwd(), ".env.data"), indexerUrl);
      writeCommandUrls(join(process.cwd(), ".env.data"), commands);
    }
    console.log(
      `Set up ${database}: roles and users up to date, ` +
        `${applied.length ? `migrations ${applied.join(", ")} applied` : "no pending migrations"}` +
        `${generateInto ? "." : "; the application's connection strings are in .env.local."}`,
    );
  } catch (error) {
    console.error(`Setup did not run: ${error instanceof Error ? error.message : "unknown error"}`);
    process.exitCode = 1;
  }
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
