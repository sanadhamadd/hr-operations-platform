-- Retires PostgreSQL's copy of account memberships. Memberships live in MongoDB only: the session
-- has read them there since the cutover, and nothing has written this copy since then. The
-- schema, the table and its functions are dropped, then the three roles that owned them.
--
-- Every drop is in one DO block, a single statement and therefore atomic whatever transaction the
-- migration runner opens around the file: either everything is dropped, or nothing is and the
-- migration is not recorded, so a rerun starts clean. The file has no BEGIN or COMMIT of its own,
-- which could end the runner's transaction before it records the migration.
--
-- Each object is dropped by name, without CASCADE or IF EXISTS: anything unexpected (another
-- object in the schema, a role that still owns something) stops the migration instead of being
-- removed silently. Supabase Auth's own schema and public.end_user_sessions are not touched.
--
-- Forward-only. Restoring the copy would mean re-creating these objects in a new migration and
-- re-provisioning every account from MongoDB; no data would come back from here.

do $$
begin
  drop function public.set_membership_role(uuid, text);
  drop function public.set_membership_status(uuid, text);
  drop function public.provision_membership(uuid, text, text);
  drop function public.current_membership();

  drop policy memberships_select_caller on app_private.memberships;
  drop policy memberships_select_provisioner on app_private.memberships;
  drop policy memberships_insert_provisioner on app_private.memberships;
  drop policy memberships_update_provisioner on app_private.memberships;
  drop table app_private.memberships;
  drop function app_private.caller_id();
  drop schema app_private;

  drop role app_provisioner;
  drop role app_function_owner;
  drop role app_table_owner;
end
$$;

-- Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
