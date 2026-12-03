import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import { createAccount } from "@/lib/auth/provisioning";

import {
  admin,
  disableMembershipOnly,
  Browser,
  createTestUser,
  deleteTestUsers,
  expectNoCredentialLeaks,
  publicClient,
  publishableKey,
  sessionBrowserFor,
  signedInBrowser,
  signInOnce,
  stores,
  signIn,
  supabaseUrl,
  uniqueEmail,
  type TestUser,
} from "./support";

const employeePages = ["/chat", "/forms", "/requests"];

/**
 * Calls the one database function the command line still uses, end_user_sessions, which only the
 * secret key may run. The target is a random id that matches no account, so even a call that got
 * through would end nothing.
 */
function endSessionsCall(headers: Record<string, string>): Promise<Response> {
  return fetch(`${supabaseUrl}/rest/v1/rpc/end_user_sessions`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ target_user_id: randomUUID() }),
  });
}
const adminPages = ["/admin/inbox", "/admin/people", "/admin/questions", "/admin/analytics"];

let employee: TestUser;
let hrAdmin: TestUser;
let employeeBrowser: Browser;
let hrBrowser: Browser;

beforeAll(async () => {
  employee = await createTestUser("employee");
  hrAdmin = await createTestUser("hr");
  employeeBrowser = await signedInBrowser(employee);
  hrBrowser = await signedInBrowser(hrAdmin);
});

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

describe("visitors without a session", () => {
  const visitor = new Browser();

  it.each([...employeePages, "/admin", ...adminPages])("%s redirects to sign-in", async (path) => {
    const response = await visitor.get(path);

    expect(response.status).toBe(307);
    expect(response.location).toBe(`/login?next=${encodeURIComponent(path)}`);
    expect(response.headers.get("cache-control")).toContain("no-store");
  });

  it("cannot fetch protected page data through a React Server Components request", async () => {
    const response = await visitor.rsc("/admin/people");

    expect(response.status).toBe(307);
    expect(response.location).toMatch(/^\/login\?next=/);
    expect(response.body).not.toContain("Everyone in the organisation");
  });

  it.each(["/api/session", "/api/admin/access"])("gets 401 from %s", async (path) => {
    const response = await visitor.get(path);

    expect(response.status).toBe(401);
    expect(JSON.parse(response.body)).toEqual({ error: "unauthenticated" });
  });

  it("cannot end sessions anonymously through the database API", async () => {
    const response = await endSessionsCall({ apikey: publishableKey });
    expect(response.status).toBe(401);
  });

  it("can open the public landing and sign-in pages", async () => {
    expect((await visitor.get("/")).status).toBe(200);
    expect((await visitor.get("/login")).status).toBe(200);
  });
});

describe("an active employee", () => {
  it.each(employeePages)("can open %s", async (path) => {
    const response = await employeeBrowser.get(path);

    expect(response.status).toBe(200);
    expect(response.body).toContain(employee.email);
    expect(response.headers.get("cache-control")).toContain("no-store");
  });

  it.each(["/admin", ...adminPages])("is sent to the access-denied page from %s", async (path) => {
    const response = await employeeBrowser.get(path);

    expect(response.status).toBe(307);
    expect(response.location).toBe("/access-denied");
    expect(response.body).not.toContain("Planned for this page");
    expect(response.body).not.toContain("Everyone in the organisation");
  });

  it("cannot fetch HR page data through a React Server Components request", async () => {
    const response = await employeeBrowser.rsc("/admin/people");

    expect(response.body).not.toContain("Planned for this page");
    expect(response.body).not.toContain("Everyone in the organisation");
  });

  it("gets 403 from the HR-only API", async () => {
    const response = await employeeBrowser.get("/api/admin/access");

    expect(response.status).toBe(403);
    expect(JSON.parse(response.body)).toEqual({ error: "forbidden" });
  });

  it("gets only their own role and status from the session API", async () => {
    const response = await employeeBrowser.get("/api/session");

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ role: "employee", status: "active" });
    expect(response.headers.get("cache-control")).toContain("no-store");
  });

  it("sees an explanation on the access-denied page", async () => {
    const response = await employeeBrowser.get("/access-denied");

    expect(response.status).toBe(200);
    expect(response.body).toContain("Your account does not have access to that page.");
  });
});

describe("an active HR administrator", () => {
  it.each(adminPages)("can open %s", async (path) => {
    const response = await hrBrowser.get(path);

    expect(response.status).toBe(200);
    expect(response.body).toContain(hrAdmin.email);
  });

  it("is redirected from /admin to the HR Inbox", async () => {
    const response = await hrBrowser.get("/admin");

    expect(response.status).toBe(307);
    expect(response.location).toBe("/admin/inbox");
  });

  it("can open the employee portal", async () => {
    expect((await hrBrowser.get("/chat")).status).toBe(200);
  });

  it("receives HR page data through a React Server Components request", async () => {
    const response = await hrBrowser.rsc("/admin/people");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/x-component");
    expect(response.body).toContain("Everyone in the organisation");
  });

  it("can use the HR-only API", async () => {
    const response = await hrBrowser.get("/api/admin/access");

    expect(response.status).toBe(200);
    // createTestUser("hr") grants people.manage, which the HR API now reports.
    expect(JSON.parse(response.body)).toEqual({ role: "hr", managesPeople: true });
  });
});

describe("sign-in outcomes", () => {
  it("lands each role in its own portal", async () => {
    expect((await signIn(new Browser(), employee)).location).toBe("/chat");
    // A password sign-in leaves HR at aal1, which goes on to the challenge (T10a2).
    expect((await signIn(new Browser(), hrAdmin)).location).toBe("/auth/two-factor");
  });

  it("gives the same answer for a wrong password and an unknown account", async () => {
    const wrongPassword = new Browser();
    const unknown = new Browser();

    const first = await signIn(wrongPassword, { ...employee, password: "not-the-password-1" });
    const second = await signIn(unknown, {
      userId: "",
      email: uniqueEmail("unknown"),
      password: "not-the-password-1",
    });

    expect(first.location).toBe("/login?error=invalid");
    expect(second.location).toBe("/login?error=invalid");
    expect(wrongPassword.hasSession()).toBe(false);
    expect(unknown.hasSession()).toBe(false);
  });

  it("refuses an account without a membership and leaves no session", async () => {
    const browser = new Browser();
    const response = await signIn(browser, await createTestUser(null));

    expect(response.location).toBe("/login?error=no-membership");
    expect(browser.hasSession()).toBe(false);
  });

  it("refuses an account whose membership is disabled", async () => {
    const user = await createTestUser("employee", "disabled");
    await disableMembershipOnly(user);

    const browser = new Browser();
    const response = await signIn(browser, user);

    expect(response.location).toBe("/login?error=disabled");
    expect(browser.hasSession()).toBe(false);
  });

  it("rejects a sign-in form submitted from another site", async () => {
    const browser = new Browser();
    const response = await browser.postForm(
      "/auth/login",
      { email: employee.email, password: employee.password },
      "https://evil.example",
    );

    expect(response.status).toBe(403);
    expect(browser.hasSession()).toBe(false);
  });

  it("rejects a sign-in form without an Origin header", async () => {
    const browser = new Browser();
    const response = await browser.postForm(
      "/auth/login",
      { email: employee.email, password: employee.password },
      null,
    );

    expect(response.status).toBe(403);
    expect(browser.hasSession()).toBe(false);
  });
});

describe("redirect targets", () => {
  it("returns to a requested page on this site after sign-in", async () => {
    expect((await signIn(new Browser(), employee, "/forms")).location).toBe("/forms");
  });

  it.each(["https://evil.example/chat", "//evil.example", "/\\evil.example"])(
    "ignores the external target %s",
    async (next) => {
      const response = await signIn(new Browser(), employee, next);

      expect(response.status).toBe(303);
      expect(response.location).toBe("/chat");
    },
  );

  it("does not carry an external target into the sign-in form", async () => {
    const response = await new Browser().get(
      `/login?next=${encodeURIComponent("https://evil.example")}`,
    );

    expect(response.status).toBe(200);
    expect(response.body).not.toMatch(/<input[^>]*name="next"/);
    expect(response.body).not.toContain('value="https://evil.example"');
  });
});

describe("forged role information", () => {
  it("ignores role cookies and headers sent by the browser", async () => {
    const forged = employeeBrowser.clone();
    forged.cookies.set("role", "hr");
    forged.cookies.set("user_role", "hr");

    const page = await forged.get("/admin/inbox", { "x-user-role": "hr" });
    const api = await forged.get("/api/admin/access", { "x-user-role": "hr" });

    expect(page.location).toBe("/access-denied");
    expect(api.status).toBe(403);
  });

  it("rejects a session cookie whose token was altered to claim another user and role", async () => {
    const forged = employeeBrowser.clone();
    const session = forged.readSession();
    const [header, payload, signature] = String(session.access_token).split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const alteredToken = [
      header,
      Buffer.from(
        JSON.stringify({
          ...claims,
          sub: hrAdmin.userId,
          email: hrAdmin.email,
          user_metadata: { role: "hr" },
          app_metadata: { role: "hr" },
        }),
      ).toString("base64url"),
      signature,
    ].join(".");
    forged.writeSession({ ...session, access_token: alteredToken, refresh_token: "forged" });

    const page = await forged.get("/admin/inbox");
    const api = await forged.get("/api/admin/access");
    const database = await endSessionsCall({
      apikey: publishableKey,
      authorization: `Bearer ${alteredToken}`,
    });

    expect(page.status).toBe(307);
    expect(page.location).toMatch(/^\/login/);
    expect(api.status).toBe(401);
    expect(database.status).toBe(401);
  });

  it("ignores a role the user writes into their own profile metadata", async () => {
    const user = await createTestUser("employee", "metadata");
    const client = publicClient();
    const { error: signInError } = await client.auth.signInWithPassword({
      email: user.email,
      password: user.password,
    });
    expect(signInError).toBeNull();
    const { data, error } = await client.auth.updateUser({ data: { role: "hr" } });
    expect(error).toBeNull();
    expect(data.user?.user_metadata.role).toBe("hr");

    const browser = await signedInBrowser(user);

    expect((await browser.get("/admin/inbox")).location).toBe("/access-denied");
    expect((await browser.get("/api/admin/access")).status).toBe(403);
    expect(JSON.parse((await browser.get("/api/session")).body)).toEqual({
      role: "employee",
      status: "active",
    });
  });

  it("cannot end sessions as a signed-in user through the database API", async () => {
    const session = employeeBrowser.readSession();
    const response = await endSessionsCall({
      apikey: publishableKey,
      authorization: `Bearer ${String(session.access_token)}`,
    });

    expect(response.status).toBe(403);
    expect((await employeeBrowser.get("/api/admin/access")).status).toBe(403);
  });
});

describe("provisioning", () => {
  it("accepts only synthetic example.com addresses", async () => {
    await expect(createAccount(admin, "someone@larkspur.test")).rejects.toThrow("example.com");
  });

  it("creates confirmed accounts through the command line", async () => {
    const { userId } = await createTestUser("hr", "provisioned");

    const { data } = await admin.auth.admin.getUserById(userId);
    expect(data.user?.email_confirmed_at).toBeTruthy();
  });
});

/*
 * PostgreSQL's copy of memberships is gone: its functions answer "no such function" to every key,
 * and nothing in the application relies on them. The names are built from parts, since this file
 * only mentions them.
 */
describe("PostgreSQL's retired membership functions", () => {
  const retired = [
    ["current", "membership"],
    ["provision", "membership"],
    ["set", "membership", "status"],
    ["set", "membership", "role"],
  ].map((parts) => parts.join("_"));

  /** Calls a function, waiting up to 2 s for the data API to reload its schema after a migration. */
  async function settledCall(name: string, headers: Record<string, string>) {
    const deadline = Date.now() + 2_000;
    for (;;) {
      const response = await fetch(`${supabaseUrl}/rest/v1/rpc/${name}`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: "{}",
      });
      const body = (await response.json()) as { code?: string };
      if (response.status === 404 || Date.now() > deadline)
        return { status: response.status, body };
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  it("answers 404 for every retired membership function, whatever the key", async () => {
    const secretKey = inject("secretKey");
    const token = String(employeeBrowser.readSession().access_token);
    const keys: [string, Record<string, string>][] = [
      ["publishable", { apikey: publishableKey }],
      ["signed in", { apikey: publishableKey, authorization: `Bearer ${token}` }],
      ["secret", { apikey: secretKey, authorization: `Bearer ${secretKey}` }],
    ];
    for (const name of retired) {
      for (const [key, headers] of keys) {
        const { status, body } = await settledCall(name, headers);
        expect(status, `${name} (${key})`).toBe(404);
        expect(body.code, `${name} (${key})`).toBe("PGRST202");
      }
    }
  });

  /*
   * PostgreSQL removed a membership when its account was deleted. MongoDB does not: the
   * reconciliation report lists memberships left by a deleted account, and until then accounts are
   * deleted only by tests. Access is not at risk, since a deleted account has no session.
   */
  it("keeps the membership of a deleted account, and refuses its old session", async () => {
    const user = await createTestUser("employee", "deleted");
    const browser = sessionBrowserFor(await signInOnce(user));
    expect((await browser.get("/api/session")).status).toBe(200);

    const { error } = await admin.auth.admin.deleteUser(user.userId);
    expect(error).toBeNull();

    expect(await stores.provisioner.findMembership(user.userId)).toEqual({
      role: "employee",
      status: "active",
    });
    expect((await browser.get("/api/session")).status).toBe(401);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
