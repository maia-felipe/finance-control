import type { BankAccount, BankTransaction, Category, Transaction } from '../types'

/** What the review screen proposes for a row. Nothing happens until the user confirms. */
export type BankSuggestion =
  | { kind: 'import'; categoryId?: string }
  /** Already typed in by hand, or posted by the recurring engine. */
  | { kind: 'link'; transactionId: string }
  /** Money moved between the user's own accounts: neither income nor expense. */
  | { kind: 'ignore' }
  | { kind: 'decide'; reason: 'transfer' | 'unmatched_card_payment' | 'no_currency' }

const CARD_PAYMENT = 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT'
const TRANSFER = /^(TRANSFER_|LOAN_DISBURSEMENTS_)/

const PAIR_WINDOW_DAYS = 5
const DUPLICATE_WINDOW_DAYS = 3

const daysApart = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000

const typeOf = (row: BankTransaction) => (row.direction === 'out' ? 'expense' : 'income')

const looksLikeTransfer = (row: BankTransaction) =>
  row.plaidCategory === CARD_PAYMENT || TRANSFER.test(row.plaidCategory ?? '')

/** Matches each item at most once, closest dates first. */
function matchClosest<A extends { id: string; date: string }, B extends { id: string; date: string }>(
  as: A[], bs: B[], windowDays: number, fits: (a: A, b: B) => boolean,
): Map<string, string> {
  const candidates = as.flatMap(a => bs
    .filter(b => fits(a, b) && daysApart(a.date, b.date) <= windowDays)
    .map(b => ({ a: a.id, b: b.id, days: daysApart(a.date, b.date) })))
    .sort((x, y) => x.days - y.days)
  const matches = new Map<string, string>()
  const taken = new Set<string>()
  for (const { a, b } of candidates) {
    if (matches.has(a) || taken.has(b)) continue
    matches.set(a, b)
    taken.add(b)
  }
  return matches
}

/** Ids of rows whose other half is visible in another linked account. */
function findOwnTransfers(rows: BankTransaction[]): Set<string> {
  const undecided = rows.filter(r => r.status !== 'imported')
  const pairs = matchClosest(
    undecided.filter(r => r.direction === 'out'),
    undecided.filter(r => r.direction === 'in'),
    PAIR_WINDOW_DAYS,
    // Equal amounts alone could be a purchase and an unrelated refund.
    (out, into) => out.accountId !== into.accountId && out.amount === into.amount
      && out.currency === into.currency && (looksLikeTransfer(out) || looksLikeTransfer(into)),
  )
  return new Set([...pairs.keys(), ...pairs.values()])
}

function lastCategoryFor(row: BankTransaction, transactions: Transaction[], categories: Category[]) {
  const type = typeOf(row)
  const name = row.description.toLowerCase()
  const previous = transactions
    .filter(t => t.type === type && t.description.toLowerCase() === name)
    .reduce<Transaction | undefined>((a, b) => (a && a.date >= b.date ? a : b), undefined)
  return categories.find(c => c.id === previous?.categoryId && (c.type === type || c.type === 'both'))?.id
}

/** `rows` must hold every bank row, decided or not: pairs and links depend on them. */
export function suggestDecisions(
  rows: BankTransaction[],
  accounts: BankAccount[],
  transactions: Transaction[],
  categories: Category[],
): Map<string, BankSuggestion> {
  const waiting = rows.filter(r => r.status === 'review' && !r.pending)
  const accountTypes = new Map(accounts.map(a => [a.id, a.type]))
  const onLoan = (row: BankTransaction) => accountTypes.get(row.accountId) === 'loan'
  const ownTransfers = findOwnTransfers(rows.filter(r => !onLoan(r)))
  const alreadyLinked = new Set(rows.map(r => r.transactionId))
  // The money that counts is on another row: the card's purchases, or the payment
  // that left checking, which already covers the loan's interest.
  const countedElsewhere = (row: BankTransaction) => onLoan(row) || row.direction === 'in'
    && (row.plaidCategory === CARD_PAYMENT || (looksLikeTransfer(row) && accountTypes.get(row.accountId) === 'credit'))
  const duplicates = matchClosest(
    waiting.filter(r => !ownTransfers.has(r.id) && !countedElsewhere(r)),
    transactions.filter(t => !alreadyLinked.has(t.id)),
    DUPLICATE_WINDOW_DAYS,
    (row, t) => t.type === typeOf(row) && t.amount === row.amount && t.currency === row.currency,
  )

  const suggest = (row: BankTransaction): BankSuggestion => {
    if (!row.currency) return { kind: 'decide', reason: 'no_currency' }
    if (ownTransfers.has(row.id) || countedElsewhere(row)) return { kind: 'ignore' }
    const transactionId = duplicates.get(row.id)
    if (transactionId) return { kind: 'link', transactionId }
    // Paid to a card that is not linked, so its purchases may not be here.
    if (row.plaidCategory === CARD_PAYMENT) return { kind: 'decide', reason: 'unmatched_card_payment' }
    if (looksLikeTransfer(row)) return { kind: 'decide', reason: 'transfer' }
    return { kind: 'import', categoryId: lastCategoryFor(row, transactions, categories) }
  }

  return new Map(waiting.map(row => [row.id, suggest(row)]))
}
