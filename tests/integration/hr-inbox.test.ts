import { afterAll, describe, expect, it } from "vitest";

import {
  createTestUser,
  deleteTestUsers,
  expectNoCredentialLeaks,
  seedHrAccount,
  signedInBrowser,
} from "./support";

/*
 * The HR inbox over HTTP: HR sees its four queues, with no forms and nothing about who asked; a
 * member and a manager are sent to the access-denied page before anything is read.
 */

const queues = [
  "Requests to decide",
  "Open questions",
  "FAQs to review",
  "Answers marked unhelpful",
];

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

/** The page's main content, without the scripts that carry the page's data for the client. */
function main(html: string): string {
  return html
    .slice(html.indexOf("<main"), html.indexOf("</main>"))
    .replace(/<script[\s\S]*?<\/script>/g, " ");
}

describe("the HR inbox", { timeout: 120_000 }, () => {
  it("shows HR the four queues, with no forms and no asker", async () => {
    const browser = await signedInBrowser(await seedHrAccount("inbox", false));
    const page = await browser.get("/admin/inbox");
    expect(page.status).toBe(200);
    const content = main(page.body);
    for (const title of queues) expect(content, title).toMatch(new RegExp(`>${title}</h2>`));
    expect(content).not.toMatch(/<form|<button|data-action=/);
    expect(content).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
    expect(content).not.toContain("Not available right now.");
  });

  it.each([
    ["a member", "employee"],
    ["a manager", "manager"],
  ] as const)("sends %s to the access-denied page", async (_case, role) => {
    const browser = await signedInBrowser(await createTestUser(role, "inbox"));
    const page = await browser.get("/admin/inbox");
    expect(page.status).toBe(307);
    expect(page.location).toBe("/access-denied");
    expect(page.body).not.toContain("Open questions");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
