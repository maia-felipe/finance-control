-- ============================================================================
-- Bank sync (Plaid): the only two ways to write bank rows
-- ============================================================================
-- Run manually in the Supabase SQL Editor, AFTER bank_sync.sql. Then run
-- bank_sync_check.sql, which verifies both functions and rolls back.
--
-- Life of a row in bank_transactions:
--
--   review --import/link--> imported --bank edits it--> bank_change = modified
--      |                        |                        accept | keep
--      |                        +------bank drops it--> bank_change = removed
--      +--ignore--> ignored                              accept | keep
--      +<-restore--+
-- ============================================================================

-- ----------------------------------------------------------------------------
-- apply_bank_sync: called by the plaid-sync Edge Function only
-- ----------------------------------------------------------------------------
-- Saves one complete Plaid update and its cursor in a single transaction.
-- Returns false, changing nothing, when the stored cursor is no longer the one
-- the update was fetched from: another sync got there first, or the bank was
-- disconnected meanwhile.
create or replace function public.apply_bank_sync(
  p_connection_id      uuid,
  p_expected_cursor    text,
  p_next_cursor        text,
  p_bank_data_as_of    timestamptz,
  p_consent_expires_at timestamptz,
  p_accounts           jsonb,
  p_upserts            jsonb,
  p_removed            text[]
) returns boolean
language plpgsql
set search_path = ''
as $$
declare
  v_connection public.bank_connections;
  v_old        record;
begin
  perform 1 from public.bank_connection_secrets
  where connection_id = p_connection_id and cursor is not distinct from p_expected_cursor
  for update;
  if not found then
    return false;
  end if;

  select * into strict v_connection
  from public.bank_connections where id = p_connection_id;

  insert into public.bank_accounts (id, user_id, connection_id, name, mask, type)
  select a.id, v_connection.user_id, p_connection_id, a.name, a.mask, a.type
  from jsonb_to_recordset(p_accounts)
    as a(id text, name text, mask text, type text)
  on conflict (id) do update set
    name = excluded.name, mask = excluded.mask, type = excluded.type;

  -- The user's decision (status, transaction_id) is never touched here.
  insert into public.bank_transactions as b (
    id, user_id, account_id, date, amount, direction, currency,
    name, merchant_name, plaid_category, pending
  )
  select t.id, v_connection.user_id, t.account_id, t.date, t.amount, t.direction, t.currency,
         t.name, t.merchant_name, t.plaid_category, t.pending
  from jsonb_to_recordset(p_upserts) as t(
    id text, account_id text, date date, amount numeric(14, 2), direction text, currency text,
    name text, merchant_name text, plaid_category text, pending boolean
  )
  where t.date >= v_connection.import_from
     or exists (select 1 from public.bank_transactions e where e.id = t.id)
  on conflict (id) do update set
    account_id = excluded.account_id, date = excluded.date, amount = excluded.amount,
    direction = excluded.direction, currency = excluded.currency, name = excluded.name,
    merchant_name = excluded.merchant_name, plaid_category = excluded.plaid_category,
    pending = excluded.pending,
    bank_change = case
      when b.transaction_id is not null
        and (b.date, b.amount, b.direction, b.currency)
          is distinct from (excluded.date, excluded.amount, excluded.direction, excluded.currency) then 'modified'
      when b.bank_change = 'removed' then null
      else b.bank_change
    end;

  -- A new connection gets new ids, so rows ignored on a disconnected one are
  -- recognised by what the bank says about them. One old row covers one new row.
  for v_old in
    select o.id, o.date, o.amount, o.direction, o.currency, o.name, a.mask, a.type
    from public.bank_transactions o
    join public.bank_accounts a on a.id = o.account_id
    join public.bank_connections c on c.id = a.connection_id
    where c.user_id = v_connection.user_id and c.institution_id = v_connection.institution_id
      and c.status = 'disconnected' and o.status = 'ignored'
  loop
    update public.bank_transactions set status = 'ignored'
    where id = (
      select n.id
      from public.bank_transactions n
      join public.bank_accounts a on a.id = n.account_id
      where a.connection_id = p_connection_id and n.status = 'review' and not n.pending
        and a.mask is not distinct from v_old.mask and a.type = v_old.type
        and (n.date, n.amount, n.direction, n.name) = (v_old.date, v_old.amount, v_old.direction, v_old.name)
        and n.currency is not distinct from v_old.currency
      limit 1
    );
    if found then
      delete from public.bank_transactions where id = v_old.id;
    end if;
  end loop;

  update public.bank_transactions set bank_change = 'removed'
  where id = any (p_removed) and user_id = v_connection.user_id and transaction_id is not null;

  delete from public.bank_transactions
  where id = any (p_removed) and user_id = v_connection.user_id and transaction_id is null;

  update public.bank_connection_secrets set cursor = nullif(p_next_cursor, '')
  where connection_id = p_connection_id;

  update public.bank_connections set
    status = 'active',
    bank_data_as_of = p_bank_data_as_of, consent_expires_at = p_consent_expires_at
  where id = p_connection_id;

  return true;
end;
$$;

-- Postgres lets every role execute a new function unless told otherwise.
revoke execute on function public.apply_bank_sync(uuid, text, text, timestamptz, timestamptz, jsonb, jsonb, text[])
  from public, anon, authenticated;
grant execute on function public.apply_bank_sync(uuid, text, text, timestamptz, timestamptz, jsonb, jsonb, text[])
  to service_role;

-- ----------------------------------------------------------------------------
-- decide_bank_transactions: called by the browser
-- ----------------------------------------------------------------------------
-- p_items is an array of:
--   { "id", "action": "import", "categoryId" }
--   { "id", "action": "link", "transactionId" }   already in the app: no new row
--   { "id", "action": "ignore" | "restore" | "accept" | "keep" }
--
-- An action that does not fit the row's current state is skipped, so sending
-- the same request twice imports once. Bad input fails the whole batch.
--
-- SECURITY DEFINER because the browser has no write access to bank rows, so
-- every statement filters by the caller's id itself.
create or replace function public.decide_bank_transactions(p_items jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user   uuid := auth.uid();
  v_item   jsonb;
  v_action text;
  v_row    public.bank_transactions;
  v_type   text;
  v_tx_id  text;
begin
  if v_user is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  for v_item in select * from jsonb_array_elements(p_items) loop
    v_action := v_item ->> 'action';

    select * into v_row from public.bank_transactions
    where id = v_item ->> 'id' and user_id = v_user
    for update;
    continue when not found;

    v_type := case v_row.direction when 'out' then 'expense' else 'income' end;

    if v_action in ('import', 'link', 'ignore') then
      continue when v_row.status <> 'review' or v_row.pending;

      if v_action = 'ignore' then
        update public.bank_transactions set status = 'ignored' where id = v_row.id;
        continue;
      end if;

      if v_action = 'import' then
        if v_row.currency is null then
          raise exception 'bank transaction % has no ISO currency', v_row.id;
        end if;
        perform 1 from public.categories
        where id = v_item ->> 'categoryId' and user_id = v_user and type in (v_type, 'both');
        if not found then
          raise exception 'invalid category for bank transaction %', v_row.id;
        end if;

        v_tx_id := 'bank_' || v_row.id;
        insert into public.transactions
          (id, user_id, date, amount, currency, type, category_id, description, recurring)
        values
          (v_tx_id, v_user, v_row.date, v_row.amount, v_row.currency, v_type,
           v_item ->> 'categoryId', coalesce(v_row.merchant_name, v_row.name), false);
      else
        select id into v_tx_id from public.transactions
        where id = v_item ->> 'transactionId' and user_id = v_user and type = v_type;
        if not found then
          raise exception 'invalid transaction to link to bank transaction %', v_row.id;
        end if;
      end if;

      update public.bank_transactions
      set status = 'imported', transaction_id = v_tx_id where id = v_row.id;

    elsif v_action = 'restore' then
      update public.bank_transactions set status = 'review'
      where id = v_row.id and status = 'ignored';

    elsif v_action = 'keep' then
      update public.bank_transactions set bank_change = null where id = v_row.id;

    elsif v_action = 'accept' then
      if v_row.bank_change = 'modified' then
        update public.transactions
        set date = v_row.date, amount = v_row.amount, type = v_type,
            currency = coalesce(v_row.currency, currency)
        where id = v_row.transaction_id and user_id = v_user;
        update public.bank_transactions set bank_change = null where id = v_row.id;
      elsif v_row.bank_change = 'removed' then
        -- Only what this row created. A linked entry was the user's already.
        delete from public.transactions
        where id = v_row.transaction_id and id = 'bank_' || v_row.id and user_id = v_user;
        delete from public.bank_transactions where id = v_row.id;
      end if;

    else
      raise exception 'unknown action %', v_action;
    end if;
  end loop;
end;
$$;

revoke execute on function public.decide_bank_transactions(jsonb) from public, anon;
grant execute on function public.decide_bank_transactions(jsonb) to authenticated;
