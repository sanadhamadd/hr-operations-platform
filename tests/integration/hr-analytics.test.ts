import { afterAll, describe, expect, it } from "vitest";

import {
  createTestUser,
  deleteTestUsers,
  expectNoCredentialLeaks,
  seedHrAccount,
  signedInBrowser,
} from "./support";

/*
 * The HR analytics page over HTTP: HR sees its tables, each figure section with its own heading;
 * a member and a manager are sent to the access-denied page before anything is read.
 */

const sections = [
  "Questions per week",
  "Answered outright",
  "Most asked without an answer",
  "Whether answers helped",
  "Answers from an older version",
];

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

describe("the analytics page", { timeout: 120_000 }, () => {
  it("shows HR the figure sections and the weekly table", async () => {
    const browser = await signedInBrowser(await seedHrAccount("analytics", false));
    const page = await browser.get("/admin/analytics");
    expect(page.status).toBe(200);
    for (const title of sections) expect(page.body, title).toMatch(new RegExp(`>${title}</h2>`));
    expect(page.body).toContain(">Week</th>");
    expect(page.body.match(/Week of <time/g)).toHaveLength(12);
    expect(page.body).toContain("whatever became of it: an FAQ chosen, sent to HR, or still open");
    expect(page.body).not.toContain("Not available right now.");
  });

  it.each([
    ["a member", "employee"],
    ["a manager", "manager"],
  ] as const)("sends %s to the access-denied page", async (_case, role) => {
    const browser = await signedInBrowser(await createTestUser(role, "analytics"));
    const page = await browser.get("/admin/analytics");
    expect(page.status).toBe(307);
    expect(page.location).toBe("/access-denied");
    expect(page.body).not.toContain("Questions per week");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
