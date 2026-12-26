import { PlaidError } from './bankSync.ts'

// Secrets (Supabase Dashboard > Edge Functions > Secrets):
//   PLAID_CLIENT_ID, PLAID_SECRET
//   PLAID_URL: https://sandbox.plaid.com or https://production.plaid.com

/** Calls Plaid. Failures throw a PlaidError whose `code` is Plaid's error_code. */
export async function plaid<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${Deno.env.get('PLAID_URL')}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Plaid-Version': '2020-09-14',
      'PLAID-CLIENT-ID': Deno.env.get('PLAID_CLIENT_ID')!,
      'PLAID-SECRET': Deno.env.get('PLAID_SECRET')!,
    },
    body: JSON.stringify(body),
  })
  const data = await res.json()
  if (!res.ok) {
    // The request id is what Plaid needs to trace a call, and holds no secret.
    throw new PlaidError(data.error_code, `${path}: ${data.error_code} (request ${data.request_id})`)
  }
  return data
}
