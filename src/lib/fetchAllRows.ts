import { supabase } from './supabase'

/**
 * Every row the user has in `table`, newest first.
 *
 * PostgREST silently cuts any response at `max_rows` (1000 by default), so a
 * single query would lose the oldest rows and get totals wrong.
 */
export async function fetchAllRows(table: 'transactions' | 'bank_transactions', userId: string) {
  const query = () => supabase
    .from(table)
    .select('*', { count: 'exact' })
    .eq('user_id', userId)
    .order('date', { ascending: false })
    .order('id')

  const first = await query()
  if (first.error) return first
  const rows = [...first.data]
  while (rows.length < (first.count ?? 0)) {
    const page = await query().range(rows.length, rows.length + first.data.length - 1)
    if (page.error) return page
    if (page.data.length === 0) break
    rows.push(...page.data)
  }
  return { data: rows, error: null }
}
