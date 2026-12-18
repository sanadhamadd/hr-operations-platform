/*
 * The one database the explain run may use: a fresh one it has just created on the developer's
 * own container. Everything is checked before a single record is written, and any doubt refuses.
 */

/** The name createTestDatabase gives this run's database: test_analytics_explain_<8 hex>. */
export const explainDatabasePattern = /^test_analytics_explain_[0-9a-f]{8}$/;

const localHosts = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export type GuardInput = {
  /** The host of the container's root URL, never the URL itself. */
  host: string;
  /** The database the run is about to seed. */
  name: string;
  /** The databases on the container before the run created its own. */
  before: readonly string[];
  /** Question records already in it. */
  questions: number;
};

/** Why the run must not create a database on this host, or null when it may: checked first. */
export function hostRefusal(host: string): string | null {
  return localHosts.has(host.toLowerCase())
    ? null
    : "the container is not on this machine (127.0.0.1, localhost or ::1)";
}

/**
 * Why the run must not connect with `url`, or null when it may: its one host must be this
 * machine's and reached directly. A replica set, or a connection that may discover other members,
 * could reach a server elsewhere even from a local seed address.
 */
export function urlRefusal(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "the root URL cannot be read";
  }
  if (parsed.protocol !== "mongodb:") return "the root URL is not a plain mongodb:// URL";
  const remote = hostRefusal(parsed.hostname);
  if (remote) return remote;
  const options = new Map(
    [...parsed.searchParams].map(([key, value]) => [key.toLowerCase(), value]),
  );
  if (options.has("replicaset")) return "the root URL names a replica set";
  if (options.get("directconnection") !== "true") {
    return "the root URL does not set directConnection=true";
  }
  return null;
}

/** Why the run must not seed this database, or null when it may. */
export function refusal({ host, name, before, questions }: GuardInput): string | null {
  const remote = hostRefusal(host);
  if (remote) return remote;
  if (!explainDatabasePattern.test(name)) {
    return "the database is not one this run creates (test_analytics_explain_<8 hex>)";
  }
  if (before.includes(name)) return "the database existed before this run created it";
  if (questions !== 0) return "the database already holds questions";
  return null;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
