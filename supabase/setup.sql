-- VaultSync Supabase setup. Run this once in the SQL Editor of your project.

-- Files table: one row per vault file
create table public.files (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  path text not null,
  content text,
  content_hash text not null,
  mtime bigint not null,
  size bigint not null default 0,
  is_binary boolean not null default false,
  deleted boolean not null default false,
  updated_at timestamptz not null default now(),
  unique (user_id, path)
);

-- Row-level security: only the authenticated owner can touch their rows
alter table public.files enable row level security;

create policy "files select own" on public.files
  for select to authenticated using (auth.uid() = user_id);
create policy "files insert own" on public.files
  for insert to authenticated with check (auth.uid() = user_id);
create policy "files update own" on public.files
  for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "files delete own" on public.files
  for delete to authenticated using (auth.uid() = user_id);

-- Enable Realtime change events on the table
alter publication supabase_realtime add table public.files;

-- Private storage bucket for binary attachments (images, PDFs, audio)
insert into storage.buckets (id, name, public)
values ('attachments', 'attachments', false);

-- Storage policies: select + insert + update + delete are all needed for upsert to work
create policy "attachments select own" on storage.objects
  for select to authenticated using (bucket_id = 'attachments' and owner_id = (select auth.uid())::text);
create policy "attachments insert own" on storage.objects
  for insert to authenticated with check (bucket_id = 'attachments' and owner_id = (select auth.uid())::text);
create policy "attachments update own" on storage.objects
  for update to authenticated
  using (bucket_id = 'attachments' and owner_id = (select auth.uid())::text)
  with check (bucket_id = 'attachments' and owner_id = (select auth.uid())::text);
create policy "attachments delete own" on storage.objects
  for delete to authenticated using (bucket_id = 'attachments' and owner_id = (select auth.uid())::text);
