-- Ends every session of one account, for the provisioning command line's authenticator reset:
-- a session that passed the second factor before the reset must not outlive it. Supabase's admin
-- API signs a user out only with that user's own access token, so the command line calls this
-- function with the secret key instead.
--
-- It deletes only that account's rows in auth.sessions. Their refresh tokens go with them
-- (auth.refresh_tokens.session_id cascades; the database tests check it), so no session can be
-- refreshed again. An access token already issued stays valid until it expires; T10 records that
-- window.
--
-- It runs as postgres, which owns it and may delete from auth.sessions, with a fixed, empty
-- search_path so every name in it is schema-qualified.

create function public.end_user_sessions(target_user_id uuid)
returns integer
language sql
volatile
security definer
set search_path = ''
as $$
  with ended as (
    delete from auth.sessions where user_id = target_user_id returning 1
  )
  select count(*)::integer from ended
$$;

-- Functions are executable by PUBLIC by default, and Supabase also grants functions created in
-- the public schema to anon, authenticated and service_role. Only the secret key may run it.
revoke execute on function public.end_user_sessions(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.end_user_sessions(uuid) to service_role;

-- Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
