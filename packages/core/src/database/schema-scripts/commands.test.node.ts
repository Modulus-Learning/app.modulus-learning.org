import { describe, expect, test } from 'vitest'

import { initSchema, upgradeSchema } from './commands.js'
import { readBaseline, type ScriptFile } from './files.js'
import type { Client } from './ledger.js'

/**
 * `modulus db init` and `db upgrade` apply their SQL with the search path
 * pinned to `public`, and restore it afterwards. `tests/search-path.test.ts`
 * shows against PostgreSQL why that matters. These cases pin the order of
 * statements the commands send.
 */

const SET = 'SET search_path TO public'
const RESET = 'RESET search_path'

const fakeClient = ({
  ledger,
  hasTables,
  failOn,
}: {
  ledger: { name: string; checksum: string }[] | null
  hasTables: boolean
  failOn?: string | string[]
}) => {
  const sent: string[] = []
  const client = {
    query: async (text: string) => {
      sent.push(text)
      if ([failOn ?? []].flat().includes(text)) throw new Error(`script failed: ${text}`)
      if (text.includes("to_regclass('modulus.schema_scripts')")) {
        return { rows: [{ ok: ledger != null }] }
      }
      if (text.includes('FROM modulus.schema_scripts')) return { rows: ledger ?? [] }
      if (text.includes("to_regclass('public.users')")) return { rows: [{ ok: hasTables }] }
      return { rows: [], rowCount: 0 }
    },
  }
  return { client: client as unknown as Client, sent }
}

const scripts: ScriptFile[] = [
  { name: '2026-01-01-001-first.sql', checksum: 'one', sql: '-- first script' },
  { name: '2026-01-02-001-second.sql', checksum: 'two', sql: '-- second script' },
]

const indexOf = (sent: string[], text: string): number => {
  const index = sent.indexOf(text)
  expect(index, `sent ${text}`).toBeGreaterThanOrEqual(0)
  return index
}

describe('upgradeSchema', () => {
  test('applies pending scripts with the search path pinned to public, then restores it', async () => {
    const { client, sent } = fakeClient({
      ledger: [{ name: '2026-01-01-001-first.sql', checksum: 'one' }],
      hasTables: true,
    })

    expect(await upgradeSchema(client, scripts, () => {})).toEqual(['2026-01-02-001-second.sql'])

    const set = indexOf(sent, SET)
    const script = indexOf(sent, '-- second script')
    const reset = indexOf(sent, RESET)
    expect(set).toBeLessThan(script)
    expect(script).toBeLessThan(reset)
    expect(sent).not.toContain('-- first script')
  })

  test('restores the search path when a script fails', async () => {
    const { client, sent } = fakeClient({
      ledger: [],
      hasTables: true,
      failOn: '-- first script',
    })

    await expect(upgradeSchema(client, scripts, () => {})).rejects.toThrow('script failed')

    expect(indexOf(sent, SET)).toBeLessThan(indexOf(sent, '-- first script'))
    expect(indexOf(sent, RESET)).toBeGreaterThan(indexOf(sent, '-- first script'))
    expect(sent).not.toContain('-- second script')
  })

  test('rolls back a failed script, and reports its error when the cleanup fails too', async () => {
    const { client, sent } = fakeClient({
      ledger: [],
      hasTables: true,
      failOn: ['-- first script', RESET, 'SELECT pg_advisory_unlock($1)'],
    })

    await expect(upgradeSchema(client, scripts, () => {})).rejects.toThrow(
      'script failed: -- first script'
    )

    expect(indexOf(sent, 'ROLLBACK')).toBeGreaterThan(indexOf(sent, '-- first script'))
    expect(indexOf(sent, 'ROLLBACK')).toBeLessThan(indexOf(sent, RESET))
  })

  test('pins nothing when there is nothing to apply', async () => {
    const { client, sent } = fakeClient({
      ledger: scripts.map(({ name, checksum }) => ({ name, checksum })),
      hasTables: true,
    })

    expect(await upgradeSchema(client, scripts, () => {})).toEqual([])
    expect(sent).not.toContain(SET)
  })
})

describe('initSchema', () => {
  test('applies the baseline inside its transaction with the search path pinned to public', async () => {
    const { client, sent } = fakeClient({ ledger: null, hasTables: false })

    await initSchema(client, scripts)

    const set = indexOf(sent, SET)
    const begin = indexOf(sent, 'BEGIN')
    const baseline = indexOf(sent, readBaseline())
    const commit = indexOf(sent, 'COMMIT')
    const reset = indexOf(sent, RESET)
    expect(set).toBeLessThan(begin)
    expect(begin).toBeLessThan(baseline)
    expect(baseline).toBeLessThan(commit)
    expect(commit).toBeLessThan(reset)
  })

  test('restores the search path when the baseline fails', async () => {
    const { client, sent } = fakeClient({ ledger: null, hasTables: false, failOn: readBaseline() })

    await expect(initSchema(client, scripts)).rejects.toThrow('script failed')

    expect(indexOf(sent, 'ROLLBACK')).toBeLessThan(indexOf(sent, RESET))
  })
})
