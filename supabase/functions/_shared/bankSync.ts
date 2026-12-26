// Turns Plaid's paginated /transactions/sync into one update that
// apply_bank_sync can save. No Deno or network code, so Node can test it.

export interface PlaidTransaction {
  transaction_id: string
  account_id: string
  /** Positive when money leaves the account, on cards too. */
  amount: number
  iso_currency_code: string | null
  date: string
  authorized_date: string | null
  name: string
  merchant_name: string | null
  pending: boolean
  personal_finance_category: { detailed: string | null } | null
}

export interface PlaidAccount {
  account_id: string
  name: string
  mask: string | null
  type: string
}

export interface SyncPage {
  accounts: PlaidAccount[]
  added: PlaidTransaction[]
  modified: PlaidTransaction[]
  removed: { transaction_id: string }[]
  next_cursor: string
  has_more: boolean
  transactions_update_status: string
}

/** One bank_transactions row, without the columns that hold the user's decision. */
export interface BankRow {
  id: string
  account_id: string
  date: string
  amount: number
  direction: 'in' | 'out'
  currency: string | null
  name: string
  merchant_name: string | null
  plaid_category: string | null
  pending: boolean
}

export interface BankUpdate {
  accounts: { id: string; name: string; mask: string | null; type: string }[]
  upserts: BankRow[]
  removed: string[]
  nextCursor: string
  /** False while Plaid is still loading the account's history. */
  complete: boolean
}

export class PlaidError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

const MAX_RESTARTS = 3

function toBankRow(tx: PlaidTransaction): BankRow {
  return {
    id: tx.transaction_id,
    account_id: tx.account_id,
    date: tx.authorized_date ?? tx.date,
    amount: Math.abs(tx.amount),
    direction: tx.amount > 0 ? 'out' : 'in',
    currency: tx.iso_currency_code,
    name: tx.name,
    merchant_name: tx.merchant_name,
    plaid_category: tx.personal_finance_category?.detailed ?? null,
    pending: tx.pending,
  }
}

async function collectOnce(
  fetchPage: (cursor: string | null) => Promise<SyncPage>,
  startCursor: string | null,
): Promise<BankUpdate> {
  const accounts = new Map<string, BankUpdate['accounts'][number]>()
  // Keyed by id: a row can be added and then modified within the same update.
  const upserts = new Map<string, BankRow>()
  const removed: string[] = []
  let cursor = startCursor
  let page: SyncPage
  do {
    page = await fetchPage(cursor)
    for (const a of page.accounts) {
      accounts.set(a.account_id, {
        id: a.account_id, name: a.name, mask: a.mask, type: a.type,
      })
    }
    for (const tx of [...page.added, ...page.modified]) {
      upserts.set(tx.transaction_id, toBankRow(tx))
    }
    removed.push(...page.removed.map(r => r.transaction_id))
    cursor = page.next_cursor
  } while (page.has_more)

  // A zero amount means nothing was charged, even if the row had a value before.
  const rows = [...upserts.values()]
  return {
    accounts: [...accounts.values()],
    upserts: rows.filter(r => r.amount !== 0),
    removed: [...removed, ...rows.filter(r => r.amount === 0).map(r => r.id)],
    nextCursor: page.next_cursor,
    complete: page.transactions_update_status === 'HISTORICAL_UPDATE_COMPLETE',
  }
}

/**
 * Fetches every page since `cursor`. If the data changes midway, Plaid requires
 * starting over from the first page, not retrying the one that failed.
 */
export async function collectUpdate(
  fetchPage: (cursor: string | null) => Promise<SyncPage>,
  cursor: string | null,
): Promise<BankUpdate> {
  for (let restarts = 0; ; restarts++) {
    try {
      return await collectOnce(fetchPage, cursor)
    } catch (err) {
      const changedMidway = err instanceof PlaidError
        && err.code === 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION'
      if (!changedMidway || restarts === MAX_RESTARTS) throw err
    }
  }
}
