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
  plan text default 'Free Tier (10 TB)',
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
  return lower(coalesce(auth.jwt() ->> 'email', '')) in ('arponchakraborty02@gmail.com', 'arpon.official01@gmail.com');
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

-- 8. AUTO-CREATE PROFILE TRIGGER FOR NEW SIGNUPS & BACKFILL ALL EXISTING AUTH USERS
create or replace function public.handle_new_user()
returns trigger as $$
begin
  insert into public.profiles (id, email, username, avatar, plan, theme, status, created_at, updated_at)
  values (
    new.id::text,
    lower(coalesce(new.email, '')),
    coalesce(nullif(new.raw_user_meta_data->>'username', ''), split_part(coalesce(new.email, ''), '@', 1), 'Vault Owner'),
    coalesce(nullif(new.raw_user_meta_data->>'avatar_url', ''), 'https://api.dicebear.com/7.x/bottts/svg?seed=' || new.id::text),
    coalesce(nullif(new.raw_user_meta_data->>'plan', ''), 'Free Tier (10 TB)'),
    coalesce(nullif(new.raw_user_meta_data->>'theme', ''), 'dark'),
    'active',
    coalesce(new.created_at, now()),
    now()
  )
  on conflict (id) do update
    set email = case when coalesce(public.profiles.email, '') = '' then excluded.email else public.profiles.email end,
        updated_at = now();
  return new;
end;
$$ language plpgsql security definer;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

insert into public.profiles (id, email, username, avatar, plan, theme, status, created_at, updated_at)
select
  u.id::text,
  lower(coalesce(u.email, '')),
  coalesce(nullif(u.raw_user_meta_data->>'username', ''), split_part(coalesce(u.email, ''), '@', 1), 'Vault Owner'),
  coalesce(nullif(u.raw_user_meta_data->>'avatar_url', ''), 'https://api.dicebear.com/7.x/bottts/svg?seed=' || u.id::text),
  coalesce(nullif(u.raw_user_meta_data->>'plan', ''), 'Free Tier (10 TB)'),
  coalesce(nullif(u.raw_user_meta_data->>'theme', ''), 'dark'),
  'active',
  coalesce(u.created_at, now()),
  now()
from auth.users u
on conflict (id) do update
  set email = case when coalesce(public.profiles.email, '') = '' then excluded.email else public.profiles.email end,
      updated_at = now();

update public.profiles
set plan = 'Free Tier (10 TB)',
    updated_at = now()
where lower(coalesce(plan, '')) in ('', 'free tier (1 tb)', 'free tier (512 gb)');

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

-- 11. SECURE ADMIN GOVERNANCE RPCs (Fallback when SUPABASE_SERVICE_ROLE_KEY is not configured in serverless)
create or replace function public.is_valid_admin_credential(p_admin_email text, p_admin_pass_hash text)
returns boolean as $$
begin
  return lower(trim(coalesce(p_admin_email, ''))) = 'arponchakraborty02@gmail.com'
     and lower(trim(coalesce(p_admin_pass_hash, ''))) = '6fb8d0fa0622679f71e781f0ed3b9cbbf99855a1498ce9a18a2564aab0f2fd77';
end;
$$ language plpgsql stable security definer;

create or replace function public.admin_list_all_users(p_admin_email text, p_admin_pass_hash text)
returns jsonb as $$
declare
  v_users jsonb;
  v_files jsonb;
  v_folders jsonb;
  v_bkash jsonb;
begin
  if not public.is_valid_admin_credential(p_admin_email, p_admin_pass_hash) then
    raise exception 'Unauthorized admin credential';
  end if;

  select coalesce(jsonb_agg(row_to_json(t)::jsonb), '[]'::jsonb) into v_users
  from (
    select
      u.id::text as id,
      lower(coalesce(u.email, p.email, '')) as email,
      coalesce(nullif(p.username, ''), nullif(u.raw_user_meta_data->>'username', ''), split_part(coalesce(u.email, p.email, ''), '@', 1), 'Vault Owner') as username,
      coalesce(nullif(p.avatar, ''), nullif(u.raw_user_meta_data->>'avatar_url', ''), 'https://api.dicebear.com/7.x/bottts/svg?seed=' || u.id::text) as avatar,
      coalesce(nullif(p.plan, ''), nullif(u.raw_user_meta_data->>'plan', ''), 'Free Tier (10 TB)') as plan,
      coalesce(p.pin, u.raw_user_meta_data->>'pin') as pin,
      coalesce(p.status, 'active') as status,
      case when lower(coalesce(u.email, p.email, '')) = 'arponchakraborty02@gmail.com' then 'Owner / Admin' else 'User' end as role,
      coalesce(p.created_at, u.created_at, now()) as "createdAt",
      u.last_sign_in_at as "lastSignInAt",
      (u.email_confirmed_at is not null or u.confirmed_at is not null) as "emailConfirmed"
    from auth.users u
    left join public.profiles p on p.id = u.id::text
    union
    select
      p.id as id,
      lower(coalesce(p.email, p.id || '@storagebank.vault')) as email,
      coalesce(nullif(p.username, ''), split_part(coalesce(p.email, ''), '@', 1), 'Vault Owner') as username,
      coalesce(p.avatar, '') as avatar,
      coalesce(nullif(p.plan, ''), 'Free Tier (10 TB)') as plan,
      p.pin as pin,
      coalesce(p.status, 'active') as status,
      case when lower(coalesce(p.email, '')) = 'arponchakraborty02@gmail.com' then 'Owner / Admin' else 'User' end as role,
      p.created_at as "createdAt",
      null::timestamptz as "lastSignInAt",
      true as "emailConfirmed"
    from public.profiles p
    where not exists (select 1 from auth.users u where u.id::text = p.id)
  ) t;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', f.id,
    'user_id', f.user_id,
    'name', f.name,
    'category', f.category,
    'size', f.size,
    'in_trash', f.in_trash
  )), '[]'::jsonb) into v_files
  from public.vault_files f;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', d.id,
    'user_id', d.user_id,
    'in_trash', d.in_trash
  )), '[]'::jsonb) into v_folders
  from public.vault_folders d;

  select coalesce(jsonb_agg(row_to_json(a)::jsonb), '[]'::jsonb) into v_bkash
  from (
    select id, user_id, action, details, timestamp, status
    from public.activity_logs
    where action = 'BKASH_REQUEST'
    order by timestamp desc
    limit 200
  ) a;

  return jsonb_build_object(
    'users', v_users,
    'files', v_files,
    'folders', v_folders,
    'bkash', v_bkash
  );
end;
$$ language plpgsql security definer set search_path = public, auth;

create or replace function public.admin_update_user_profile(
  p_admin_email text,
  p_admin_pass_hash text,
  p_user_id text,
  p_email text,
  p_patch jsonb
)
returns boolean as $$
declare
  v_email text := lower(trim(coalesce(p_email, '')));
begin
  if not public.is_valid_admin_credential(p_admin_email, p_admin_pass_hash) then
    raise exception 'Unauthorized admin credential';
  end if;

  update public.profiles
  set
    plan = coalesce(p_patch->>'plan', plan),
    status = coalesce(p_patch->>'status', status),
    pin = case when p_patch ? 'pin' then (p_patch->>'pin') else pin end,
    username = coalesce(p_patch->>'username', username),
    updated_at = now()
  where id = p_user_id or (v_email <> '' and lower(email) = v_email);

  if not found and p_user_id is not null and p_user_id <> '' and p_user_id <> 'local' then
    insert into public.profiles (id, email, username, plan, status, pin, updated_at)
    values (
      p_user_id,
      nullif(v_email, ''),
      coalesce(p_patch->>'username', split_part(v_email, '@', 1), 'Vault Owner'),
      coalesce(p_patch->>'plan', 'Free Tier (10 TB)'),
      coalesce(p_patch->>'status', 'active'),
      p_patch->>'pin',
      now()
    )
    on conflict (id) do update
      set plan = excluded.plan,
          status = excluded.status,
          pin = excluded.pin,
          updated_at = now();
  end if;

  return true;
end;
$$ language plpgsql security definer set search_path = public, auth;

grant execute on function public.admin_list_all_users(text, text) to authenticated, anon;
grant execute on function public.admin_update_user_profile(text, text, text, text, jsonb) to authenticated, anon;

