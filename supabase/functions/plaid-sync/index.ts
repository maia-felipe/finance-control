// Edge Function: brings new, changed and removed bank transactions into review.

import { collectUpdate, PlaidError } from '../_shared/bankSync.ts'
import type { SyncPage } from '../_shared/bankSync.ts'
import { plaid } from '../_shared/plaid.ts'
import { loadSecret, RequestError, serveAdmin } from '../_shared/serve.ts'

interface ItemStatus {
  item: { consent_expiration_time: string | null }
  status: { transactions: { last_successful_update: string | null } | null } | null
}

serveAdmin<{ connectionId: string }>('plaid-sync', async (caller, { connectionId }) => {
  const secret = await loadSecret(caller, connectionId)
  if (!secret) throw new RequestError('not_found', 404)
  const { access_token, cursor } = secret

  try {
    const update = await collectUpdate(
      from => plaid<SyncPage>('/transactions/sync', {
        access_token, count: 500, ...(from ? { cursor: from } : {}),
      }),
      cursor,
    )
    const { item, status } = await plaid<ItemStatus>('/item/get', { access_token })

    // False means a sync running at the same time already saved this update.
    const { error } = await caller.admin.rpc('apply_bank_sync', {
      p_connection_id: connectionId,
      p_expected_cursor: cursor,
      p_next_cursor: update.nextCursor,
      p_bank_data_as_of: status?.transactions?.last_successful_update ?? null,
      p_consent_expires_at: item.consent_expiration_time,
      p_accounts: update.accounts,
      p_upserts: update.upserts,
      p_removed: update.removed,
    })
    if (error) throw error
    return { complete: update.complete }
  } catch (err) {
    if (err instanceof PlaidError && err.code === 'ITEM_LOGIN_REQUIRED') {
      const { error } = await caller.admin
        .from('bank_connections')
        .update({ status: 'login_required' })
        .eq('id', connectionId)
        .eq('user_id', caller.userId)
      if (error) throw error
      throw new RequestError('login_required', 409)
    }
    throw err
  }
})
