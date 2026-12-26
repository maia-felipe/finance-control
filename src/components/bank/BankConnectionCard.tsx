import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { differenceInDays, parseISO } from 'date-fns'
import type { BankAccount, BankConnection } from '../../types'
import { formatDate } from '../../utils/formatDate'
import { Button } from '../ui/Button'
import { Card } from '../ui/Card'
import { Modal } from '../ui/Modal'

const RENEW_NOTICE_DAYS = 30

interface BankConnectionCardProps {
  connection: BankConnection
  accounts: BankAccount[]
  busy: boolean
  onRenew: () => void
  onDisconnect: () => void
}

export function BankConnectionCard({ connection, accounts, busy, onRenew, onDisconnect }: BankConnectionCardProps) {
  const { t } = useTranslation()
  const [confirming, setConfirming] = useState(false)
  const { institutionName, consentExpiresAt, bankDataAsOf } = connection

  const loginRequired = connection.status === 'login_required'
  const expiresSoon = !!consentExpiresAt
    && differenceInDays(parseISO(consentExpiresAt), new Date()) <= RENEW_NOTICE_DAYS

  return (
    <Card>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-base font-semibold text-content">{institutionName}</p>
          <p className="text-xs text-content-3 mt-0.5">
            {bankDataAsOf ? t('bank.asOf', { date: formatDate(bankDataAsOf) }) : t('bank.notSynced')}
          </p>
        </div>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(true)}>
          {t('bank.disconnect')}
        </Button>
      </div>

      {accounts.length > 0 && (
        <ul className="mt-3 text-sm text-content-2">
          {accounts.map(a => <li key={a.id}>{a.name}{a.mask && ` ••${a.mask}`}</li>)}
        </ul>
      )}

      {(loginRequired || consentExpiresAt) && (
        <div className="flex items-center justify-between gap-3 mt-3 pt-3 border-t border-border-subtle">
          <p className={`text-xs ${loginRequired || expiresSoon ? 'text-warning' : 'text-content-3'}`}>
            {loginRequired
              ? t('bank.loginRequired')
              : consentExpiresAt && t('bank.expires', { date: formatDate(consentExpiresAt) })}
          </p>
          {(loginRequired || expiresSoon) && (
            <Button size="sm" disabled={busy} onClick={onRenew}>{t('bank.renew')}</Button>
          )}
        </div>
      )}

      <Modal open={confirming} onClose={() => setConfirming(false)} title={t('bank.disconnectTitle', { bank: institutionName })}>
        <p className="text-sm text-content-2">{t('bank.disconnectBody')}</p>
        <p className="text-sm text-warning mt-3">{t('bank.disconnectWarning')}</p>
        <div className="flex gap-2 justify-end mt-5">
          <Button variant="secondary" onClick={() => setConfirming(false)}>{t('common.cancel')}</Button>
          <Button variant="danger" onClick={() => { setConfirming(false); onDisconnect() }}>{t('bank.disconnect')}</Button>
        </div>
      </Modal>
    </Card>
  )
}
