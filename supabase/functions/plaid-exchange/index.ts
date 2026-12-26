// Edge Function: stores the bank connection that Plaid Link just created.

import { plaid } from '../_shared/plaid.ts'
import { RequestError, serveAdmin } from '../_shared/serve.ts'

interface Body {
  publicToken: string
  institutionId: string
  institutionName: string
  importFrom: string
}

const UNIQUE_VIOLATION = '23505'

serveAdmin<Body>('plaid-exchange', async ({ admin, userId }, body) => {
  // The exchange permanently uses one of the 10 Trial Items, so the row is
  // reserved first: a second connection to the same bank fails here for free.
  const { data: connection, error: reserveError } = await admin
    .from('bank_connections')
    .insert({
      user_id: userId,
      institution_id: body.institutionId,
      institution_name: body.institutionName,
      import_from: body.importFrom,
    })
    .select('id')
    .single()
  if (reserveError?.code === UNIQUE_VIOLATION) throw new RequestError('already_connected', 409)
  if (reserveError) throw reserveError

  const cancelReservation = () => admin.from('bank_connections').delete().eq('id', connection.id)

  let item: { access_token: string; item_id: string }
  try {
    item = await plaid('/item/public_token/exchange', { public_token: body.publicToken })
  } catch (err) {
    await cancelReservation()
    throw err
  }

  const { error: secretError } = await admin.from('bank_connection_secrets').insert({
    connection_id: connection.id, item_id: item.item_id, access_token: item.access_token,
  })
  if (secretError) {
    // Without the token nobody could ever revoke this access, so revoke it now.
    await plaid('/item/remove', { access_token: item.access_token })
    await cancelReservation()
    throw secretError
  }

  return { connectionId: connection.id }
})
