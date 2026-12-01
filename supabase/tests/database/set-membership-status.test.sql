-- Checks for set_membership_status(): who may run it, and that it changes the status of one
-- membership and keeps its role. Synthetic accounts are created inside the transaction.

begin;

create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select plan(16);

insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-0000000006a1', 'status.hr@example.com'),
  ('00000000-0000-4000-8000-0000000006b1', 'status.other@example.com');

set local role service_role;
select public.provision_membership('00000000-0000-4000-8000-0000000006a1', 'hr_admin', 'active');
select public.provision_membership('00000000-0000-4000-8000-0000000006b1', 'employee', 'active');
reset role;

select ok(
  (select prosecdef and pg_get_userbyid(proowner) = 'app_provisioner'
   from pg_proc where oid = 'public.set_membership_status(uuid, text)'::regprocedure),
  'set_membership_status runs as app_provisioner'
);
select is(
  (select proconfig from pg_proc where oid = 'public.set_membership_status(uuid, text)'::regprocedure),
  array['search_path=""'],
  'set_membership_status has a fixed, empty search_path'
);
select ok(
  not has_function_privilege('anon', 'public.set_membership_status(uuid, text)', 'execute')
  and not has_function_privilege('authenticated', 'public.set_membership_status(uuid, text)', 'execute'),
  'anon and authenticated may not run set_membership_status'
);

set local role anon;
select throws_ok(
  $$ select public.set_membership_status('00000000-0000-4000-8000-0000000006a1', 'disabled') $$,
  '42501', null, 'anon is refused'
);
reset role;

set local role authenticated;
set local "request.jwt.claim.sub" to '00000000-0000-4000-8000-0000000006a1';
select throws_ok(
  $$ select public.set_membership_status('00000000-0000-4000-8000-0000000006a1', 'active') $$,
  '42501', null, 'a signed-in user is refused, even for their own membership'
);
reset role;

set local role service_role;
select is(
  public.set_membership_status('00000000-0000-4000-8000-0000000006a1', 'disabled'),
  1,
  'service_role disables a membership: one row'
);
select is(
  public.set_membership_status('00000000-0000-4000-8000-0000000006f1', 'disabled'),
  0,
  'an account without a membership changes nothing: no rows'
);
select throws_ok(
  $$ select public.set_membership_status('00000000-0000-4000-8000-0000000006a1', 'removed') $$,
  '22023', 'unknown membership status: removed', 'an unknown status is refused by name'
);
select throws_ok(
  $$ select public.set_membership_status('00000000-0000-4000-8000-0000000006a1', null) $$,
  '22023', null, 'a missing status is refused'
);
reset role;

select is(
  (select role || '/' || status from app_private.memberships
   where user_id = '00000000-0000-4000-8000-0000000006a1'),
  'hr_admin/disabled',
  'the role is kept'
);
select is(
  (select status from app_private.memberships
   where user_id = '00000000-0000-4000-8000-0000000006b1'),
  'active',
  'another membership is unchanged'
);

-- set_membership_role: changes the role, keeps the status (Hunter T6a5 M1).
select ok(
  (select prosecdef and pg_get_userbyid(proowner) = 'app_provisioner'
          and proconfig @> array['search_path=""']
   from pg_proc where oid = 'public.set_membership_role(uuid, text)'::regprocedure)
  and has_function_privilege('service_role', 'public.set_membership_role(uuid, text)', 'execute')
  and not has_function_privilege('anon', 'public.set_membership_role(uuid, text)', 'execute')
  and not has_function_privilege('authenticated', 'public.set_membership_role(uuid, text)', 'execute'),
  'set_membership_role runs as app_provisioner, with an empty search_path, for service_role only'
);
set local role service_role;
select is(
  public.set_membership_role('00000000-0000-4000-8000-0000000006a1', 'employee'),
  1,
  'service_role demotes a disabled membership'
);
select is(
  public.set_membership_role('00000000-0000-4000-8000-0000000006a1', 'employee'),
  0,
  'a role that would not change changes nothing'
);
select throws_ok(
  $$ select public.set_membership_role('00000000-0000-4000-8000-0000000006a1', 'manager') $$,
  '22023', 'unknown membership role: manager', 'an unknown role is refused by name'
);
reset role;
select is(
  (select role || '/' || status from app_private.memberships
   where user_id = '00000000-0000-4000-8000-0000000006a1'),
  'employee/disabled',
  'the demoted membership stays disabled'
);

select * from finish();

rollback;

-- Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
