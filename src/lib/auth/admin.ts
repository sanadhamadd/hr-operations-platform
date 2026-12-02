import "server-only";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/**
 * The Supabase account operations the people service needs. It is the only application module
 * that reads the secret key, and only the people service imports it; the account changes always
 * go together with the matching membership change in MongoDB.
 */
export type AuthAdmin = {
  /** Sends an invitation and returns the new account's id. */
  inviteByEmail(email: string): Promise<string>;
  /**
   * Blocks new sign-ins and token refreshes until unban. It does not end the sessions the account
   * already has: an access token stays valid until it expires, so a ban is followed by endSessions.
   */
  ban(userId: string): Promise<void>;
  unban(userId: string): Promise<void>;
  /** Ends every session of the account, through the end_user_sessions database function. */
  endSessions(userId: string): Promise<void>;
};

// Long enough that a disabled account cannot sign in again until it is re-enabled.
const disabledBanDuration = "876000h";

let client: SupabaseClient | undefined;

function admin(env: Record<string, string | undefined>): SupabaseClient {
  if (!client) {
    const url = env.SUPABASE_URL;
    const secretKey = env.SUPABASE_SECRET_KEY;
    if (!url || !secretKey) throw new Error("SUPABASE_URL and SUPABASE_SECRET_KEY must be set.");
    client = createClient(url, secretKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
  }
  return client;
}

/**
 * Ends every session of an account. The Supabase admin API signs out only with the user's own
 * token, so this calls a database function that only the secret key may run, as the command line
 * does. The error names the database's error code only: never a token, a URL or the key.
 */
export async function endUserSessions(
  client: Pick<SupabaseClient, "rpc">,
  userId: string,
): Promise<void> {
  const { error } = await client.rpc("end_user_sessions", { target_user_id: userId });
  if (error) throw new Error(`The sessions could not be ended: ${error.code ?? "unknown"}.`);
}

/** The Supabase implementation, created on first use. Errors never include the key. */
export function supabaseAuthAdmin(
  env: Record<string, string | undefined> = process.env,
): AuthAdmin {
  return {
    async inviteByEmail(email) {
      const { data, error } = await admin(env).auth.admin.inviteUserByEmail(email);
      if (error || !data.user)
        throw new Error(`The invitation failed: ${error?.code ?? "no user"}.`);
      return data.user.id;
    },
    async ban(userId) {
      const { error } = await admin(env).auth.admin.updateUserById(userId, {
        ban_duration: disabledBanDuration,
      });
      if (error) throw new Error(`The account could not be banned: ${error.code ?? "unknown"}.`);
    },
    async unban(userId) {
      const { error } = await admin(env).auth.admin.updateUserById(userId, {
        ban_duration: "none",
      });
      if (error) throw new Error(`The account could not be unbanned: ${error.code ?? "unknown"}.`);
    },
    async endSessions(userId) {
      await endUserSessions(admin(env), userId);
    },
  };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
