-- Checks for the MFA verification attempt hook (T10a2c): who holds which privilege on auth_hooks,
-- and the rule, run as supabase_auth_admin, the role Auth calls it as. Everything is rolled back.

begin;

create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select plan(30);

-- The definition.
select has_schema('auth_hooks', 'the hook schema exists');
select ok(
  not (select prosecdef from pg_proc
       where oid = 'auth_hooks.mfa_verification_attempt(jsonb)'::regprocedure),
  'the hook runs as its caller, not as its owner'
);
select is(
  (select proconfig from pg_proc
   where oid = 'auth_hooks.mfa_verification_attempt(jsonb)'::regprocedure),
  array['search_path=""'],
  'the hook has a fixed, empty search_path'
);
select hasnt_schema('app_private', 'the retired private schema is still gone');

-- Privileges: supabase_auth_admin holds exactly usage, execute and select/insert/delete.
select ok(
  has_schema_privilege('supabase_auth_admin', 'auth_hooks', 'usage')
  and has_function_privilege(
    'supabase_auth_admin', 'auth_hooks.mfa_verification_attempt(jsonb)', 'execute')
  and has_table_privilege('supabase_auth_admin', 'auth_hooks.mfa_failed_verifications', 'select')
  and has_table_privilege('supabase_auth_admin', 'auth_hooks.mfa_failed_verifications', 'insert')
  and has_table_privilege('supabase_auth_admin', 'auth_hooks.mfa_failed_verifications', 'delete'),
  'supabase_auth_admin may use the schema, run the hook and keep its rows'
);
select ok(
  not has_schema_privilege('supabase_auth_admin', 'auth_hooks', 'create'),
  'supabase_auth_admin may not create in the schema'
);
select ok(
  not has_table_privilege(
    'supabase_auth_admin', 'auth_hooks.mfa_failed_verifications', 'update, truncate, references, trigger'),
  'supabase_auth_admin may not update or truncate the rows'
);

-- Everyone else: no privilege at all.
select ok(
  not has_schema_privilege(role, 'auth_hooks', 'usage')
  and not has_schema_privilege(role, 'auth_hooks', 'create'),
  role || ' has no privilege on the schema'
) from unnest(array['anon', 'authenticated', 'service_role']) as role;
select ok(
  not has_function_privilege(role, 'auth_hooks.mfa_verification_attempt(jsonb)', 'execute'),
  role || ' may not run the hook'
) from unnest(array['anon', 'authenticated', 'service_role']) as role;
select ok(
  not has_table_privilege(
    role, 'auth_hooks.mfa_failed_verifications',
    'select, insert, update, delete, truncate, references, trigger'),
  role || ' has no privilege on the rows'
) from unnest(array['anon', 'authenticated', 'service_role']) as role;
select ok(
  not exists (
    select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
    where p.oid = 'auth_hooks.mfa_verification_attempt(jsonb)'::regprocedure
      and acl.grantee = 0
  ),
  'PUBLIC may not run the hook'
);

-- The rule, as Auth calls it. The helper lives only inside this rolled-back transaction.
create function public.t10a2c_attempt(factor text, valid boolean) returns text
language sql security invoker as $$
  select auth_hooks.mfa_verification_attempt(jsonb_build_object(
    'user_id', '00000000-0000-4000-8000-0000000007a1',
    'factor_id', factor,
    'factor_type', 'totp',
    'valid', valid
  )) ->> 'decision'
$$;
grant execute on function public.t10a2c_attempt(text, boolean) to supabase_auth_admin;

set local role supabase_auth_admin;

select is(
  array(select public.t10a2c_attempt('00000000-0000-4000-8000-00000000f001', false)
        from generate_series(1, 5)),
  array['continue', 'continue', 'continue', 'continue', 'continue'],
  'five wrong codes are each refused by Auth alone'
);
select is(
  public.t10a2c_attempt('00000000-0000-4000-8000-00000000f001', true),
  'reject',
  'after five, a correct code is rejected'
);
select is(
  public.t10a2c_attempt('00000000-0000-4000-8000-00000000f001', false),
  'reject',
  'and so is a wrong one'
);
select is(
  (select count(*)::integer from auth_hooks.mfa_failed_verifications
   where factor_id = '00000000-0000-4000-8000-00000000f001'),
  6,
  'a rejected wrong code is recorded too; a rejected correct one is not'
);
select is(
  public.t10a2c_attempt('00000000-0000-4000-8000-00000000f002', true),
  'continue',
  'another factor is unaffected'
);
select is(
  array(select public.t10a2c_attempt('00000000-0000-4000-8000-00000000f003', valid)
        from unnest(array[false, false, false, false, true]) as valid),
  array['continue', 'continue', 'continue', 'continue', 'continue'],
  'a correct code after four failures goes through'
);

select throws_ok(
  $$ update auth_hooks.mfa_failed_verifications set attempted_at = now() $$,
  '42501', null, 'supabase_auth_admin cannot update the rows'
);
select throws_ok(
  $$ create table auth_hooks.extra (id integer) $$,
  '42501', null, 'supabase_auth_admin cannot create in the schema'
);
select throws_ok(
  $$ select auth_hooks.mfa_verification_attempt('{"user_id": "00000000-0000-4000-8000-0000000007a1", "valid": false}') $$,
  '22023', null, 'an attempt without a factor fails closed'
);
select throws_ok(
  $$ select auth_hooks.mfa_verification_attempt('{"factor_id": "x", "user_id": "00000000-0000-4000-8000-0000000007a1", "valid": false}') $$,
  '22P02', null, 'a factor id that is not a uuid fails closed'
);
select throws_ok(
  $$ select auth_hooks.mfa_verification_attempt('{"factor_id": "00000000-0000-4000-8000-00000000f004", "user_id": "00000000-0000-4000-8000-0000000007a1", "valid": "false"}') $$,
  '22023', null, 'a valid flag that is not a boolean fails closed'
);

reset role;

-- The window: failures older than 15 minutes do not count, and are pruned.
insert into auth_hooks.mfa_failed_verifications (factor_id, user_id, attempted_at)
select '00000000-0000-4000-8000-00000000f005', '00000000-0000-4000-8000-0000000007a1',
       now() - interval '16 minutes'
from generate_series(1, 5);
insert into auth_hooks.mfa_failed_verifications (factor_id, user_id, attempted_at)
select '00000000-0000-4000-8000-00000000f006', '00000000-0000-4000-8000-0000000007a1',
       now() - interval '20 minutes'
from generate_series(1, 3);

set local role supabase_auth_admin;
select is(
  public.t10a2c_attempt('00000000-0000-4000-8000-00000000f005', true),
  'continue',
  'failures older than the window do not count'
);
reset role;
select is(
  (select count(*)::integer from auth_hooks.mfa_failed_verifications
   where attempted_at <= now() - interval '15 minutes'),
  0,
  'expired rows are pruned, the factor''s own and anyone else''s'
);

select * from finish();
rollback;

-- Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
