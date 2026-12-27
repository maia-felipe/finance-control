import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { BankAccount, BankDecision, BankTransaction, Category, Transaction } from '../../types'
import type { BankSuggestion } from '../../lib/bankSuggestions'
import { formatDate } from '../../utils/formatDate'
import { Button } from '../ui/Button'
import { Card } from '../ui/Card'
import { Select } from '../ui/Select'

// A row's choice is a category id or one of these.
const UNDECIDED = ''
const IGNORE = 'ignore'
const LINK = 'link'

function suggestedChoice(suggestion: BankSuggestion): string {
  switch (suggestion.kind) {
    case 'import': return suggestion.categoryId ?? UNDECIDED
    case 'link': return LINK
    case 'ignore': return IGNORE
    case 'decide': return UNDECIDED
  }
}

function toDecision(choice: string, suggestion: BankSuggestion): BankDecision | null {
  if (choice === UNDECIDED) return null
  if (choice === IGNORE) return { action: 'ignore' }
  // A sync can withdraw the match after the user picked it.
  if (choice === LINK) return suggestion.kind === 'link' ? { action: 'link', transactionId: suggestion.transactionId } : null
  return { action: 'import', categoryId: choice }
}

interface ReviewGroupProps {
  title: string
  hint?: string
  rows: BankTransaction[]
  suggestions: Map<string, BankSuggestion>
  accounts: BankAccount[]
  categories: Category[]
  transactions: Transaction[]
  busy: boolean
  signedAmount: (row: BankTransaction) => string
  onConfirm: (decisions: (BankDecision & { id: string })[]) => void
}

export function ReviewGroup({
  title, hint, rows, suggestions, accounts, categories, transactions, busy, signedAmount, onConfirm,
}: ReviewGroupProps) {
  const { t } = useTranslation()
  const [choices, setChoices] = useState<Record<string, string>>({})

  const reasonText = {
    transfer: t('bank.reasonTransfer'),
    unmatched_card_payment: t('bank.reasonCard'),
    no_currency: t('bank.reasonCurrency'),
  }

  const items = rows.flatMap(row => {
    const suggestion = suggestions.get(row.id)
    if (!suggestion) return []
    const choice = choices[row.id] ?? suggestedChoice(suggestion)
    return [{ row, suggestion, choice, decision: toDecision(choice, suggestion) }]
  })
  const decisions = items.flatMap(({ row, decision }) => (decision ? [{ ...decision, id: row.id }] : []))

  return (
    <section>
      <div className="flex items-center justify-between gap-3 mb-2">
        <div>
          <h2 className="text-sm font-semibold text-content">{title}</h2>
          {hint && <p className="text-xs text-content-3">{hint}</p>}
        </div>
        {rows.length > 0 && (
          <Button size="sm" className="flex-shrink-0" disabled={busy || decisions.length === 0} onClick={() => onConfirm(decisions)}>
            {t('bank.confirm', { count: decisions.length })}
          </Button>
        )}
      </div>
      <Card className="!p-0 divide-y divide-border-subtle">
        {rows.length === 0 && <p className="text-sm text-content-3 text-center py-10">{t('bank.reviewEmpty')}</p>}
        {items.map(({ row, suggestion, choice }) => {
          const type = row.direction === 'out' ? 'expense' : 'income'
          const account = accounts.find(a => a.id === row.accountId)
          const linked = suggestion.kind === 'link' && transactions.find(tx => tx.id === suggestion.transactionId)
          return (
            <div key={row.id} className="px-5 py-3.5 flex flex-wrap items-center gap-x-3 gap-y-2">
              <div className="flex-1 min-w-40">
                <p className="text-sm font-medium text-content truncate">{row.description}</p>
                <p className="text-xs text-content-3">{formatDate(row.date)} · {account?.name}</p>
                {suggestion.kind === 'decide' && (
                  <p className="text-xs text-warning mt-0.5">{reasonText[suggestion.reason]}</p>
                )}
              </div>
              <span className={`text-sm font-semibold flex-shrink-0 ${type === 'expense' ? 'text-content' : 'text-success'}`}>
                {signedAmount(row)}
              </span>
              <Select
                aria-label={`${t('common.category')}: ${row.description}`}
                value={choice}
                onChange={e => setChoices(prev => ({ ...prev, [row.id]: e.target.value }))}
                className="w-44"
              >
                <option value={UNDECIDED}>{t('bank.chooseCategory')}</option>
                {linked && (
                  <option value={LINK}>
                    {t('bank.linkTo', { name: linked.description || categories.find(c => c.id === linked.categoryId)?.name })}
                  </option>
                )}
                <option value={IGNORE}>{t('bank.notCounted')}</option>
                {row.currency && categories
                  .filter(c => c.type === type || c.type === 'both')
                  .map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </Select>
            </div>
          )
        })}
      </Card>
    </section>
  )
}
