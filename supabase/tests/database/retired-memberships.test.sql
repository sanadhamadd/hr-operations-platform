-- Checks that PostgreSQL's copy of memberships is gone: its schema, table, functions and owner
-- roles. Memberships live in MongoDB only. public.end_user_sessions, which the command line still
-- uses to end an account's sessions, is kept with its narrow privileges.

begin;

create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select plan(10);

select hasnt_schema('app_private', 'the private membership schema is gone');
select ok(
  to_regclass('app_private.memberships') is null,
  'the memberships table is gone'
);
select ok(
  to_regprocedure('public.current_membership()') is null,
  'current_membership is gone'
);
select ok(
  to_regprocedure('public.provision_membership(uuid, text, text)') is null,
  'provision_membership is gone'
);
select ok(
  to_regprocedure('public.set_membership_status(uuid, text)') is null,
  'set_membership_status is gone'
);
select ok(
  to_regprocedure('public.set_membership_role(uuid, text)') is null,
  'set_membership_role is gone'
);
select hasnt_role('app_provisioner', 'the provisioner role is gone');
select hasnt_role('app_function_owner', 'the function owner role is gone');
select hasnt_role('app_table_owner', 'the table owner role is gone');

select ok(
  (select prosecdef and proconfig @> array['search_path=""']
   from pg_proc where oid = 'public.end_user_sessions(uuid)'::regprocedure)
  and has_function_privilege('service_role', 'public.end_user_sessions(uuid)', 'execute')
  and not has_function_privilege('anon', 'public.end_user_sessions(uuid)', 'execute')
  and not has_function_privilege('authenticated', 'public.end_user_sessions(uuid)', 'execute'),
  'end_user_sessions stays security definer, with an empty search_path, for service_role only'
);

select * from finish();

rollback;

-- Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
