/**
 * The revocable-sessions release script against PostgreSQL: on a database at
 * the previous release's schema it adds the session tables and versions,
 * deletes the authorization codes that predate the upgrade, drops
 * `agent_refresh_tokens`, and is safe to re-run without deleting codes issued
 * after the upgrade.
 *
 * The harness database is migrated to the current schema, so each test first
 * rewinds the parts this script changes. `afterEach` runs the script once more,
 * which restores the current schema even when a test fails midway.
 */
import assert from 'node:assert/strict'

import { v7 as uuidv7 } from 'uuid'
import { afterAll, afterEach, beforeAll, beforeEach, describe, it } from 'vitest'

import { DEFAULT_SCOPE_ID } from '@/database/schema/index.js'
import { setupTestHarness, type TestHarness } from '@/test-support/pg.js'
import { readReleaseScripts } from '../files.js'

const SCRIPT = '2026-12-12-001-migrate-revocable-sessions.sql'

let h: TestHarness

beforeAll(async () => {
  h = await setupTestHarness()
})

afterAll(async () => {
  await h.teardown()
})

beforeEach(async () => {
  await h.truncateAll()
})

afterEach(async () => {
  await h.pool.query(script())
})

const script = (): string => {
  const found = readReleaseScripts().find(({ name }) => name === SCRIPT)
  assert.ok(found, `${SCRIPT} is not a release script`)
  return found.sql
}

/** Put the schema back to its shape before this release (migration 0016). */
const rewindSchema = async (): Promise<void> => {
  await h.pool.query(`
    BEGIN;
    DROP TABLE IF EXISTS "user_sessions";
    DROP TABLE IF EXISTS "admin_sessions";
    DROP TYPE IF EXISTS "public"."session_origin";
    DROP TYPE IF EXISTS "public"."session_end_reason";
    ALTER TABLE "users" DROP COLUMN IF EXISTS "session_version";
    ALTER TABLE "admin_users" DROP COLUMN IF EXISTS "session_version";
    ALTER TABLE "agent_auth_codes" DROP COLUMN IF EXISTS "session_version";
    CREATE TABLE "agent_refresh_tokens" (
      "id" varchar PRIMARY KEY NOT NULL,
      "user_id" uuid NOT NULL,
      "expires_at" timestamp (6) with time zone NOT NULL,
      "used_at" timestamp (6) with time zone
    );
    ALTER TABLE "agent_refresh_tokens" ADD CONSTRAINT "agent_refresh_tokens_user_id_users_id_fk"
      FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
    COMMIT;
  `)
}

const insertUser = async (): Promise<string> => {
  const id = uuidv7()
  await h.pool.query('INSERT INTO users (id) VALUES ($1)', [id])
  return id
}

const insertCode = async (code: string, userId: string, sessionVersion?: number): Promise<void> => {
  const columns = ['code', 'user_id', 'scope_id', 'client_id', 'redirect_uri', 'code_challenge']
  const values: unknown[] = [
    code,
    userId,
    DEFAULT_SCOPE_ID,
    'https://activity.test/',
    'https://activity.test/',
    'challenge',
  ]
  if (sessionVersion !== undefined) {
    columns.push('session_version')
    values.push(sessionVersion)
  }
  const placeholders = values.map((_, i) => `$${i + 1}`).join(', ')
  await h.pool.query(
    `INSERT INTO agent_auth_codes (${columns.join(', ')}, expires_at)
     VALUES (${placeholders}, now() + interval '5 minutes')`,
    values
  )
}

const codes = async (): Promise<string[]> => {
  const { rows } = await h.pool.query<{ code: string }>(
    'SELECT code FROM agent_auth_codes ORDER BY code'
  )
  return rows.map(({ code }) => code)
}

const tableExists = async (name: string): Promise<boolean> => {
  const { rows } = await h.pool.query<{ found: string | null }>('SELECT to_regclass($1) AS found', [
    `public.${name}`,
  ])
  return rows[0]?.found != null
}

const column = async (
  table: string,
  name: string
): Promise<{ is_nullable: string; column_default: string | null } | undefined> => {
  const { rows } = await h.pool.query<{ is_nullable: string; column_default: string | null }>(
    `SELECT is_nullable, column_default FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
    [table, name]
  )
  return rows[0]
}

describe('revocable-sessions release script', () => {
  it('upgrades the previous schema, deleting only the codes that predate it, across two runs', async () => {
    await rewindSchema()
    const userId = await insertUser()
    await insertCode('before-upgrade-a', userId)
    await insertCode('before-upgrade-b', userId)
    assert.equal(await column('agent_auth_codes', 'session_version'), undefined)

    await h.pool.query(script())

    const codeVersion = await column('agent_auth_codes', 'session_version')
    assert.equal(codeVersion?.is_nullable, 'NO')
    assert.equal(codeVersion?.column_default, null)
    assert.deepEqual(await codes(), [])
    assert.equal(await tableExists('agent_refresh_tokens'), false)

    // A code issued after the upgrade survives a re-run.
    await insertCode('after-upgrade', userId, 1)
    await h.pool.query(script())

    assert.deepEqual(await codes(), ['after-upgrade'])
    assert.equal(await tableExists('agent_refresh_tokens'), false)
  })

  it('adds the account versions, defaulting existing accounts to 1', async () => {
    await rewindSchema()
    const userId = await insertUser()

    await h.pool.query(script())

    for (const table of ['users', 'admin_users']) {
      const version = await column(table, 'session_version')
      assert.equal(version?.is_nullable, 'NO', table)
      assert.equal(version?.column_default, '1', table)
    }
    const { rows } = await h.pool.query<{ session_version: number }>(
      'SELECT session_version FROM users WHERE id = $1',
      [userId]
    )
    assert.equal(rows[0]?.session_version, 1)
  })

  it('creates both session tables, whose rows cascade with their account', async () => {
    await rewindSchema()

    await h.pool.query(script())
    await h.pool.query(script())

    assert.equal(await tableExists('user_sessions'), true)
    assert.equal(await tableExists('admin_sessions'), true)

    const userId = await insertUser()
    await h.pool.query(
      `INSERT INTO user_sessions (id, user_id, origin, remember_me, session_version, expires_at, refresh_expires_at)
       VALUES ($1, $2, 'lti', false, 1, now() + interval '2 days', now() + interval '2 days')`,
      [uuidv7(), userId]
    )
    await h.pool.query('DELETE FROM users WHERE id = $1', [userId])
    const { rows } = await h.pool.query<{ count: string }>(
      'SELECT count(*) AS count FROM user_sessions'
    )
    assert.equal(Number(rows[0]?.count), 0)

    const { rows: indexes } = await h.pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = 'public' AND tablename IN ('user_sessions', 'admin_sessions')
       ORDER BY indexname`
    )
    assert.deepEqual(
      indexes.map(({ indexname }) => indexname),
      [
        'admin_sessions_ended_at_idx',
        'admin_sessions_expires_at_idx',
        'admin_sessions_live_admin_user_id_idx',
        'admin_sessions_pkey',
        'user_sessions_ended_at_idx',
        'user_sessions_expires_at_idx',
        'user_sessions_live_user_id_idx',
        'user_sessions_pkey',
      ]
    )
  })
})
