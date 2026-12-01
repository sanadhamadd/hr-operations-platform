-- Changes a membership's status and keeps its role (and, below, its role keeping its status), for the provisioning command line: disabling
-- an account that has no MongoDB membership yet must not drop its role, so that enabling it later
-- brings it back as it was. Called with the secret key only, like provision_membership().

-- The owner needs CREATE on the schema to own a function in it; granted only for this migration.
grant create on schema public to app_provisioner;

create function public.set_membership_status(target_user_id uuid, new_status text)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  changed integer;
begin
  -- Checked here as well as by the table's constraint, so a wrong value is named plainly.
  if new_status is null or new_status not in ('active', 'disabled') then
    raise exception 'unknown membership status: %', new_status using errcode = '22023';
  end if;
  update app_private.memberships
  set status = new_status, updated_at = now()
  where user_id = target_user_id;
  get diagnostics changed = row_count;
  return changed;
end
$$;

-- Changes a membership's role and keeps its status, for a role command on an account MongoDB does
-- not know yet: it must never re-activate a disabled membership (Hunter T6a5 M1). It changes only
-- a membership whose role differs, so it returns 0 when there is nothing to change.
create function public.set_membership_role(target_user_id uuid, new_role text)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  changed integer;
begin
  if new_role is null or new_role not in ('employee', 'hr_admin') then
    raise exception 'unknown membership role: %', new_role using errcode = '22023';
  end if;
  update app_private.memberships
  set role = new_role, updated_at = now()
  where user_id = target_user_id and role <> new_role;
  get diagnostics changed = row_count;
  return changed;
end
$$;

-- Runs as the provisioner role, which may update status and updated_at only (see the memberships
-- migration); the status check constraint refuses anything but active and disabled.
alter function public.set_membership_status(uuid, text) owner to app_provisioner;
alter function public.set_membership_role(uuid, text) owner to app_provisioner;
revoke create on schema public from app_provisioner;

revoke execute on function public.set_membership_status(uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.set_membership_status(uuid, text) to service_role;
revoke execute on function public.set_membership_role(uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.set_membership_role(uuid, text) to service_role;

-- Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
