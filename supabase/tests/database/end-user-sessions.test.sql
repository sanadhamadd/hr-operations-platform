-- Checks for end_user_sessions(): who may run it, and that it ends exactly one account's sessions
-- and their refresh tokens. Synthetic accounts are created inside the transaction and rolled back.

begin;

create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select plan(11);

insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-0000000005a1', 'reset.target@example.com'),
  ('00000000-0000-4000-8000-0000000005b1', 'someone.else@example.com');

insert into auth.sessions (id, user_id) values
  ('00000000-0000-4000-8000-00000000a5a1', '00000000-0000-4000-8000-0000000005a1'),
  ('00000000-0000-4000-8000-00000000a5a2', '00000000-0000-4000-8000-0000000005a1'),
  ('00000000-0000-4000-8000-00000000a5b1', '00000000-0000-4000-8000-0000000005b1');

insert into auth.refresh_tokens (token, user_id, session_id, revoked) values
  ('reset-target-token-1', '00000000-0000-4000-8000-0000000005a1',
   '00000000-0000-4000-8000-00000000a5a1', false),
  ('reset-target-token-2', '00000000-0000-4000-8000-0000000005a1',
   '00000000-0000-4000-8000-00000000a5a2', false),
  ('someone-else-token', '00000000-0000-4000-8000-0000000005b1',
   '00000000-0000-4000-8000-00000000a5b1', false);

-- The function's definition.
select ok(
  (select prosecdef from pg_proc where oid = 'public.end_user_sessions(uuid)'::regprocedure),
  'end_user_sessions runs as its owner'
);
select is(
  (select proconfig from pg_proc where oid = 'public.end_user_sessions(uuid)'::regprocedure),
  array['search_path=""'],
  'end_user_sessions has a fixed, empty search_path'
);

-- Who may run it.
select ok(
  not has_function_privilege('anon', 'public.end_user_sessions(uuid)', 'execute'),
  'anon may not run end_user_sessions'
);
select ok(
  not has_function_privilege('authenticated', 'public.end_user_sessions(uuid)', 'execute'),
  'authenticated may not run end_user_sessions'
);
select ok(
  has_function_privilege('service_role', 'public.end_user_sessions(uuid)', 'execute'),
  'service_role may run end_user_sessions'
);

set local role anon;
select throws_ok(
  $$ select public.end_user_sessions('00000000-0000-4000-8000-0000000005a1') $$,
  '42501',
  null,
  'anon is refused'
);
reset role;

set local role authenticated;
set local "request.jwt.claim.sub" to '00000000-0000-4000-8000-0000000005a1';
select throws_ok(
  $$ select public.end_user_sessions('00000000-0000-4000-8000-0000000005b1') $$,
  '42501',
  null,
  'a signed-in user is refused, even for their own sessions'
);
reset role;

-- What it ends.
set local role service_role;
select is(
  public.end_user_sessions('00000000-0000-4000-8000-0000000005a1'),
  2,
  'service_role ends both of the target''s sessions'
);
reset role;

select is(
  (select count(*)::integer from auth.sessions
   where user_id = '00000000-0000-4000-8000-0000000005a1'),
  0,
  'the target has no sessions left'
);
select is(
  (select count(*)::integer from auth.refresh_tokens
   where user_id = '00000000-0000-4000-8000-0000000005a1'),
  0,
  'the target''s refresh tokens went with their sessions'
);
select is(
  (select count(*)::integer from auth.refresh_tokens r
   join auth.sessions s on s.id = r.session_id
   where s.user_id = '00000000-0000-4000-8000-0000000005b1'),
  1,
  'another account keeps its session and refresh token'
);

select * from finish();

rollback;

-- Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
