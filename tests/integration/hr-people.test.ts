import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import { ensurePersonCommand } from "@/lib/auth/provisioning";

import {
  createTestUser,
  deleteTestUsers,
  expectNoCredentialLeaks,
  signedInBrowser,
  stores,
  terminatePerson,
  type Browser,
  type TestUser,
} from "./support";

/*
 * The read-only HR People pages over HTTP: who may open them, how they answer, and that paging,
 * whose links carry a name, leaves no name in the application's own log.
 */

const serverLogPath = inject("serverLogPath");
const fixtureManager = inject("fixtureManager");

/** Letters only, so the names pass the person rules and are easy to search for. */
const letters = (count: number) =>
  [...randomUUID().replaceAll("-", "")]
    .slice(0, count)
    .map((digit) => String.fromCharCode(97 + (parseInt(digit, 16) % 26)))
    .join("");
const marker = `Pagewalk${letters(8)}`;
/** The fixtures start today, so the leaver leaves today: a leaving date cannot precede the start. */
const leftOn = new Date(new Date().toISOString().slice(0, 10));
const walkers = Array.from({ length: 51 }, (_, index) => `${marker} ${letters(6)}${index}`);

let hr: TestUser;
let hrBrowser: Browser;
let employeeBrowser: Browser;
let managerBrowser: Browser;
let leaver: TestUser;
let rootId: string;

const personPages = (id: string) => [
  `/admin/people/${id}`,
  `/admin/people/${id}/team`,
  `/admin/people/${id}/history`,
];

beforeAll(async () => {
  for (const [index, family] of walkers.entries()) {
    await ensurePersonCommand(stores, {
      employeeNumber: `PW-${letters(6).toUpperCase()}${index}`,
      email: `pagewalk.${letters(8)}.${index}@example.com`,
      given: "Paging",
      family,
      title: "Paging fixture",
      department: "EXE",
      location: "DUB",
      manager: fixtureManager,
    });
  }
  hr = await createTestUser("hr", "people-pages");
  leaver = await createTestUser("employee", `${marker.toLowerCase()}-leaver`);
  // The leaver's record version depends on how the fixture was made, so the first one that the
  // terminate rules accept is the current one.
  for (let version = 1; version <= 5; version += 1) {
    try {
      await terminatePerson(leaver, version, leftOn);
      break;
    } catch (error) {
      // Only a stale version is retried; any other refusal is the test's own failure.
      if ((error as { code?: unknown }).code !== "conflict" || version === 5) throw error;
    }
  }
  hrBrowser = await signedInBrowser(hr);
  employeeBrowser = await signedInBrowser(await createTestUser("employee", "people-pages"));
  managerBrowser = await signedInBrowser(await createTestUser("manager", "people-pages"));
  const root = await stores.provisioner.findPerson({ employeeNumber: fixtureManager });
  if (!root) throw new Error("The seeded root is missing.");
  rootId = root.personId;
}, 180_000);

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

/** The HTML without the markers React puts between adjacent pieces of text. */
const visibleText = (html: string) => html.replaceAll("<!-- -->", "");

/** Every page of a paged list, following its Next links, as the browser would. */
async function walk(browser: Browser, start: string): Promise<string[]> {
  const bodies: string[] = [];
  let path: string | null = start;
  while (path) {
    const response = await browser.get(path);
    expect(response.status, path).toBe(200);
    bodies.push(visibleText(response.body));
    expect(bodies.length, "paging must end").toBeLessThan(40);
    const next = response.body.match(/<a href="([^"]+)" rel="noreferrer">Next page<\/a>/);
    path = next ? next[1].replaceAll("&amp;", "&") : null;
  }
  return bodies;
}

/**
 * How many rows show this fixture: its rendered name element. The page also embeds its data for
 * the client, so counting the bare name would count each row twice.
 */
const count = (bodies: string[], name: string) =>
  bodies.reduce((total, body) => total + body.split(`<bdi>Paging ${name}</bdi>`).length - 1, 0);

describe("employees and managers", () => {
  it.each([
    ["an employee", () => employeeBrowser],
    ["a manager", () => managerBrowser],
  ])(
    "are sent to access-denied from every page, a malformed id included, as %s",
    async (_who, of) => {
      for (const path of ["/admin/people", ...personPages(rootId), ...personPages("not-an-id")]) {
        const response = await of().get(path);
        expect(response.status, path).toBe(307);
        expect(response.location, path).toBe("/access-denied");
        expect(response.body, path).not.toContain(marker);
      }
    },
  );
});

describe("HR", () => {
  it("gets every page fresh and private, sending no Referer", async () => {
    for (const path of ["/admin/people", "/admin/people?include=all", ...personPages(rootId)]) {
      const response = await hrBrowser.get(path);
      expect(response.status, path).toBe(200);
      const cacheControl = response.headers.get("cache-control") ?? "";
      expect(cacheControl, path).toContain("private");
      expect(cacheControl, path).toContain("no-store");
      expect(response.body, path).toContain('<meta name="referrer" content="no-referrer"/>');
    }
  });

  it("gets not found for a malformed or unknown person id", async () => {
    for (const path of [...personPages("not-an-id"), ...personPages("64b7f0c2a1b2c3d4e5f60799")]) {
      expect((await hrBrowser.get(path)).status, path).toBe(404);
    }
  });

  it("pages through everyone once, with a leaver only under everyone", async () => {
    const current = await walk(hrBrowser, "/admin/people");
    for (const name of walkers) expect(count(current, name), name).toBe(1);
    expect(current.join("")).not.toContain(`${marker.toLowerCase()}-leaver`);

    const everyone = await walk(hrBrowser, "/admin/people?include=all");
    for (const name of walkers) expect(count(everyone, name), name).toBe(1);
    expect(everyone.join("")).toContain(`${marker.toLowerCase()}-leaver`);
    expect(everyone.join("")).toContain(`Left on ${leftOn.toISOString().slice(0, 10)}`);
  });

  it("opens a person, their team and their history", async () => {
    const team = await walk(hrBrowser, `/admin/people/${rootId}/team`);
    const link = team.join("").match(/href="\/admin\/people\/([0-9a-f]{24})"[^>]*><bdi>Paging /);
    expect(link).not.toBeNull();
    const walkerId = link![1];
    for (const name of walkers) expect(count(team, name), name).toBe(1);

    const person = await hrBrowser.get(`/admin/people/${walkerId}`);
    expect(person.body).toContain("Paging fixture");
    expect(person.body).toContain(`href="/admin/people/${rootId}"`);

    const history = visibleText((await hrBrowser.get(`/admin/people/${walkerId}/history`)).body);
    expect(history).toContain("Person added");
    expect(history).toContain("by Command line");
  });

  it("leaves no fixture name in the application's log after paging", () => {
    const log = readFileSync(serverLogPath, "utf8");
    expect(log).not.toContain(marker);
    for (const name of walkers) expect(log).not.toContain(name);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
