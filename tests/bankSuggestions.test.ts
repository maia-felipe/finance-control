import assert from 'node:assert/strict'
import { test } from 'node:test'
import { suggestDecisions } from '../src/lib/bankSuggestions.ts'
import type { BankAccount, BankTransaction, Category, Transaction } from '../src/types/index.ts'

const accounts: BankAccount[] = [
  { id: 'checking', connectionId: 'c', name: 'Checking', type: 'depository' },
  { id: 'savings', connectionId: 'c', name: 'Savings', type: 'depository' },
  { id: 'card', connectionId: 'c', name: 'Card', type: 'credit' },
  { id: 'mortgage', connectionId: 'c', name: 'Mortgage', type: 'loan' },
]
const categories: Category[] = [
  { id: 'food', name: 'Food', type: 'expense', color: '#000' },
  { id: 'salary', name: 'Salary', type: 'income', color: '#000' },
]
const row = (id: string, over: Partial<BankTransaction> = {}): BankTransaction => ({
  id, accountId: 'checking', date: '2026-12-10', amount: 100, direction: 'out', currency: 'USD',
  description: id, pending: false, status: 'review', ...over,
})
const typed = (id: string, over: Partial<Transaction> = {}): Transaction => ({
  id, date: '2026-12-10', amount: 100, currency: 'USD', type: 'expense', categoryId: 'food',
  description: id, recurring: false, ...over,
})
const suggest = (rows: BankTransaction[], transactions: Transaction[] = []) =>
  Object.fromEntries(suggestDecisions(rows, accounts, transactions, categories))

const PAYMENT = 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT'

test('a card purchase is an expense and paying the card is not', () => {
  assert.deepEqual(suggest([
    row('groceries', { accountId: 'card' }),
    row('pay card', { plaidCategory: PAYMENT, date: '2026-12-20' }),
    row('payment received', { accountId: 'card', direction: 'in', plaidCategory: PAYMENT, date: '2026-12-22' }),
  ]), {
    groceries: { kind: 'import', categoryId: undefined },
    'pay card': { kind: 'ignore' },
    'payment received': { kind: 'ignore' },
  })
})

test('paying a card that is not linked is left to the user', () => {
  assert.deepEqual(suggest([row('amex', { plaidCategory: PAYMENT })]),
    { amex: { kind: 'decide', reason: 'unmatched_card_payment' } })
})

test('a payment received by a card never takes the place of real income', () => {
  assert.deepEqual(suggest([
    row('payment received', { accountId: 'card', direction: 'in', plaidCategory: PAYMENT }),
    row('paycheck', { direction: 'in' }),
  ], [typed('salary', { type: 'income', categoryId: 'salary' })]), {
    'payment received': { kind: 'ignore' },
    paycheck: { kind: 'link', transactionId: 'salary' },
  })
})

test('a loan counts once, as the payment that left checking', () => {
  assert.deepEqual(suggest([
    row('mortgage payment', { plaidCategory: 'LOAN_PAYMENTS_MORTGAGE_PAYMENT' }),
    row('payment received', { accountId: 'mortgage', direction: 'in' }),
    row('interest charged', { accountId: 'mortgage', amount: 44 }),
  ], [typed('unrelated', { amount: 44 })]), {
    'mortgage payment': { kind: 'import', categoryId: undefined },
    'payment received': { kind: 'ignore' },
    'interest charged': { kind: 'ignore' },
  })
  assert.deepEqual(suggest([
    row('sent', { plaidCategory: 'TRANSFER_OUT_ACCOUNT_TRANSFER' }),
    row('received', { accountId: 'mortgage', direction: 'in' }),
  ]).sent, { kind: 'decide', reason: 'transfer' })
})

test('a transfer between linked accounts is not counted, even if one side was decided or is pending', () => {
  const out = row('to savings', { plaidCategory: 'TRANSFER_OUT_SAVINGS' })
  const into = row('from checking', { accountId: 'savings', direction: 'in', date: '2026-12-12' })
  assert.deepEqual(suggest([out, into]), { 'to savings': { kind: 'ignore' }, 'from checking': { kind: 'ignore' } })
  assert.deepEqual(suggest([out, { ...into, status: 'ignored' }]), { 'to savings': { kind: 'ignore' } })
  assert.deepEqual(suggest([out, { ...into, pending: true }]), { 'to savings': { kind: 'ignore' } })
})

test('a transfer to someone else is left to the user', () => {
  assert.deepEqual(suggest([row('zelle rent', { plaidCategory: 'TRANSFER_OUT_TRANSFER_OUT_FROM_APPS' })]),
    { 'zelle rent': { kind: 'decide', reason: 'transfer' } })
})

test('a purchase and an unrelated refund of the same amount are not a transfer', () => {
  assert.deepEqual(suggest([row('shop'), row('refund', { accountId: 'card', direction: 'in' })]), {
    shop: { kind: 'import', categoryId: undefined }, refund: { kind: 'import', categoryId: undefined },
  })
})

test('one incoming transfer explains only one outgoing', () => {
  const result = suggest([
    row('near', { plaidCategory: 'TRANSFER_OUT_SAVINGS', date: '2026-12-10' }),
    row('far', { plaidCategory: 'TRANSFER_OUT_SAVINGS', date: '2026-12-07' }),
    row('arrived', { accountId: 'savings', direction: 'in', date: '2026-12-10' }),
  ])
  assert.deepEqual([result.near.kind, result.far.kind], ['ignore', 'decide'])
})

test('suggests linking to a transaction typed by hand, within 3 days and only once', () => {
  assert.deepEqual(suggest([row('rent'), row('rent again')], [typed('manual', { date: '2026-12-13' })]), {
    rent: { kind: 'link', transactionId: 'manual' },
    'rent again': { kind: 'import', categoryId: undefined },
  })
  for (const over of [{ date: '2026-12-14' }, { amount: 101 }, { currency: 'BRL' }, { type: 'income' as const }]) {
    assert.equal(suggest([row('rent')], [typed('manual', over)]).rent.kind, 'import')
  }
})

test('two real purchases of the same amount are not taken for duplicates', () => {
  const imported = row('coffee 1', { status: 'imported', transactionId: 'bank_1' })
  assert.equal(suggest([imported, row('coffee 2')], [typed('bank_1')])['coffee 2'].kind, 'import')
})

test('reuses the latest category for the same merchant', () => {
  const history = [
    typed('old', { description: 'Trader Joe', categoryId: 'gone', date: '2026-10-01', amount: 1 }),
    typed('new', { description: 'TRADER JOE', categoryId: 'food', date: '2026-11-01', amount: 1 }),
  ]
  assert.deepEqual(suggest([row('t', { description: 'Trader Joe' })], history), { t: { kind: 'import', categoryId: 'food' } })
  assert.deepEqual(suggest([row('t', { description: 'Trader Joe', direction: 'in' })], history),
    { t: { kind: 'import', categoryId: undefined } })
})

test('pending rows get no suggestion and unknown currencies cannot be imported', () => {
  assert.deepEqual(suggest([row('hold', { pending: true }), row('points', { currency: undefined })]),
    { points: { kind: 'decide', reason: 'no_currency' } })
})
