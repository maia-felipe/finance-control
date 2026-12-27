import { createClient } from 'npm:@supabase/supabase-js@2'
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

/** An expected failure. `code` reaches the browser, which translates it. */
export class RequestError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, status: number) {
    super(code)
    this.code = code
    this.status = status
  }
}

export interface Caller {
  userId: string
  /** Bypasses RLS: every query must filter by userId. */
  admin: SupabaseClient
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })

/**
 * Serves a bank function to signed-in admins only. Sign-up is open and Plaid's
 * Trial plan allows 10 bank connections ever, so a stranger could use them up.
 * profiles.role is not writable by the browser.
 */
export function serveAdmin<Body>(name: string, handler: (caller: Caller, body: Body) => Promise<unknown>) {
  Deno.serve(async (req) => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
    try {
      const secretKeys = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS')!)
      const admin = createClient(Deno.env.get('SUPABASE_URL')!, secretKeys.default)

      const token = (req.headers.get('Authorization') ?? '').replace('Bearer ', '')
      const { data: { user } } = await admin.auth.getUser(token)
      if (!user) throw new RequestError('unauthenticated', 401)

      const { data: profile, error } = await admin
        .from('profiles').select('role').eq('user_id', user.id).maybeSingle()
      if (error) throw error
      if (profile?.role !== 'admin') throw new RequestError('forbidden', 403)

      return json(await handler({ userId: user.id, admin }, await req.json()))
    } catch (err) {
      if (err instanceof RequestError) return json({ error: err.code }, err.status)
      console.error(`${name}:`, err)
      return json({ error: 'unexpected' }, 500)
    }
  })
}

/** The access token and cursor of a connection, if it belongs to the caller. */
export async function loadSecret({ admin, userId }: Caller, connectionId: string) {
  const { data, error } = await admin
    .from('bank_connections')
    .select('id, bank_connection_secrets(access_token, cursor)')
    .eq('id', connectionId)
    .eq('user_id', userId)
    .maybeSingle<{ id: string; bank_connection_secrets: { access_token: string; cursor: string | null } | null }>()
  if (error) throw error
  if (!data) throw new RequestError('not_found', 404)
  return data.bank_connection_secrets
}
