-- ============================================================================
-- Bank sync (Plaid): tables, RLS and grants
-- ============================================================================
-- Run manually in the Supabase SQL Editor, AFTER currency.sql. Then run
-- bank_sync_functions.sql.
--
-- Before running, confirm that transactions.id is a primary key in the live
-- database (schema.sql was reconstructed, not dumped). The foreign key below
-- fails without it:
--   select conname from pg_constraint
--   where conrelid = 'public.transactions'::regclass and contype = 'p';
--
-- Imported rows wait in bank_transactions. They only reach public.transactions,
-- which every total is computed from, when the user confirms them.
--
-- The browser can only SELECT here. Writes go through the Edge Functions
-- (service role) and the functions in bank_sync_functions.sql.
-- ============================================================================

create table if not exists public.bank_connections (
  id                 uuid primary key default gen_random_uuid(),
  user_id            uuid not null references auth.users (id) on delete cascade,
  institution_id     text not null,
  institution_name   text not null,
  -- 'linking' reserves the row before the token exchange, see the index below.
  status             text not null default 'linking'
    check (status in ('linking', 'active', 'login_required', 'disconnected')),
  -- Bank rows dated before this are never staged.
  import_from        date not null,
  consent_expires_at timestamptz,
  -- When Plaid last heard from the bank, which is not when the user pressed Sync.
  bank_data_as_of    timestamptz,
  created_at         timestamptz not null default now()
);

-- Oldest row still unreviewed at disconnect. Those rows are discarded, so the
-- next connection has to import from here to bring them back.
alter table public.bank_connections add column if not exists resume_from date;

-- One live connection per bank. Linking Chase twice can break the first link,
-- and every exchanged token permanently uses one of the 10 Trial Items.
create unique index if not exists bank_connections_one_live
  on public.bank_connections (user_id, institution_id)
  where status <> 'disconnected';

-- Never readable by the browser: RLS on, no policies, no grants.
create table if not exists public.bank_connection_secrets (
  connection_id uuid primary key references public.bank_connections (id) on delete cascade,
  item_id       text not null unique,
  access_token  text not null,
  cursor        text
);

create table if not exists public.bank_accounts (
  id            text primary key,   -- Plaid account_id
  user_id       uuid not null references auth.users (id) on delete cascade,
  connection_id uuid not null references public.bank_connections (id) on delete cascade,
  name          text not null,
  mask          text,
  type          text not null       -- Plaid account type: 'depository' | 'credit' | ...
);

create table if not exists public.bank_transactions (
  id             text primary key,  -- Plaid transaction_id
  user_id        uuid not null references auth.users (id) on delete cascade,
  account_id     text not null references public.bank_accounts (id) on delete cascade,
  date           date not null,     -- authorized_date, else the posted date
  amount         numeric(14, 2) not null check (amount > 0),
  direction      text not null check (direction in ('in', 'out')),
  currency       text check (char_length(currency) = 3),  -- null: not an ISO currency
  name           text not null,
  merchant_name  text,
  plaid_category text,              -- personal_finance_category.detailed
  pending        boolean not null,
  status         text not null default 'review'
    check (status in ('review', 'imported', 'ignored')),
  -- The bank changed or withdrew a row that had already been imported.
  bank_change    text check (bank_change in ('modified', 'removed')),
  -- Set null on delete: deleting an imported expense must not bring it back.
  transaction_id text unique references public.transactions (id) on delete set null
);

create index if not exists bank_transactions_user_status_idx
  on public.bank_transactions (user_id, status, date desc);

-- ----------------------------------------------------------------------------
-- RLS and grants
-- ----------------------------------------------------------------------------
alter table public.bank_connections        enable row level security;
alter table public.bank_connection_secrets enable row level security;
alter table public.bank_accounts           enable row level security;
alter table public.bank_transactions       enable row level security;

drop policy if exists "select own rows" on public.bank_connections;
create policy "select own rows" on public.bank_connections
  for select using (auth.uid() = user_id);

drop policy if exists "select own rows" on public.bank_accounts;
create policy "select own rows" on public.bank_accounts
  for select using (auth.uid() = user_id);

drop policy if exists "select own rows" on public.bank_transactions;
create policy "select own rows" on public.bank_transactions
  for select using (auth.uid() = user_id);

revoke all on public.bank_connections, public.bank_connection_secrets,
  public.bank_accounts, public.bank_transactions from anon, authenticated;
grant select on public.bank_connections, public.bank_accounts,
  public.bank_transactions to authenticated;
grant all on public.bank_connections, public.bank_connection_secrets,
  public.bank_accounts, public.bank_transactions to service_role;
-- The Edge Functions check profiles.role. Explicit because Supabase no longer
-- grants new tables to service_role automatically.
grant select on public.profiles to service_role;

-- ----------------------------------------------------------------------------
-- Verification:
--   select tablename, rowsecurity from pg_tables
--   where schemaname = 'public' and tablename like 'bank_%';
--   -- rowsecurity must be true for all four
--   select grantee, privilege_type from information_schema.role_table_grants
--   where table_name = 'bank_connection_secrets'
--     and grantee in ('anon', 'authenticated');
--   -- must return no rows
-- ----------------------------------------------------------------------------
