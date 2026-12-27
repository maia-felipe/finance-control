import assert from 'node:assert/strict'
import { test } from 'node:test'
import { collectUpdate, PlaidError } from '../supabase/functions/_shared/bankSync.ts'
import type { PlaidTransaction, SyncPage } from '../supabase/functions/_shared/bankSync.ts'

const tx = (id: string, over: Partial<PlaidTransaction> = {}): PlaidTransaction => ({
  transaction_id: id, account_id: 'acc', amount: 10, iso_currency_code: 'USD',
  date: '2026-12-10', authorized_date: null, name: id, merchant_name: null,
  pending: false, personal_finance_category: null, ...over,
})

const page = (over: Partial<SyncPage>): SyncPage => ({
  accounts: [{ account_id: 'acc', name: 'Checking', mask: '0000', type: 'depository' }],
  added: [], modified: [], removed: [], next_cursor: 'end', has_more: false,
  transactions_update_status: 'HISTORICAL_UPDATE_COMPLETE', ...over,
})

test('joins every page and returns the last cursor', async () => {
  const pages: Record<string, SyncPage> = {
    start: page({ added: [tx('a')], next_cursor: 'p2', has_more: true }),
    p2: page({ added: [tx('b')], removed: [{ transaction_id: 'old' }], next_cursor: 'p3' }),
  }
  const update = await collectUpdate(async c => pages[c ?? ''], 'start')
  assert.deepEqual(update.upserts.map(r => r.id), ['a', 'b'])
  assert.deepEqual(update.removed, ['old'])
  assert.equal(update.nextCursor, 'p3')
  assert.equal(update.accounts.length, 1)
})

test('a change midway restarts from the first cursor without keeping partial rows', async () => {
  const asked: (string | null)[] = []
  const update = await collectUpdate(async c => {
    asked.push(c)
    if (asked.length === 1) return page({ added: [tx('gone')], next_cursor: 'p2', has_more: true })
    if (asked.length === 2) throw new PlaidError('TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION', '')
    return page({ added: [tx('a')] })
  }, 'start')
  assert.deepEqual(asked, ['start', 'p2', 'start'])
  assert.deepEqual(update.upserts.map(r => r.id), ['a'])
})

test('other Plaid errors are not retried', async () => {
  let calls = 0
  await assert.rejects(
    collectUpdate(async () => { calls++; throw new PlaidError('ITEM_LOGIN_REQUIRED', '') }, null),
    { code: 'ITEM_LOGIN_REQUIRED' },
  )
  assert.equal(calls, 1)
})

test('a row added and then modified in one update appears once, with the last values', async () => {
  const update = await collectUpdate(async () => page({
    added: [tx('a', { amount: 40 })], modified: [tx('a', { amount: 48 })],
  }), null)
  assert.deepEqual(update.upserts.map(r => [r.id, r.amount]), [['a', 48]])
})

test('maps sign, purchase date and currency', async () => {
  const update = await collectUpdate(async () => page({
    added: [
      tx('purchase', { amount: 12.5, authorized_date: '2026-12-08' }),
      tx('deposit', { amount: -900 }),
      tx('points', { iso_currency_code: null }),
    ],
  }), null)
  assert.deepEqual(update.upserts.map(r => [r.id, r.direction, r.amount, r.date, r.currency]), [
    ['purchase', 'out', 12.5, '2026-12-08', 'USD'],
    ['deposit', 'in', 900, '2026-12-10', 'USD'],
    ['points', 'out', 10, '2026-12-10', null],
  ])
})

test('an amount that ends at zero removes the row, and one that starts at zero does not', async () => {
  const update = await collectUpdate(async () => page({
    added: [tx('voided', { amount: 5 }), tx('priced later', { amount: 0 })],
    modified: [tx('voided', { amount: 0 }), tx('priced later', { amount: 7 })],
  }), null)
  assert.deepEqual(update.upserts.map(r => [r.id, r.amount]), [['priced later', 7]])
  assert.deepEqual(update.removed, ['voided'])
})

test('reports when the bank history is still loading', async () => {
  const update = await collectUpdate(async () => page({ transactions_update_status: 'NOT_READY', next_cursor: '' }), null)
  assert.equal(update.complete, false)
})
