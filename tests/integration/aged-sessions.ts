import { randomUUID } from "node:crypto";

import { createClient, type Session } from "@supabase/supabase-js";

import {
  ensurePersonCommand,
  grantPeopleManage,
  provisionAccount,
  type MembershipRole,
  type openStores,
} from "@/lib/auth/provisioning";

import { enrolTotp } from "./factor-trust";

/*
 * Sessions made at the start of the suite, so that a check of a code older than a change allows
 * finds one already old, rather than each file waiting five minutes of its own. Each belongs to
 * one file's stale-proof check and to nothing else: no other test signs in as these accounts or
 * uses these sessions, so a test that needs a fresh code never meets an aged one. Each account
 * has its own factor, so no code is presented twice across files.
 */

/** The stale-proof checks, each with the account it needs. */
export const agedSessionKinds = {
  faq: { role: "hr", peopleManage: false },
  policies: { role: "hr", peopleManage: false },
  staleFaq: { role: "hr", peopleManage: false },
  peopleAccess: { role: "hr", peopleManage: true },
  passwordEmployee: { role: "employee", peopleManage: false },
  passwordHr: { role: "hr", peopleManage: true },
} as const satisfies Record<string, { role: MembershipRole; peopleManage: boolean }>;

export type AgedSessionKind = keyof typeof agedSessionKinds;

/** What a file needs to use its aged session; plain data, so global setup can provide it. */
export type AgedSession = {
  userId: string;
  email: string;
  password: string;
  factorId: string;
  /** Provided only so the factor's next code can be computed and the leak check can find it. */
  totpSecret: string;
  lastStep: number;
  session: Session;
  /** When the session's code was entered: its proof is as old as this. */
  provedAt: number;
};

type Stores = ReturnType<typeof openStores>;

/**
 * Makes every aged session: a person under the seeded root, an account through the command
 * line's functions, a verified TOTP factor (trusted by the provisioner for an HR member), and the
 * session the enrolment ended with. Returns them and a function that removes the accounts.
 */
export async function makeAgedSessions(
  stores: Stores,
  settings: { supabaseUrl: string; publishableKey: string; fixtureManager: string },
): Promise<{ sessions: Record<AgedSessionKind, AgedSession>; remove: () => Promise<void> }> {
  const made: { userId: string; peopleManage: boolean }[] = [];
  const remove = async () => {
    // By id through the provisioner: by the end of the suite these are the oldest of many
    // accounts, and a lookup by email would page through every one.
    for (const { userId, peopleManage } of made) {
      if (peopleManage) await stores.provisioner.revoke(userId);
    }
    for (const { userId } of made) await stores.admin.auth.admin.deleteUser(userId);
  };
  try {
    const sessions = {} as Record<AgedSessionKind, AgedSession>;
    for (const [kind, { role, peopleManage }] of Object.entries(agedSessionKinds) as [
      AgedSessionKind,
      (typeof agedSessionKinds)[AgedSessionKind],
    ][]) {
      const email = `it.aged-${kind.toLowerCase()}.${randomUUID().slice(0, 8)}@example.com`;
      await ensurePersonCommand(stores, {
        employeeNumber: `IT-${randomUUID().slice(0, 8).toUpperCase()}`,
        email,
        given: "Aged",
        family: kind,
        title: "Test fixture",
        department: "EXE",
        location: "DUB",
        manager: settings.fixtureManager,
      });
      const { userId, password = "" } = await provisionAccount(stores, {
        email,
        role,
        invite: false,
      });
      made.push({ userId, peopleManage });
      if (peopleManage) await grantPeopleManage(stores, email);

      const client = createClient(settings.supabaseUrl, settings.publishableKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });
      const signedIn = await client.auth.signInWithPassword({ email, password });
      if (signedIn.error)
        throw new Error(`An aged account could not sign in: ${signedIn.error.message}`);
      const { factor, session } = await enrolTotp(client);
      const provedAt = Date.now();
      if (role === "hr") await stores.provisioner.trustFactors(userId, [factor.factorId]);
      sessions[kind] = {
        userId,
        email,
        password,
        factorId: factor.factorId,
        totpSecret: factor.secret,
        lastStep: factor.lastStep,
        session,
        provedAt,
      };
    }
    return { sessions, remove };
  } catch (error) {
    await remove();
    throw error;
  }
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
