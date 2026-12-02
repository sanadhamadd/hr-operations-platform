-- The bound on guessing authenticator codes. The Auth server applies no limit of its own
-- to MFA verify, so its MFA verification attempt hook calls auth_hooks.mfa_verification_attempt
-- after every TOTP verify, with whether the code was valid. Per factor, five failures in a sliding
-- 15-minute window lock it: every later attempt is rejected, a correct code included, and Auth
-- then signs the member out everywhere. That lets someone who holds the password end the member's
-- other sessions by guessing, which is accepted: they could sign in with the password anyway, and
-- the member keeps their factor. A wrong code sent while locked is recorded too, so a sustained
-- attack stays locked; the member recovers through the command line's
-- reset-authenticator, which gives them a new factor.
--
-- The schema is not exposed by the API. Only supabase_auth_admin, the role Auth connects as, may
-- use it: execute on the function, and select, insert and delete on the table. Nothing else.

create schema auth_hooks;
revoke all on schema auth_hooks from public, anon, authenticated, service_role;
grant usage on schema auth_hooks to supabase_auth_admin;

-- One row per failed verify. No foreign key into auth, which Auth owns: rows age out instead.
create table auth_hooks.mfa_failed_verifications (
  factor_id uuid not null,
  user_id uuid not null,
  attempted_at timestamptz not null default now()
);
create index mfa_failed_verifications_factor_time
  on auth_hooks.mfa_failed_verifications (factor_id, attempted_at);
create index mfa_failed_verifications_time
  on auth_hooks.mfa_failed_verifications (attempted_at);

revoke all on table auth_hooks.mfa_failed_verifications
  from public, anon, authenticated, service_role;
grant select, insert, delete on table auth_hooks.mfa_failed_verifications
  to supabase_auth_admin;

-- The hook. Input (Auth v2.197.0): { metadata, user_id, factor_id, factor_type, valid }. Output:
-- { decision, message }, where only "reject" acts. Auth calls it in its own transaction with a
-- two-second statement timeout; an error, including a malformed input or a lock wait past that
-- timeout, fails the verify closed.
create function auth_hooks.mfa_verification_attempt(event jsonb)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  failure_window constant interval := interval '15 minutes';
  failure_limit constant integer := 5;
  prune_batch constant integer := 1000;
  factor uuid := (event ->> 'factor_id')::uuid;
  account uuid := (event ->> 'user_id')::uuid;
  failures integer;
begin
  if factor is null or account is null
    or pg_catalog.jsonb_typeof(event -> 'valid') is distinct from 'boolean' then
    raise exception 'malformed MFA verification attempt' using errcode = '22023';
  end if;

  -- One factor's attempts are decided one at a time, so a burst cannot pass the limit on a stale
  -- count. It is taken before the prune and the count; a burst that waits past Auth's two-second
  -- timeout fails closed.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('auth_hooks.mfa_verification_attempt'),
    pg_catalog.hashtext(factor::text)
  );

  -- Expired rows: all of this factor's, and a bounded batch of anyone's, so the table stays small
  -- without one call paying for a large backlog.
  delete from auth_hooks.mfa_failed_verifications
  where factor_id = factor and attempted_at <= pg_catalog.now() - failure_window;
  delete from auth_hooks.mfa_failed_verifications
  where ctid in (
    select ctid from auth_hooks.mfa_failed_verifications
    where attempted_at <= pg_catalog.now() - failure_window
    limit prune_batch
  );

  select pg_catalog.count(*) into failures
  from auth_hooks.mfa_failed_verifications
  where factor_id = factor and attempted_at > pg_catalog.now() - failure_window;

  -- Every wrong code is recorded, even while locked, so a sustained attack stays locked.
  if not (event ->> 'valid')::boolean then
    insert into auth_hooks.mfa_failed_verifications (factor_id, user_id) values (factor, account);
  end if;

  if failures >= failure_limit then
    return pg_catalog.jsonb_build_object(
      'decision', 'reject',
      'message', 'Too many codes did not work. Try again later or contact the HR team.'
    );
  end if;
  return pg_catalog.jsonb_build_object('decision', 'continue');
end;
$$;

revoke all on function auth_hooks.mfa_verification_attempt(jsonb)
  from public, anon, authenticated, service_role;
grant execute on function auth_hooks.mfa_verification_attempt(jsonb) to supabase_auth_admin;

-- Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
