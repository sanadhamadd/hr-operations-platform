import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createClient } from "@supabase/supabase-js";
import type { TestProject } from "vitest/node";

import { grantPeopleManage, openStores, provisionAccount } from "@/lib/auth/provisioning";

import { makeAgedSessions, type AgedSession, type AgedSessionKind } from "./aged-sessions";
import { enrolTotp } from "./factor-trust";

declare module "vitest" {
  export interface ProvidedContext {
    appUrl: string;
    supabaseUrl: string;
    publishableKey: string;
    secretKey: string;
    mailpitUrl: string;
    serverLogPath: string;
    mongoDatabase: string;
    provisionerUrl: string;
    /** The application's own MongoDB URL (hr-app), for the contract suite's reader; tests only. */
    appMongoUrl: string;
    /** The people admin's URL, for terminatePerson in the tests only; never the app's env. */
    peopleAdminUrl: string;
    fixtureManager: string;
    fixtureHrEmail: string;
    fixtureHrPassword: string;
    /** The root HR's trusted TOTP factor. */
    fixtureHrFactorId: string;
    /** Its secret, provided only so expectNoCredentialLeaks can look for it. */
    fixtureHrTotpSecret: string;
    /** The sessions the stale-proof checks use, made at the start of the suite (aged-sessions.ts). */
    agedSessions: Record<AgedSessionKind, AgedSession>;
    /** The indexer's URL, for the ask box's tests to index with the model; never the app's env. */
    indexerUrl: string;
    /** The form publisher's URL, for a test to retire and reactivate a sample; never the app's env. */
    formsUrl: string;
    /** The local model's folder when it was fetched by hand, else "": the ask box needs it. */
    askModelDirectory: string;
  }
}

type SupabaseStatus = {
  API_URL: string;
  PUBLISHABLE_KEY: string;
  SECRET_KEY: string;
  MAILPIT_URL: string;
};

function readSupabaseStatus(): SupabaseStatus {
  const output = execFileSync("npx", ["supabase", "status", "-o", "json"], {
    encoding: "utf8",
    env: { ...process.env, DO_NOT_TRACK: "1" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const status = JSON.parse(output) as Partial<SupabaseStatus>;
  if (!status.API_URL || !status.PUBLISHABLE_KEY || !status.SECRET_KEY || !status.MAILPIT_URL) {
    throw new Error("Start the local Supabase services first: npm run supabase:start");
  }
  return status as SupabaseStatus;
}

async function waitForServer(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { redirect: "manual" });
      if (response.status < 500) return;
    } catch {
      // Not accepting connections yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`The application did not start at ${url}.`);
}

/** The MongoDB database the integration suite prepares with `npm run data:setup`. */
// A fresh database for every run, so the seeded root never carries an account from an earlier run
// whose Supabase project has since been reset.
const mongoDatabase = `hr_integration_${randomBytes(4).toString("hex")}`;

/** The seeded organisation's root (seed/organisation.ts), who manages every fixture person. */
const fixtureManager = "LW-0001";

/**
 * Runs `npm run data:setup` for the integration database as a developer would, with passwords it
 * generates itself, seeds it and publishes the sample forms, and returns the application's
 * connection settings it wrote. It needs the MongoDB container (`npm run data:start`); the root
 * password comes from .env.data.
 */
function setUpMongo(): Record<string, string> {
  const file = join(mkdtempSync(join(tmpdir(), "hr-integration-mongo-")), "settings.json");
  try {
    execFileSync("npm", ["run", "--silent", "data:setup", "--", "--generate-into", file], {
      env: { ...process.env, MONGODB_DATABASE: mongoDatabase },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const settings = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
    execFileSync("npm", ["run", "--silent", "data:seed"], {
      env: { ...process.env, MONGODB_DATABASE: mongoDatabase },
      stdio: ["ignore", "pipe", "pipe"],
    });
    // The three sample forms, published by their own command and user, as a developer would.
    execFileSync("npm", ["run", "--silent", "data:forms"], {
      env: {
        ...process.env,
        MONGODB_DATABASE: mongoDatabase,
        MONGODB_FORMS_URL: settings.formsUrl,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return {
      MONGODB_URL: settings.appUrl,
      MONGODB_PEOPLE_ADMIN_URL: settings.peopleAdminUrl,
      // The content service's connection, for the HR policy pages' changes.
      MONGODB_CONTENT_ADMIN_URL: settings.contentAdminUrl,
      MONGODB_QUESTIONS_URL: settings.questionsUrl,
      // The request service's connection, for drafts and requests.
      MONGODB_REQUESTS_URL: settings.requestsUrl,
      // The notification, suggestion and access-log services' connections, each read by its one
      // service.
      MONGODB_NOTICES_URL: settings.noticesUrl,
      MONGODB_SUGGESTIONS_URL: settings.suggestionsUrl,
      MONGODB_ACCESS_LOG_URL: settings.accessLogUrl,
      MONGODB_DATABASE: settings.database,
      provisionerUrl: settings.provisionerUrl,
      indexerUrl: settings.indexerUrl,
      formsUrl: settings.formsUrl,
    };
  } catch {
    throw new Error(
      "MongoDB setup failed: start the container with `npm run data:start`, then run the suite again.",
    );
  } finally {
    rmSync(file, { force: true });
  }
}

/**
 * The documented first-HR path on a freshly seeded database: an account for the
 * seeded root, given hr and people.manage through the command line's own functions. The root is
 * then a valid manager for every fixture person. It enrols a real TOTP factor and the provisioner
 * trusts it, as for every HR account the tests make.
 */
async function attachFirstHr(
  status: SupabaseStatus,
  provisionerUrl: string,
  register: (name: string, remove: () => Promise<void>) => void,
) {
  const stores = openStores({
    SUPABASE_URL: status.API_URL,
    SUPABASE_SECRET_KEY: status.SECRET_KEY,
    MONGODB_DATABASE: mongoDatabase,
    MONGODB_PROVISIONER_URL: provisionerUrl,
  });
  try {
    const email = `it.fixture-hr.${randomBytes(4).toString("hex")}@example.com`;
    const { userId, password = "" } = await provisionAccount(stores, {
      email,
      role: "hr",
      person: fixtureManager,
      invite: false,
    });
    // Registered the moment the account exists, so a failure below still removes it.
    register(
      "fixture HR account",
      async () => void (await stores.admin.auth.admin.deleteUser(userId)),
    );
    await grantPeopleManage(stores, email);

    const client = createClient(status.API_URL, status.PUBLISHABLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const signedIn = await client.auth.signInWithPassword({ email, password });
    if (signedIn.error) throw new Error(`The root HR could not sign in: ${signedIn.error.message}`);
    const { factor } = await enrolTotp(client);
    await stores.provisioner.trustFactors(userId, [factor.factorId]);

    return {
      email,
      password,
      factorId: factor.factorId,
      totpSecret: factor.secret,
    };
  } finally {
    await stores.close();
  }
}

/** Clean-up steps, added as each thing they undo is made, and run in the reverse order. */
export type Undo = {
  add: (name: string, run: () => unknown) => void;
  /**
   * Runs every step, even after one fails, so one failed removal never leaves the rest behind;
   * the failures are thrown together, in an error that names the steps that failed.
   */
  run: () => Promise<void>;
};

export function createUndo(): Undo {
  const steps: { name: string; run: () => unknown }[] = [];
  return {
    add: (name, run) => void steps.unshift({ name, run }),
    run: async () => {
      const failed: string[] = [];
      const failures: unknown[] = [];
      for (const step of steps.splice(0)) {
        try {
          await step.run();
        } catch (error) {
          failed.push(step.name);
          failures.push(error);
        }
      }
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          `The integration teardown failed: ${failed.join(", ")}.`,
        );
      }
    },
  };
}

/**
 * `setUp`'s result; when it throws, every step added so far is undone first, so a failed setup
 * leaves no account or database behind. A failed clean-up is thrown together with the setup's
 * own error.
 */
export async function undoingOnFailure<T>(undo: Undo, setUp: () => Promise<T>): Promise<T> {
  try {
    return await setUp();
  } catch (error) {
    try {
      await undo.run();
    } catch (undoError) {
      const named = undoError instanceof Error ? ` ${undoError.message}` : "";
      throw new AggregateError(
        [error, undoError],
        `The integration setup failed, and so did its clean-up.${named}`,
      );
    }
    throw error;
  }
}

/**
 * Stops the application: asks it to stop and waits up to 10 seconds, then forces it to stop and
 * waits up to 5 more, so a server that ignores the polite request never outlives the run.
 */
async function stopServer(server: ChildProcess): Promise<void> {
  const exited = () => server.exitCode !== null || server.signalCode !== null;
  if (exited()) return;
  const exit = new Promise<void>((resolve) => server.once("exit", () => resolve()));
  const within = async (ms: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([exit, new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
    clearTimeout(timer);
  };
  server.kill("SIGTERM");
  await within(10_000);
  if (exited()) return;
  server.kill("SIGKILL");
  await within(5_000);
}

export default async function setup(project: TestProject) {
  if (!existsSync(join(process.cwd(), ".next", "BUILD_ID"))) {
    throw new Error("Create a production build first: npm run build");
  }

  const status = readSupabaseStatus();
  const undo = createUndo();
  return undoingOnFailure(undo, async () => {
    // The per-run database, its users and its data go with the run. Added first, since a setup that
    // fails halfway may already have made it; dropping one that was never made does no harm.
    undo.add("per-run database", () =>
      execFileSync("npm", ["run", "--silent", "data:setup", "--", "--drop-test-database"], {
        env: { ...process.env, MONGODB_DATABASE: mongoDatabase },
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    const { provisionerUrl, indexerUrl, formsUrl, ...mongo } = setUpMongo();
    // The ask box runs with the local model only where it was fetched by hand; CI never has it,
    // and the ask box is then unavailable, which its tests check instead.
    const modelRoot = process.env.EMBEDDING_MODEL_DIR || join(process.cwd(), ".models");
    const askModelDirectory = existsSync(join(modelRoot, "Xenova", "bge-small-en-v1.5"))
      ? modelRoot
      : "";
    const fixtureHr = await attachFirstHr(status, provisionerUrl, undo.add);
    // First, so they are as old as possible by the time a stale-proof check runs.
    const agedStores = openStores({
      SUPABASE_URL: status.API_URL,
      SUPABASE_SECRET_KEY: status.SECRET_KEY,
      MONGODB_DATABASE: mongoDatabase,
      MONGODB_PROVISIONER_URL: provisionerUrl,
    });
    undo.add("aged-session stores", () => agedStores.close());
    const aged = await makeAgedSessions(
      agedStores,
      {
        supabaseUrl: status.API_URL,
        publishableKey: status.PUBLISHABLE_KEY,
        fixtureManager,
      },
      undo.add,
    );
    const port = process.env.INTEGRATION_APP_PORT ?? "3100";
    const appUrl = `http://127.0.0.1:${port}`;

    try {
      await fetch(appUrl);
      throw new Error(`Port ${port} is already in use. Set INTEGRATION_APP_PORT to a free port.`);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Port")) throw error;
    }

    const serverLogPath = join(mkdtempSync(join(tmpdir(), "hr-auth-integration-")), "server.log");
    const log = openSync(serverLogPath, "a");

    // The secret key is deliberately present in the server environment, as it may be in a developer's
    // .env.local, so the tests can show that the application never exposes it.
    const server = spawn(
      process.execPath,
      ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", port],
      {
        env: {
          ...process.env,
          NODE_ENV: "production",
          NEXT_TELEMETRY_DISABLED: "1",
          SUPABASE_URL: status.API_URL,
          SUPABASE_PUBLISHABLE_KEY: status.PUBLISHABLE_KEY,
          SUPABASE_SECRET_KEY: status.SECRET_KEY,
          ...mongo,
          EMBEDDING_MODEL_DIR: askModelDirectory,
          // Low, so the ask box's limit is reached in a few asks.
          ASK_LIMIT_PER_DAY: "5",
        },
        stdio: ["ignore", log, log],
      },
    );
    undo.add("application server", () => stopServer(server));

    await waitForServer(`${appUrl}/login`, 60_000);

    project.provide("appUrl", appUrl);
    project.provide("supabaseUrl", status.API_URL);
    project.provide("publishableKey", status.PUBLISHABLE_KEY);
    project.provide("secretKey", status.SECRET_KEY);
    project.provide("mailpitUrl", status.MAILPIT_URL);
    project.provide("serverLogPath", serverLogPath);
    project.provide("mongoDatabase", mongoDatabase);
    project.provide("provisionerUrl", provisionerUrl);
    project.provide("appMongoUrl", mongo.MONGODB_URL);
    project.provide("peopleAdminUrl", mongo.MONGODB_PEOPLE_ADMIN_URL);
    project.provide("fixtureManager", fixtureManager);
    project.provide("fixtureHrEmail", fixtureHr.email);
    project.provide("fixtureHrPassword", fixtureHr.password);
    project.provide("fixtureHrFactorId", fixtureHr.factorId);
    project.provide("fixtureHrTotpSecret", fixtureHr.totpSecret);
    project.provide("agedSessions", aged.sessions);
    project.provide("indexerUrl", indexerUrl!);
    project.provide("formsUrl", formsUrl!);
    project.provide("askModelDirectory", askModelDirectory);

    return () => undo.run();
  });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
