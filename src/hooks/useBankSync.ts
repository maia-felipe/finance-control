import { useCallback, useEffect, useState } from 'react'
import { FunctionsHttpError } from '@supabase/supabase-js'
import { supabase } from '../lib/supabase'
import { fetchAllRows } from '../lib/fetchAllRows'
import { toast } from '../lib/toast'
import { useAuth } from '../contexts/AuthContext'
import i18n from '../i18n'
import type { Resources } from '../i18n/locales/en'
import type { BankAccount, BankConnection, BankDecision, BankTransaction } from '../types'

type BankErrorCode = keyof Resources['bank']['errors']

const isBankErrorCode = (code: unknown): code is BankErrorCode =>
  typeof code === 'string' && i18n.exists(`bank.errors.${code}`)

/** Calls a bank Edge Function. On failure shows why and returns null. */
async function invoke<T>(name: string, body: Record<string, unknown>): Promise<T | null> {
  const { data, error } = await supabase.functions.invoke<T>(name, { body })
  if (!error) return data
  console.error(`${name}:`, error)
  // A gateway failure can answer with a page that is not JSON.
  const code: unknown = error instanceof FunctionsHttpError
    ? (await error.context.json().catch(() => null))?.error
    : null
  toast.error(i18n.t(`bank.errors.${isBankErrorCode(code) ? code : 'unexpected'}`))
  return null
}

function rowToConnection(row: Record<string, unknown>): BankConnection {
  return {
    id: row.id as string,
    institutionName: row.institution_name as string,
    status: row.status as BankConnection['status'],
    consentExpiresAt: (row.consent_expires_at as string | null) ?? undefined,
    bankDataAsOf: (row.bank_data_as_of as string | null) ?? undefined,
    resumeFrom: (row.resume_from as string | null) ?? undefined,
  }
}

function rowToAccount(row: Record<string, unknown>): BankAccount {
  return {
    id: row.id as string,
    connectionId: row.connection_id as string,
    name: row.name as string,
    mask: (row.mask as string | null) ?? undefined,
    type: row.type as string,
  }
}

function rowToBankTransaction(row: Record<string, unknown>): BankTransaction {
  return {
    id: row.id as string,
    accountId: row.account_id as string,
    date: row.date as string,
    amount: row.amount as number,
    direction: row.direction as BankTransaction['direction'],
    currency: (row.currency as string | null) ?? undefined,
    description: (row.merchant_name as string | null) ?? (row.name as string),
    plaidCategory: (row.plaid_category as string | null) ?? undefined,
    pending: row.pending as boolean,
    status: row.status as BankTransaction['status'],
    bankChange: (row.bank_change as BankTransaction['bankChange'] | null) ?? undefined,
    transactionId: (row.transaction_id as string | null) ?? undefined,
  }
}

/**
 * Bank connection and imported rows. Unlike the other hooks it never writes
 * optimistically: the browser can only read these tables, and one decision can
 * create, change or delete a transaction, so it waits for the database.
 */
export function useBankSync() {
  const { user } = useAuth()
  const userId = user?.id
  const [connections, setConnections] = useState<BankConnection[]>([])
  const [accounts, setAccounts] = useState<BankAccount[]>([])
  const [bankTransactions, setBankTransactions] = useState<BankTransaction[]>([])
  const [loading, setLoading] = useState(true)

  const reload = useCallback(() => {
    if (!userId) return Promise.resolve()
    return Promise.all([
      supabase.from('bank_connections').select('*').eq('user_id', userId).order('created_at', { ascending: false }),
      supabase.from('bank_accounts').select('*').eq('user_id', userId),
      fetchAllRows('bank_transactions', userId),
    ]).then(([conns, accs, rows]) => {
      const error = conns.error ?? accs.error ?? rows.error
      if (error) {
        console.error('loadBank:', error)
        toast.error(i18n.t('errors.loadBank'))
      } else {
        setConnections((conns.data ?? []).map(rowToConnection))
        setAccounts((accs.data ?? []).map(rowToAccount))
        setBankTransactions((rows.data ?? []).map(rowToBankTransaction))
      }
      setLoading(false)
    })
  }, [userId])

  useEffect(() => {
    void reload()
  }, [reload])

  const createLinkToken = async (connectionId?: string) => {
    const language = i18n.language.slice(0, 2)
    const result = await invoke<{ linkToken: string }>('plaid-link-token', { language, connectionId })
    return result?.linkToken ?? null
  }

  const connect = async (publicToken: string, institutionId: string, institutionName: string, importFrom: string) => {
    const result = await invoke<{ connectionId: string }>('plaid-exchange', {
      publicToken, institutionId, institutionName, importFrom,
    })
    return result?.connectionId ?? null
  }

  const sync = async (connectionId: string) => {
    const result = await invoke<{ complete: boolean }>('plaid-sync', { connectionId })
    if (result) {
      if (result.complete) toast.success(i18n.t('bank.synced'))
      else toast.info(i18n.t('bank.historyLoading'))
    }
    await reload()
  }

  const disconnect = async (connectionId: string) => {
    if (await invoke('plaid-disconnect', { connectionId })) toast.success(i18n.t('bank.disconnected'))
    await reload()
  }

  /** All or nothing: if one decision is refused, none is saved. */
  const decide = async (decisions: (BankDecision & { id: string })[]) => {
    const { error } = await supabase.rpc('decide_bank_transactions', { p_items: decisions })
    if (error) {
      console.error('decideBankTransactions:', error)
      toast.error(i18n.t('errors.saveBankDecisions'))
    }
    await reload()
    return !error
  }

  return {
    connection: connections.find(c => c.status !== 'disconnected'),
    /** The most recent one, since connections are loaded newest first. */
    lastDisconnected: connections.find(c => c.status === 'disconnected'),
    accounts, bankTransactions, loading,
    createLinkToken, connect, sync, disconnect, decide,
  }
}
