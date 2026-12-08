-- One current anonymous message. No sender names or message history are stored.
create table if not exists public.hod_latest_message (
  id text primary key check (id = 'main'),
  message text not null default '' check (char_length(message) <= 280),
  updated_at timestamptz not null default now()
);
alter table public.hod_latest_message enable row level security;
insert into public.hod_latest_message (id, message) values ('main', '') on conflict (id) do nothing;
revoke all on public.hod_latest_message from anon, authenticated;
grant select on public.hod_latest_message to anon, authenticated;
grant update (message) on public.hod_latest_message to anon, authenticated;
create policy "everyone sees latest whisper" on public.hod_latest_message for select to anon, authenticated using (id = 'main');
create policy "guests submit whisper" on public.hod_latest_message for update to anon using (id = 'main') with check (id = 'main' and char_length(trim(message)) between 1 and 280);
create policy "admins manage whisper" on public.hod_latest_message for update to authenticated using (id = 'main' and public.hod_is_admin()) with check (id = 'main' and public.hod_is_admin());
create or replace function public.hod_whisper_updated_at() returns trigger language plpgsql set search_path = '' as $$
begin new.updated_at = now(); return new; end $$;
revoke all on function public.hod_whisper_updated_at() from public, anon, authenticated;
create trigger hod_whisper_timestamp before update on public.hod_latest_message for each row execute function public.hod_whisper_updated_at();
