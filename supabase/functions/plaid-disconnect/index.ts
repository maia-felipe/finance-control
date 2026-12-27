// Edge Function: revokes Plaid's access and forgets the token. Transactions
// that were already imported stay, but lose their link to the bank rows: a new
// connection gets new ids, and the review screen then recognises them by date
// and amount instead of offering them again. Safe to call again if a step fails.

import { PlaidError } from '../_shared/bankSync.ts'
import { plaid } from '../_shared/plaid.ts'
import { loadSecret, serveAdmin } from '../_shared/serve.ts'

const ALREADY_REMOVED = ['ITEM_NOT_FOUND', 'INVALID_ACCESS_TOKEN']

serveAdmin<{ connectionId: string }>('plaid-disconnect', async (caller, { connectionId }) => {
  const { admin, userId } = caller
  const secret = await loadSecret(caller, connectionId)
  if (secret) {
    try {
      await plaid('/item/remove', { access_token: secret.access_token })
    } catch (err) {
      if (!(err instanceof PlaidError && ALREADY_REMOVED.includes(err.code))) throw err
    }
  }

  // First, so that a sync still running can no longer save rows.
  const secrets = await admin.from('bank_connection_secrets').delete().eq('connection_id', connectionId)
  if (secrets.error) throw secrets.error

  const accounts = await admin.from('bank_accounts').select('id').eq('connection_id', connectionId)
  if (accounts.error) throw accounts.error
  const accountIds = accounts.data.map(a => a.id)

  // Saved before the delete, so that a retry cannot lose it.
  const oldest = await admin
    .from('bank_transactions')
    .select('date')
    .eq('user_id', userId)
    .eq('status', 'review')
    .in('account_id', accountIds)
    .order('date')
    .limit(1)
    .maybeSingle()
  if (oldest.error) throw oldest.error
  if (oldest.data) {
    const resume = await admin
      .from('bank_connections')
      .update({ resume_from: oldest.data.date })
      .eq('id', connectionId)
      .eq('user_id', userId)
    if (resume.error) throw resume.error
  }

  const undecided = await admin
    .from('bank_transactions')
    .delete()
    .eq('user_id', userId)
    .eq('status', 'review')
    .in('account_id', accountIds)
  if (undecided.error) throw undecided.error

  const unlinked = await admin
    .from('bank_transactions')
    .update({ transaction_id: null, bank_change: null })
    .eq('user_id', userId)
    .in('account_id', accountIds)
  if (unlinked.error) throw unlinked.error

  const connection = await admin
    .from('bank_connections')
    .update({ status: 'disconnected' })
    .eq('id', connectionId)
    .eq('user_id', userId)
  if (connection.error) throw connection.error
  return {}
})
