// Edge Function: creates the token that opens Plaid Link in the browser.
// With a connectionId it renews that connection ("update mode"), which keeps
// the same Plaid Item. Without one it starts a new connection.

import { plaid } from '../_shared/plaid.ts'
import { loadSecret, RequestError, serveAdmin } from '../_shared/serve.ts'

// Fixed when the bank is linked. More history needs a new connection.
const HISTORY_DAYS = 90

serveAdmin<{ language: string; connectionId?: string }>('plaid-link-token', async (caller, body) => {
  const request: Record<string, unknown> = {
    client_name: 'FinanControl',
    language: body.language,
    country_codes: ['US'],
    user: { client_user_id: caller.userId },
  }

  if (body.connectionId) {
    const secret = await loadSecret(caller, body.connectionId)
    if (!secret) throw new RequestError('not_found', 404)
    request.access_token = secret.access_token
  } else {
    // Checked before Link opens: a second sign-in to Chase can break the first.
    const { count, error } = await caller.admin
      .from('bank_connections')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', caller.userId)
      .neq('status', 'disconnected')
    if (error) throw error
    if (count) throw new RequestError('already_connected', 409)
    // Read-only by design. Never add auth or transfer here.
    request.products = ['transactions']
    request.transactions = { days_requested: HISTORY_DAYS }
  }

  const { link_token } = await plaid<{ link_token: string }>('/link/token/create', request)
  return { linkToken: link_token }
})
