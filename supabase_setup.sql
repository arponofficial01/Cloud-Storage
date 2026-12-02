-- ==============================================================================
-- StorageBank Cloud Vault — Supabase Database Setup & Schema
-- Run this in your Supabase Dashboard: SQL Editor -> New Query -> Run
-- Project URL: https://nshouyvazixvyvxdbvwc.supabase.co
-- ==============================================================================

-- 1. PROFILES TABLE
create table if not exists public.profiles (
  id text primary key,
  email text,
  username text,
  avatar text,
  plan text default 'Free Tier (512 GB)',
  theme text default 'dark',
  pin text,
  status text default 'active',
  created_at timestamptz default timezone('utc'::text, now()) not null,
  updated_at timestamptz default timezone('utc'::text, now()) not null
);

alter table public.profiles add column if not exists email text;
alter table public.profiles add column if not exists status text default 'active';

-- 2. VAULT FILES TABLE
create table if not exists public.vault_files (
  id text primary key,
  user_id text not null,
  folder_id text,
  name text not null,
  type text,
  category text,
  size bigint default 0,
  storage_path text,
  starred boolean default false,
  in_trash boolean default false,
  tags text[] default '{}'::text[],
  created_at timestamptz default timezone('utc'::text, now()) not null,
  updated_at timestamptz default timezone('utc'::text, now()) not null
);

-- Ensure storage_path column exists if table was already created
alter table public.vault_files add column if not exists storage_path text;

-- 3. VAULT FOLDERS TABLE
create table if not exists public.vault_folders (
  id text primary key,
  user_id text not null,
  parent_id text,
  name text not null,
  color text,
  starred boolean default false,
  in_trash boolean default false,
  created_at timestamptz default timezone('utc'::text, now()) not null,
  updated_at timestamptz default timezone('utc'::text, now()) not null
);

-- 4. ACTIVITY LOGS TABLE
create table if not exists public.activity_logs (
  id text primary key,
  user_id text not null,
  action text not null,
  details text,
  timestamp timestamptz default timezone('utc'::text, now()) not null,
  status text default 'success'
);

-- 5. PERFORMANCE INDEXES
create index if not exists idx_vault_files_user on public.vault_files(user_id);
create index if not exists idx_vault_files_folder on public.vault_files(folder_id);
create index if not exists idx_vault_folders_user on public.vault_folders(user_id);
create index if not exists idx_activity_logs_user on public.activity_logs(user_id);
create index if not exists idx_activity_logs_timestamp on public.activity_logs(timestamp desc);

-- 6. GRANT SCHEMA & TABLE PERMISSIONS TO AUTHENTICATED ROLES (Revoke broad anon writes)
grant usage on schema public to authenticated;
revoke all on table public.profiles, public.vault_files, public.vault_folders, public.activity_logs from anon;
grant all on table public.profiles, public.vault_files, public.vault_folders, public.activity_logs to authenticated;

-- 7. ADMIN HELPER & SCOPED ROW LEVEL SECURITY (RLS)
create or replace function public.is_storagebank_admin()
returns boolean as $$
begin
  return lower(coalesce(auth.jwt() ->> 'email', '')) = 'arponchakraborty02@gmail.com';
end;
$$ language plpgsql stable security definer;

alter table public.profiles enable row level security;
alter table public.vault_files enable row level security;
alter table public.vault_folders enable row level security;
alter table public.activity_logs enable row level security;

drop policy if exists "Enable access to profiles" on public.profiles;
drop policy if exists "Users view own profile or admin" on public.profiles;
drop policy if exists "Users manage own profile or admin" on public.profiles;
drop policy if exists "Users insert own profile" on public.profiles;
drop policy if exists "Users update own profile or admin" on public.profiles;
drop policy if exists "Admin delete profiles" on public.profiles;
create policy "Users view own profile or admin"
  on public.profiles for select
  using (auth.uid()::text = id or public.is_storagebank_admin());
create policy "Users insert own profile"
  on public.profiles for insert
  with check (auth.uid()::text = id or public.is_storagebank_admin());
create policy "Users update own profile or admin"
  on public.profiles for update
  using (auth.uid()::text = id or public.is_storagebank_admin())
  with check (auth.uid()::text = id or public.is_storagebank_admin());
create policy "Admin delete profiles"
  on public.profiles for delete
  using (public.is_storagebank_admin());

drop policy if exists "Enable access to vault_files" on public.vault_files;
drop policy if exists "Users manage own vault_files or admin" on public.vault_files;
create policy "Users manage own vault_files or admin"
  on public.vault_files for all
  using (auth.uid()::text = user_id or public.is_storagebank_admin())
  with check (auth.uid()::text = user_id or public.is_storagebank_admin());

drop policy if exists "Enable access to vault_folders" on public.vault_folders;
drop policy if exists "Users manage own vault_folders or admin" on public.vault_folders;
create policy "Users manage own vault_folders or admin"
  on public.vault_folders for all
  using (auth.uid()::text = user_id or public.is_storagebank_admin())
  with check (auth.uid()::text = user_id or public.is_storagebank_admin());

drop policy if exists "Enable access to activity_logs" on public.activity_logs;
drop policy if exists "Users manage own activity_logs or admin" on public.activity_logs;
create policy "Users manage own activity_logs or admin"
  on public.activity_logs for all
  using (auth.uid()::text = user_id or public.is_storagebank_admin())
  with check (auth.uid()::text = user_id or public.is_storagebank_admin());

-- 8. AUTO-CREATE PROFILE TRIGGER FOR NEW SIGNUPS
create or replace function public.handle_new_user()
returns trigger as $$
begin
  insert into public.profiles (id, email, username, avatar)
  values (
    new.id::text,
    lower(new.email),
    coalesce(new.raw_user_meta_data->>'username', split_part(new.email, '@', 1)),
    coalesce(new.raw_user_meta_data->>'avatar_url', 'https://api.dicebear.com/7.x/bottts/svg?seed=' || new.id::text)
  )
  on conflict (id) do update set email = coalesce(public.profiles.email, excluded.email);
  return new;
end;
$$ language plpgsql security definer;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- 9. ENABLE SUPABASE REALTIME REPLICATION
do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'vault_files') then
    alter publication supabase_realtime add table public.vault_files;
  end if;
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'vault_folders') then
    alter publication supabase_realtime add table public.vault_folders;
  end if;
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'activity_logs') then
    alter publication supabase_realtime add table public.activity_logs;
  end if;
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'profiles') then
    alter publication supabase_realtime add table public.profiles;
  end if;
end;
$$;

-- 10. REAL BINARY CLOUD STORAGE BUCKET (vault-files)
insert into storage.buckets (id, name, public)
values ('vault-files', 'vault-files', false)
on conflict (id) do nothing;

-- Storage Bucket Policies (Authenticated users)
drop policy if exists "Vault files insert policy" on storage.objects;
create policy "Vault files insert policy"
  on storage.objects for insert
  with check (bucket_id = 'vault-files' and auth.role() = 'authenticated');

drop policy if exists "Vault files select policy" on storage.objects;
create policy "Vault files select policy"
  on storage.objects for select
  using (bucket_id = 'vault-files' and auth.role() = 'authenticated');

drop policy if exists "Vault files update policy" on storage.objects;
create policy "Vault files update policy"
  on storage.objects for update
  using (bucket_id = 'vault-files' and auth.role() = 'authenticated');

drop policy if exists "Vault files delete policy" on storage.objects;
create policy "Vault files delete policy"
  on storage.objects for delete
  using (bucket_id = 'vault-files' and auth.role() = 'authenticated');

