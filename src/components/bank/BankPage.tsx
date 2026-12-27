import { useMemo, useState } from 'react'
import type { ComponentProps } from 'react'
import { useTranslation } from 'react-i18next'
import { RefreshCw } from 'lucide-react'
import type { BankDecision, BankTransaction } from '../../types'
import { suggestDecisions } from '../../lib/bankSuggestions'
import { toast } from '../../lib/toast'
import { useBankSync } from '../../hooks/useBankSync'
import { useCategories } from '../../hooks/useCategories'
import { useMoney } from '../../hooks/useMoney'
import { useTransactions } from '../../hooks/useTransactions'
import { useSettings } from '../../contexts/SettingsContext'
import { currentMonth, formatDate } from '../../utils/formatDate'
import { Button } from '../ui/Button'
import { Card } from '../ui/Card'
import { Input } from '../ui/Input'
import { BankConnectionCard } from './BankConnectionCard'
import { PlaidLink } from './PlaidLink'
import { ReviewGroup } from './ReviewGroup'

/** Link is open: either for a new connection or to renew the one with this id. */
type LinkSession = { token: string; renewing?: string }

export function BankPage() {
  const { t } = useTranslation()
  const money = useMoney()
  const { trackCurrency } = useSettings()
  const { categories } = useCategories()
  const { transactions, loading: loadingTransactions, reload: reloadTransactions } = useTransactions()
  const bank = useBankSync()
  const { connection, accounts, bankTransactions } = bank

  const [link, setLink] = useState<LinkSession | null>(null)
  const [busy, setBusy] = useState(false)
  const [importFromInput, setImportFromInput] = useState<string>()

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await action()
    } finally {
      setBusy(false)
    }
  }

  // When reconnecting after a while, go back far enough to leave no gap.
  const monthStart = `${currentMonth()}-01`
  const lastDecided = bankTransactions.find(r => r.status !== 'review')?.date
  const resumeFrom = bank.lastDisconnected?.resumeFrom
  const importFrom = importFromInput ?? [monthStart, lastDecided, resumeFrom].filter(Boolean).sort()[0]!

  const openLink = (renewing?: string) => run(async () => {
    const token = await bank.createLinkToken(renewing)
    if (token) setLink({ token, renewing })
  })

  const handleLinked: ComponentProps<typeof PlaidLink>['onSuccess'] = (publicToken, institution) => run(async () => {
    const renewing = link?.renewing
    setLink(null)
    if (renewing) {
      toast.success(t('bank.renewed'))
      await bank.sync(renewing)
      return
    }
    if (!publicToken || !institution) {
      toast.error(t('bank.errors.unexpected'))
      return
    }
    const id = await bank.connect(publicToken, institution.institution_id, institution.name, importFrom)
    if (!id) return
    toast.success(t('bank.connected', { bank: institution.name }))
    await bank.sync(id)
  })

  const decide = (decisions: (BankDecision & { id: string })[]) => run(async () => {
    if (!await bank.decide(decisions)) return
    const decided = new Set(decisions.map(d => d.id))
    new Set(bankTransactions.filter(r => decided.has(r.id)).map(r => r.currency))
      .forEach(currency => currency && trackCurrency(currency))
    toast.success(t('bank.confirmed', { count: decisions.length }))
    reloadTransactions()
  })

  const suggestions = useMemo(
    () => suggestDecisions(bankTransactions, accounts, transactions, categories),
    [bankTransactions, accounts, transactions, categories],
  )

  if (bank.loading || loadingTransactions) {
    return <p className="p-6 text-sm text-content-3 text-center">{t('common.loading')}</p>
  }

  const waiting = bankTransactions.filter(r => suggestions.has(r.id))
  const toReview = waiting.filter(r => suggestions.get(r.id)?.kind !== 'ignore')
  const ownTransfers = waiting.filter(r => suggestions.get(r.id)?.kind === 'ignore')
  const pending = bankTransactions.filter(r => r.status === 'review' && r.pending)
  const ignored = bankTransactions.filter(r => r.status === 'ignored')
  const changed = bankTransactions.filter(r => r.bankChange && r.transactionId)

  const signedAmount = (row: BankTransaction) =>
    `${row.direction === 'out' ? '-' : '+'}${row.currency ? money.formatIn(row.amount, row.currency) : row.amount.toFixed(2)}`

  /** Matched to an entry that already existed, rather than creating one. */
  const isLinked = (row: BankTransaction) => row.transactionId !== `bank_${row.id}`

  const describeChange = (row: BankTransaction) => {
    const mine = transactions.find(tx => tx.id === row.transactionId)
    if (row.bankChange === 'removed' || !mine) {
      return t(isLinked(row) ? 'bank.changeRemovedLinked' : 'bank.changeRemoved')
    }
    return t(isLinked(row) ? 'bank.changeModifiedLinked' : 'bank.changeModified', {
      amount: signedAmount(row), date: formatDate(row.date),
      current: money.formatIn(mine.amount, mine.currency), currentDate: formatDate(mine.date),
    })
  }

  return (
    <div className="p-4 md:p-6 max-w-2xl mx-auto flex flex-col gap-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold tracking-tight text-content">{t('bank.title')}</h1>
        {connection && (
          <Button onClick={() => run(() => bank.sync(connection.id))} disabled={busy} className="flex items-center gap-2">
            <RefreshCw size={15} className={busy ? 'animate-spin' : ''} />
            {busy ? t('bank.syncing') : t('bank.sync')}
          </Button>
        )}
      </div>

      {connection ? (
        <BankConnectionCard
          connection={connection}
          accounts={accounts.filter(a => a.connectionId === connection.id)}
          busy={busy}
          onRenew={() => openLink(connection.id)}
          onDisconnect={() => run(() => bank.disconnect(connection.id))}
        />
      ) : (
        <Card className="flex flex-col gap-4">
          <div>
            <h2 className="text-base font-semibold text-content">{t('bank.connectTitle')}</h2>
            <p className="text-sm text-content-2 mt-1">{t('bank.connectIntro')}</p>
          </div>
          <div>
            <Input
              label={t('bank.importFrom')}
              type="date"
              value={importFrom}
              onChange={e => setImportFromInput(e.target.value)}
            />
            <p className="text-xs text-content-3 mt-1">{t('bank.importFromHint')}</p>
          </div>
          <div>
            <Button onClick={() => openLink()} disabled={busy || !importFrom}>{t('bank.connect')}</Button>
            <p className="text-xs text-content-3 mt-2">{t('bank.popupHint')}</p>
          </div>
        </Card>
      )}

      {link && <PlaidLink token={link.token} onSuccess={handleLinked} onClose={() => setLink(null)} />}

      {changed.length > 0 && (
        <section>
          <h2 className="text-sm font-semibold text-content mb-2">{t('bank.changes')}</h2>
          <Card className="!p-0 divide-y divide-border-subtle">
            {changed.map(row => (
              <div key={row.id} className="px-5 py-3.5">
                <p className="text-sm font-medium text-content">{row.description}</p>
                <p className="text-xs text-content-2 mt-0.5">{describeChange(row)}</p>
                <div className="flex gap-2 mt-2">
                  {row.bankChange === 'removed' && isLinked(row) ? (
                    // The entry stays; accepting frees it to be matched again.
                    <Button size="sm" disabled={busy} onClick={() => decide([{ id: row.id, action: 'accept' }])}>
                      {t('bank.dismiss')}
                    </Button>
                  ) : (
                    <>
                      <Button
                        size="sm"
                        variant={row.bankChange === 'removed' ? 'danger' : 'primary'}
                        disabled={busy}
                        onClick={() => decide([{ id: row.id, action: 'accept' }])}
                      >
                        {row.bankChange === 'removed' ? t('common.delete') : t('bank.update')}
                      </Button>
                      <Button size="sm" variant="secondary" disabled={busy} onClick={() => decide([{ id: row.id, action: 'keep' }])}>
                        {t('bank.keepMine')}
                      </Button>
                    </>
                  )}
                </div>
              </div>
            ))}
          </Card>
        </section>
      )}

      {(connection || toReview.length > 0) && (
        <ReviewGroup
          title={t('bank.review')}
          rows={toReview}
          suggestions={suggestions}
          accounts={accounts}
          categories={categories}
          transactions={transactions}
          busy={busy}
          signedAmount={signedAmount}
          onConfirm={decide}
        />
      )}

      {ownTransfers.length > 0 && (
        <ReviewGroup
          title={t('bank.notCountedGroup')}
          hint={t('bank.notCountedHint')}
          rows={ownTransfers}
          suggestions={suggestions}
          accounts={accounts}
          categories={categories}
          transactions={transactions}
          busy={busy}
          signedAmount={signedAmount}
          onConfirm={decide}
        />
      )}

      {pending.length > 0 && (
        <section>
          <h2 className="text-sm font-semibold text-content">{t('bank.pending')}</h2>
          <p className="text-xs text-content-3 mb-2">{t('bank.pendingHint')}</p>
          <Card className="!p-0 divide-y divide-border-subtle opacity-70">
            {pending.map(row => (
              <div key={row.id} className="flex items-center justify-between gap-3 px-5 py-3">
                <div className="min-w-0">
                  <p className="text-sm text-content truncate">{row.description}</p>
                  <p className="text-xs text-content-3">{formatDate(row.date)}</p>
                </div>
                <span className="text-sm text-content-2 flex-shrink-0">{signedAmount(row)}</span>
              </div>
            ))}
          </Card>
        </section>
      )}

      {ignored.length > 0 && (
        <details>
          <summary className="text-sm font-semibold text-content-2 cursor-pointer">
            {t('bank.ignored')} ({ignored.length})
          </summary>
          <Card className="!p-0 divide-y divide-border-subtle mt-2">
            {ignored.map(row => (
              <div key={row.id} className="flex items-center justify-between gap-3 px-5 py-3">
                <div className="min-w-0">
                  <p className="text-sm text-content truncate">{row.description}</p>
                  <p className="text-xs text-content-3">{formatDate(row.date)} · {signedAmount(row)}</p>
                </div>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => decide([{ id: row.id, action: 'restore' }])}>
                  {t('bank.moveBack')}
                </Button>
              </div>
            ))}
          </Card>
        </details>
      )}
    </div>
  )
}
