create table if not exists public.workspace_lost_tallies (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  tally_no integer not null check (tally_no between 1 and 10000),
  depositor text not null check (length(trim(depositor)) > 0),
  amount_deposited numeric not null check (amount_deposited >= 0),
  department text not null default '',
  created_at timestamptz not null default now(),
  found_at timestamptz,
  updated_at timestamptz not null default now(),
  version integer not null default 1 check (version > 0)
);

create index if not exists workspace_lost_tallies_workspace_created_idx
  on public.workspace_lost_tallies (workspace_id, created_at desc);

create unique index if not exists workspace_lost_tallies_one_active_tally
  on public.workspace_lost_tallies (workspace_id, tally_no)
  where found_at is null;

alter table public.workspace_lost_tallies enable row level security;

drop policy if exists "Workspace devices can read lost tallies"
  on public.workspace_lost_tallies;
create policy "Workspace devices can read lost tallies"
  on public.workspace_lost_tallies for select to authenticated
  using (public.is_active_workspace_device(workspace_id));

drop policy if exists "Workspace devices can add lost tallies"
  on public.workspace_lost_tallies;
create policy "Workspace devices can add lost tallies"
  on public.workspace_lost_tallies for insert to authenticated
  with check (public.is_active_workspace_device(workspace_id));

drop policy if exists "Workspace devices can update lost tallies"
  on public.workspace_lost_tallies;
create policy "Workspace devices can update lost tallies"
  on public.workspace_lost_tallies for update to authenticated
  using (public.is_active_workspace_device(workspace_id))
  with check (public.is_active_workspace_device(workspace_id));

revoke all on public.workspace_lost_tallies from anon;
grant select, insert, update
  on public.workspace_lost_tallies to authenticated;
