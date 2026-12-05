import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { aalOf, challengeToAal2, enrolTotp, nextCode, type EnrolledFactor } from "./factor-trust";
import {
  Browser,
  createTestUser,
  deleteTestUsers,
  enrolledFactorOf,
  expectNoCredentialLeaks,
  factorIdsOf,
  publicClient,
  sessionBrowserFor,
  signIn,
  signInOnce,
  supabaseUrl,
  trackUser,
  trustFactors,
  type HttpResult,
  type TestUser,
} from "./support";

/*
 * Sessions an HR member could build without the application: a factor added directly through
 * Auth, and session cookies edited by hand. Each is checked on every surface by its HTTP outcome,
 * beside a positive control in the same test, and no response may hand back a session cookie
 * that claims aal2.
 */

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

const pages = ["/admin/inbox", "/admin/people"];
const apis = ["/api/admin/access", "/api/session"];
const sessionCookie = `sb-${new URL(supabaseUrl).hostname.split(".")[0]}-auth-token`;

/** The aal of every session cookie a response set, joining chunks as the browser would. */
function aalsSet(result: HttpResult): unknown[] {
  const chunks = result.setCookies
    .map((header) => header.split(";")[0])
    .map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)])
    .filter(([name, value]) => name.startsWith(sessionCookie) && value !== "")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, value]) => value)
    .join("");
  if (!chunks.startsWith("base64-")) return [];
  const session = JSON.parse(
    Buffer.from(chunks.slice("base64-".length), "base64url").toString("utf8"),
  );
  return [aalOf(session)];
}

/** Requests every surface from `browser`, checking that none set an aal2 session cookie. */
async function visit(browser: Browser) {
  const results = new Map<string, HttpResult>();
  for (const path of [...pages, ...apis]) results.set(path, await browser.get(path));
  for (const [path, result] of results) expect(aalsSet(result), path).not.toContain("aal2");
  return results;
}

/** The challenge a page sends a member to, naming that page to return to after the code. */
const challengeFor = (path: string) =>
  `/auth/two-factor?${new URLSearchParams({ returnTo: path })}`;

/** Every page sends `browser` to `to`, and both APIs answer `status` with `error`. */
async function expectRefused(
  browser: Browser,
  to: RegExp | string | ((path: string) => string),
  status: number,
  error: string,
) {
  const results = await visit(browser);
  for (const path of pages) {
    const result = results.get(path)!;
    expect(result.status, path).toBe(307);
    if (typeof to === "function") expect(result.location, path).toBe(to(path));
    else if (typeof to === "string") expect(result.location, path).toBe(to);
    else expect(result.location, path).toMatch(to);
  }
  for (const path of apis) {
    const result = results.get(path)!;
    expect(result.status, path).toBe(status);
    expect(JSON.parse(result.body), path).toEqual({ error });
  }
}

async function expectAllowed(browser: Browser) {
  const results = await visit(browser);
  for (const [path, result] of results) expect(result.status, path).toBe(200);
}

describe("a factor added directly through Auth", () => {
  /** Signs `user` in with the publishable key, as anyone holding the password could. */
  async function signedInClient(user: TestUser) {
    const client = publicClient();
    const { error } = await client.auth.signInWithPassword({
      email: user.email,
      password: user.password,
    });
    expect(error).toBeNull();
    return client;
  }

  /** The refusals of a reset-needed session, and the challenge refusing the new factor. */
  async function expectNewFactorRefused(browser: Browser, factor: EnrolledFactor) {
    await expectRefused(browser, "/access-denied", 403, "second-factor");
    const verify = await browser.postForm("/auth/two-factor/verify", {
      code: await nextCode(factor),
      returnTo: "/admin/inbox",
    });
    expect(verify.status).toBe(303);
    expect(verify.location).toBe("/access-denied");
    expect(verify.setCookies.filter((header) => header.startsWith(sessionCookie))).toEqual([]);
  }

  it("refuses an HR member's second factor until the registry trusts it", async () => {
    const hr = await createTestUser("hr", "direct-second");
    const client = await signedInClient(hr);
    await challengeToAal2(client, enrolledFactorOf(hr));
    // Auth requires each of an account's factors to have its own name.
    const enrolled = await client.auth.mfa.enroll({
      factorType: "totp",
      friendlyName: "added directly",
    });
    expect(enrolled.error).toBeNull();
    const factor = Object.defineProperty({ factorId: enrolled.data!.id, lastStep: 0 }, "secret", {
      value: enrolled.data!.totp.secret,
      enumerable: false,
    }) as EnrolledFactor;
    trackUser(hr.userId, factor.secret);
    const session = await challengeToAal2(client, factor);
    expect(aalOf(session)).toBe("aal2");

    const browser = sessionBrowserFor({ user: hr, client, session });
    await expectNewFactorRefused(browser, factor);

    // Positive control: the same session, once the new factor is trusted too.
    await trustFactors(hr, [...factorIdsOf(hr.userId), factor.factorId]);
    await expectAllowed(browser);
  });

  it("refuses an HR member who enrolled without the application until the registry trusts it", async () => {
    const hr = await createTestUser("hr", "direct-enrol", { secondFactor: false });
    const client = await signedInClient(hr);
    const { factor, session } = await enrolTotp(client);
    trackUser(hr.userId, factor.secret);
    expect(aalOf(session)).toBe("aal2");

    const browser = sessionBrowserFor({ user: hr, client, session });
    await expectNewFactorRefused(browser, factor);

    await trustFactors(hr, [factor.factorId]);
    await expectAllowed(browser);
  });
});

describe("a session cookie edited by hand", () => {
  let hr: TestUser;
  /** The HR member's aal1 session, as the login form left it. */
  let aal1: Browser;

  beforeAll(async () => {
    hr = await createTestUser("hr", "forged-cookie");
    aal1 = new Browser();
    expect((await signIn(aal1, hr)).location).toBe("/auth/two-factor");
    expect(aalOf(aal1.readSession() as never)).toBe("aal1");
  });

  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

  /** A copy of the aal1 browser whose session is changed by `edit`, with a refresh token no
   * server accepts, so nothing can be rescued by a refresh. */
  function forged(edit: (session: Record<string, unknown>) => Record<string, unknown>) {
    const browser = aal1.clone();
    browser.writeSession({ ...edit({ ...aal1.readSession() }), refresh_token: "forged" });
    return browser;
  }

  /** Rewrites the access token's claims, keeping or replacing its header and signature. */
  function withClaims(
    session: Record<string, unknown>,
    change: (claims: Record<string, unknown>) => Record<string, unknown>,
    header?: Record<string, unknown>,
  ) {
    const [head, payload, signature] = String(session.access_token).split(".");
    const token = header
      ? [encode(header), encode(change(decode(payload))), ""].join(".")
      : [head, encode(change(decode(payload))), signature].join(".");
    return { ...session, access_token: token };
  }

  const totpEntry = () => ({ method: "totp", timestamp: Math.floor(Date.now() / 1000) });
  const raised = (claims: Record<string, unknown>) => ({
    ...claims,
    aal: "aal2",
    amr: [...((claims.amr as unknown[]) ?? []), totpEntry()],
  });

  it.each([
    [
      'alg "none", claiming aal2',
      (session: Record<string, unknown>) =>
        withClaims(session, raised, { alg: "none", typ: "JWT" }),
    ],
    [
      "aal edited to aal2",
      (session: Record<string, unknown>) =>
        withClaims(session, (claims) => ({ ...claims, aal: "aal2" })),
    ],
    [
      "a TOTP entry added to amr",
      (session: Record<string, unknown>) =>
        withClaims(session, (claims) => ({
          ...claims,
          amr: [...((claims.amr as unknown[]) ?? []), totpEntry()],
        })),
    ],
  ])("treats a token with %s as no session", async (_case, edit) => {
    await expectRefused(forged(edit), /^\/login/, 401, "unauthenticated");
    // Positive control: the untouched cookie, with the same unusable refresh token, is accepted.
    await expectRefused(
      forged((session) => session),
      challengeFor,
      403,
      "second-factor",
    );
  });

  it("ignores factors written into the cookie: the server's own record decides", async () => {
    const edited = forged((session) => ({
      ...session,
      user: {
        ...(session.user as Record<string, unknown>),
        factors: [
          { id: randomUUID(), factor_type: "totp", status: "verified", friendly_name: "forged" },
        ],
      },
    }));
    await expectRefused(edited, challengeFor, 403, "second-factor");
    // Positive control: an untouched aal2 session of the same member gets in.
    await expectAllowed(sessionBrowserFor(await signInOnce(hr)));
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
