-- Run in the Supabase SQL editor for the existing HOD project.
-- Does NOT modify countdowns or other existing operational tables.
begin;
create table if not exists public.hod_asset_admins (user_id uuid primary key references auth.users(id) on delete cascade);
alter table public.hod_asset_admins enable row level security;
revoke all on public.hod_asset_admins from anon, authenticated;
create or replace function public.hod_is_admin() returns boolean language sql stable security definer set search_path = '' as $$ select exists(select 1 from public.hod_asset_admins where user_id=auth.uid()) $$;
revoke all on function public.hod_is_admin() from public;
grant execute on function public.hod_is_admin() to authenticated;
create table if not exists public.hod_events (id text primary key, payload jsonb not null, updated_at timestamptz not null default now());
create table if not exists public.hod_games (id text primary key check(id='main'), payload jsonb not null, updated_at timestamptz not null default now());
alter table public.hod_events enable row level security;
alter table public.hod_games enable row level security;
revoke all on public.hod_events, public.hod_games from anon, authenticated;
grant select,insert,update on public.hod_events,public.hod_games to authenticated;
drop policy if exists hod_events_admin on public.hod_events;
create policy hod_events_admin on public.hod_events for all to authenticated using (public.hod_is_admin()) with check (public.hod_is_admin());
drop policy if exists hod_games_admin on public.hod_games;
create policy hod_games_admin on public.hod_games for all to authenticated using (public.hod_is_admin()) with check (public.hod_is_admin());
create or replace function public.hod_public_invite(event_id text) returns jsonb language sql stable security definer set search_path='' as $$ select payload->'details' || jsonb_build_object('name',payload->>'name','date',payload->>'date') from public.hod_events where id=event_id and payload->>'published'='true' $$;
create or replace function public.hod_public_games() returns jsonb language sql stable security definer set search_path='' as $$ select coalesce(jsonb_agg(g.value - 'visible' order by g.ordinality),'[]'::jsonb) from public.hod_games cross join lateral jsonb_array_elements(payload) with ordinality as g(value,ordinality) where id='main' and g.value->>'visible'='true' $$;
revoke all on function public.hod_public_invite(text), public.hod_public_games() from public;
grant execute on function public.hod_public_invite(text),public.hod_public_games() to anon,authenticated;
commit;
-- In Authentication > Users, create the owner's user account if needed.
-- Then explicitly authorize ONLY that account, using its UUID:
-- insert into public.hod_asset_admins(user_id) values ('OWNER-USER-UUID') on conflict do nothing;
-- Never expose service-role keys. Do not change existing countdown policies.
