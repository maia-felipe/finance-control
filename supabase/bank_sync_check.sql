-- ============================================================================
-- Bank sync (Plaid): check script
-- ============================================================================
-- Run manually in the Supabase SQL Editor, AFTER bank_sync_functions.sql.
-- Creates two throwaway users, runs the scenarios below and rolls everything
-- back. It ends with "bank sync checks passed", or stops at the first failure.
-- ============================================================================

begin;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-00000000000a', 'bank-check-a@example.test'),
  ('00000000-0000-0000-0000-00000000000b', 'bank-check-b@example.test');

insert into public.categories (id, user_id, name, type, color) values
  ('chk_food',   '00000000-0000-0000-0000-00000000000a', 'Food',   'expense', '#000000'),
  ('chk_salary', '00000000-0000-0000-0000-00000000000a', 'Salary', 'income',  '#000000');

insert into public.transactions (id, user_id, date, amount, currency, type, category_id) values
  ('chk_manual', '00000000-0000-0000-0000-00000000000a', '2026-12-03', 30, 'USD', 'expense', 'chk_food');

insert into public.bank_connections (id, user_id, institution_id, institution_name, import_from) values
  ('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-00000000000a',
   'ins_check', 'Check Bank', '2026-12-01');
insert into public.bank_connection_secrets (connection_id, item_id, access_token) values
  ('00000000-0000-0000-0000-0000000000c1', 'chk_item', 'chk_token');

create function pg_temp.bank_row(p_id text, p_date text, p_amount numeric, p_extra jsonb default '{}')
returns jsonb language sql as $$
  select jsonb_build_object(
    'id', p_id, 'account_id', 'chk_acc', 'date', p_date, 'amount', p_amount,
    'direction', 'out', 'currency', 'USD', 'name', p_id, 'pending', false) || p_extra
$$;

create function pg_temp.sync(p_from text, p_to text, p_upserts jsonb, p_removed text[] default '{}')
returns boolean language sql as $$
  select public.apply_bank_sync(
    '00000000-0000-0000-0000-0000000000c1', p_from, p_to, now(), null,
    '[{"id":"chk_acc","name":"Checking","mask":"0000","type":"depository"}]',
    p_upserts, p_removed)
$$;

create function pg_temp.act_as(p_user text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true)
$$;

do $$
declare
  v_first jsonb := jsonb_build_array(
    pg_temp.bank_row('t_old',     '2026-11-30', 10),
    pg_temp.bank_row('t_coffee',  '2026-12-02', 5),
    pg_temp.bank_row('t_manual',  '2026-12-03', 30),
    pg_temp.bank_row('t_payment', '2026-12-04', 200),
    pg_temp.bank_row('t_pending', '2026-12-05', 40, '{"pending": true}'),
    pg_temp.bank_row('t_salary',  '2026-12-05', 900, '{"direction": "in"}'));
  v_failed boolean;
begin
  -- First sync, then the same update delivered again
  assert pg_temp.sync(null, 'c1', v_first), 'first sync applies';
  assert (select count(*) from public.bank_transactions where account_id = 'chk_acc') = 5,
    'rows before import_from are not staged';
  assert not pg_temp.sync(null, 'c1', v_first), 'a stale cursor is refused';
  assert pg_temp.sync('c1', 'c2', v_first), 'replaying the same rows applies';
  assert (select count(*) from public.bank_transactions where account_id = 'chk_acc') = 5,
    'replaying creates no duplicates';

  -- Another user can neither decide on nor see these rows
  perform pg_temp.act_as('00000000-0000-0000-0000-00000000000b');
  perform public.decide_bank_transactions(
    '[{"id":"t_coffee","action":"import","categoryId":"chk_food"}]');
  assert (select status from public.bank_transactions where id = 't_coffee') = 'review',
    'another user cannot decide';

  -- Decisions, sent twice as a double click would
  perform pg_temp.act_as('00000000-0000-0000-0000-00000000000a');
  for i in 1..2 loop
    perform public.decide_bank_transactions('[
      {"id":"t_coffee","action":"import","categoryId":"chk_food"},
      {"id":"t_salary","action":"import","categoryId":"chk_salary"},
      {"id":"t_manual","action":"link","transactionId":"chk_manual"},
      {"id":"t_payment","action":"ignore"},
      {"id":"t_pending","action":"import","categoryId":"chk_food"}]');
  end loop;
  assert (select count(*) from public.transactions
          where user_id = '00000000-0000-0000-0000-00000000000a') = 3,
    'coffee and salary imported once, manual linked, payment and pending left out';
  assert (select type from public.transactions where id = 'bank_t_salary') = 'income',
    'money in is income';
  assert (select status from public.bank_transactions where id = 't_pending') = 'review',
    'a pending row cannot be imported';

  v_failed := false;
  begin
    perform public.decide_bank_transactions(
      '[{"id":"t_payment","action":"restore"},{"id":"t_payment","action":"import","categoryId":"chk_salary"}]');
  exception when others then v_failed := true;
  end;
  assert v_failed, 'an income category is refused for an expense';
  assert (select status from public.bank_transactions where id = 't_payment') = 'ignored',
    'a refused batch changes nothing';

  -- Pending posts under a new id with a tip, coffee is corrected by the bank
  assert pg_temp.sync('c2', 'c3', jsonb_build_array(
    pg_temp.bank_row('t_posted', '2026-12-05', 48),
    pg_temp.bank_row('t_coffee', '2026-12-02', 6)), array['t_pending']), 'third sync applies';
  assert not exists (select 1 from public.bank_transactions where id = 't_pending'),
    'the pending row is gone';
  assert (select status from public.bank_transactions where id = 't_posted') = 'review',
    'the posted row waits for review';
  assert (select amount from public.transactions where id = 'bank_t_coffee') = 5,
    'a bank change never edits an imported transaction by itself';
  assert (select bank_change from public.bank_transactions where id = 't_coffee') = 'modified',
    'the change is flagged';
  perform public.decide_bank_transactions('[{"id":"t_coffee","action":"accept"}]');
  assert (select amount from public.transactions where id = 'bank_t_coffee') = 6,
    'accepting applies the new amount';

  -- The bank corrects the direction
  assert pg_temp.sync('c3', 'c3b', jsonb_build_array(
    pg_temp.bank_row('t_coffee', '2026-12-02', 6, '{"direction": "in"}'))), 'direction sync applies';
  assert (select bank_change from public.bank_transactions where id = 't_coffee') = 'modified',
    'a changed direction is flagged';
  perform public.decide_bank_transactions('[{"id":"t_coffee","action":"accept"}]');
  assert (select type from public.transactions where id = 'bank_t_coffee') = 'income',
    'accepting applies the new direction';

  -- Withdrawn by the bank: kept until the user accepts
  assert pg_temp.sync('c3b', 'c4', '[]', array['t_coffee', 't_payment']), 'fourth sync applies';
  assert exists (select 1 from public.transactions where id = 'bank_t_coffee'),
    'a removal never deletes an imported transaction by itself';
  assert not exists (select 1 from public.bank_transactions where id = 't_payment'),
    'an ignored row the bank removed is gone';
  perform public.decide_bank_transactions('[{"id":"t_coffee","action":"accept"}]');
  assert not exists (select 1 from public.transactions where id = 'bank_t_coffee'),
    'accepting deletes it';

  -- A linked entry outlives the bank row
  assert pg_temp.sync('c4', 'c4b', '[]', array['t_manual']), 'linked removal sync applies';
  perform public.decide_bank_transactions('[{"id":"t_manual","action":"accept"}]');
  assert exists (select 1 from public.transactions where id = 'chk_manual'),
    'accepting a removal keeps a linked transaction';
  assert not exists (select 1 from public.bank_transactions where id = 't_manual'),
    'and forgets the bank row';

  -- An imported transaction the user deletes does not come back
  delete from public.transactions where id = 'bank_t_salary';
  assert pg_temp.sync('c4b', 'c5', jsonb_build_array(
    pg_temp.bank_row('t_salary', '2026-12-05', 900, '{"direction": "in"}'))), 'fifth sync applies';
  assert (select status from public.bank_transactions where id = 't_salary') = 'imported',
    'it does not return to review';

  -- Reconnecting the same bank: new ids, one of two identical rows was ignored
  assert pg_temp.sync('c5', 'c6', jsonb_build_array(pg_temp.bank_row('t_fee', '2026-12-06', 7))),
    'sixth sync applies';
  perform public.decide_bank_transactions('[{"id":"t_fee","action":"ignore"}]');
  update public.bank_connections set status = 'disconnected'
  where id = '00000000-0000-0000-0000-0000000000c1';
  insert into public.bank_connections (id, user_id, institution_id, institution_name, import_from) values
    ('00000000-0000-0000-0000-0000000000c2', '00000000-0000-0000-0000-00000000000a',
     'ins_check', 'Check Bank', '2026-12-01');
  insert into public.bank_connection_secrets (connection_id, item_id, access_token) values
    ('00000000-0000-0000-0000-0000000000c2', 'chk_item2', 'chk_token2');
  assert public.apply_bank_sync(
    '00000000-0000-0000-0000-0000000000c2', null, 'd1', now(), null,
    '[{"id":"chk_acc2","name":"Checking","mask":"0000","type":"depository"}]',
    jsonb_build_array(
      pg_temp.bank_row('n_fee1', '2026-12-06', 7, '{"account_id": "chk_acc2", "name": "t_fee"}'),
      pg_temp.bank_row('n_fee2', '2026-12-06', 7, '{"account_id": "chk_acc2", "name": "t_fee"}')),
    '{}'), 'reconnect sync applies';
  assert (select count(*) from public.bank_transactions
          where id in ('n_fee1', 'n_fee2') and status = 'ignored') = 1,
    'one ignored row covers one new row';
  assert not exists (select 1 from public.bank_transactions where id = 't_fee'),
    'the old copy is gone';
end $$;

-- What the browser's role can reach
do $$
declare
  v_denied boolean;
begin
  perform pg_temp.act_as('00000000-0000-0000-0000-00000000000b');
  set local role authenticated;

  assert (select count(*) from public.bank_transactions) = 0, 'RLS hides other users'' rows';

  v_denied := false;
  begin
    perform 1 from public.bank_connection_secrets;
  exception when insufficient_privilege then v_denied := true;
  end;
  assert v_denied, 'the browser cannot read access tokens';

  v_denied := false;
  begin
    perform public.apply_bank_sync(null, null, null, null, null, '[]', '[]', '{}');
  exception when insufficient_privilege then v_denied := true;
  end;
  assert v_denied, 'the browser cannot call apply_bank_sync';

  perform pg_temp.act_as('00000000-0000-0000-0000-00000000000a');
  assert (select count(*) from public.bank_transactions) > 0, 'the owner sees their own rows';

  v_denied := false;
  begin
    update public.bank_transactions set status = 'imported';
  exception when insufficient_privilege then v_denied := true;
  end;
  assert v_denied, 'the browser cannot write bank rows';

  reset role;
end $$;

rollback;

select 'bank sync checks passed' as result;
