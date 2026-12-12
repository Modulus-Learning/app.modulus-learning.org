/**
 * The revocable-sessions release script against PostgreSQL: on a database at
 * the previous release's schema it adds the session tables and versions,
 * deletes the authorization codes that predate the upgrade, drops
 * `agent_refresh_tokens`, and is safe to re-run without deleting codes issued
 * after the upgrade.
 *
 * The harness database is migrated to the current schema, so each case
 * rewinds the parts this script changes and then runs the script. All of it
 * happens on one connection inside one transaction that is always rolled
 * back. PostgreSQL DDL is transactional, so nothing a case does -- including a
 * script that fails halfway -- outlives it, and the shared test database keeps
 * the schema its migration journal records.
 *
 * The script carries its own `BEGIN`/`COMMIT`. Inside the case's transaction
 * those would commit early, so the cases run the body between them, and a
 * separate case pins that the script is wrapped in exactly one transaction.
 */
import assert from 'node:assert/strict'

import type { PoolClient } from 'pg'
import { v7 as uuidv7 } from 'uuid'
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest'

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

const script = (): string => {
  const found = readReleaseScripts().find(({ name }) => name === SCRIPT)
  assert.ok(found, `${SCRIPT} is not a release script`)
  return found.sql
}

const BEGIN = /^BEGIN;$/gm
const COMMIT = /^COMMIT;$/gm

/** The script's statements, without its own transaction wrapper. */
const scriptBody = (): string => {
  const sql = script()
  const begin = [...sql.matchAll(BEGIN)]
  const commit = [...sql.matchAll(COMMIT)]
  assert.equal(begin.length, 1, 'one BEGIN')
  assert.equal(commit.length, 1, 'one COMMIT')
  const start = (begin[0]?.index ?? 0) + 'BEGIN;'.length
  const end = commit[0]?.index ?? 0
  assert.ok(start < end, 'BEGIN precedes COMMIT')
  return sql.slice(start, end)
}

/**
 * Run `fn` on a dedicated connection inside a transaction that is rolled back
 * whatever happens, with the schema first rewound to its shape before this
 * release.
 */
const inRewoundSchema = async (fn: (db: PoolClient) => Promise<void>): Promise<void> => {
  const db = await h.pool.connect()
  try {
    await db.query('BEGIN')
    try {
      await rewindSchema(db)
      await fn(db)
    } finally {
      await db.query('ROLLBACK')
    }
  } finally {
    db.release()
  }
}

/** Put the schema back to its shape before this release (migration 0016). */
const rewindSchema = async (db: PoolClient): Promise<void> => {
  await db.query(`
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
  `)
}

const insertUser = async (db: PoolClient): Promise<string> => {
  const id = uuidv7()
  await db.query('INSERT INTO users (id) VALUES ($1)', [id])
  return id
}

const insertCode = async (
  db: PoolClient,
  code: string,
  userId: string,
  sessionVersion?: number
): Promise<void> => {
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
  await db.query(
    `INSERT INTO agent_auth_codes (${columns.join(', ')}, expires_at)
     VALUES (${placeholders}, now() + interval '5 minutes')`,
    values
  )
}

const codes = async (db: PoolClient): Promise<string[]> => {
  const { rows } = await db.query<{ code: string }>(
    'SELECT code FROM agent_auth_codes ORDER BY code'
  )
  return rows.map(({ code }) => code)
}

const tableExists = async (db: PoolClient, name: string): Promise<boolean> => {
  const { rows } = await db.query<{ found: string | null }>('SELECT to_regclass($1) AS found', [
    `public.${name}`,
  ])
  return rows[0]?.found != null
}

const column = async (
  db: PoolClient,
  table: string,
  name: string
): Promise<{ is_nullable: string; column_default: string | null } | undefined> => {
  const { rows } = await db.query<{ is_nullable: string; column_default: string | null }>(
    `SELECT is_nullable, column_default FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
    [table, name]
  )
  return rows[0]
}

/** The cascading foreign keys on `table`, by name. */
const cascadingForeignKeys = async (db: PoolClient, table: string): Promise<string[]> => {
  const { rows } = await db.query<{ conname: string }>(
    `SELECT conname FROM pg_constraint
     WHERE conrelid = to_regclass($1) AND contype = 'f' AND confdeltype = 'c'
     ORDER BY conname`,
    [`public.${table}`]
  )
  return rows.map(({ conname }) => conname)
}

describe('revocable-sessions release script', () => {
  it('runs in exactly one transaction', () => {
    assert.ok(scriptBody().trim().length > 0)
  })

  it('upgrades the previous schema, deleting only the codes that predate it, across two runs', async () => {
    await inRewoundSchema(async (db) => {
      const userId = await insertUser(db)
      await insertCode(db, 'before-upgrade-a', userId)
      await insertCode(db, 'before-upgrade-b', userId)
      assert.equal(await column(db, 'agent_auth_codes', 'session_version'), undefined)

      await db.query(scriptBody())

      const codeVersion = await column(db, 'agent_auth_codes', 'session_version')
      assert.equal(codeVersion?.is_nullable, 'NO')
      assert.equal(codeVersion?.column_default, null)
      assert.deepEqual(await codes(db), [])
      assert.equal(await tableExists(db, 'agent_refresh_tokens'), false)

      // A code issued after the upgrade survives a re-run.
      await insertCode(db, 'after-upgrade', userId, 1)
      await db.query(scriptBody())

      assert.deepEqual(await codes(db), ['after-upgrade'])
      assert.equal(await tableExists(db, 'agent_refresh_tokens'), false)
    })
  })

  it('adds the account versions, defaulting existing accounts to 1', async () => {
    await inRewoundSchema(async (db) => {
      const userId = await insertUser(db)

      await db.query(scriptBody())

      for (const table of ['users', 'admin_users']) {
        const version = await column(db, table, 'session_version')
        assert.equal(version?.is_nullable, 'NO', table)
        assert.equal(version?.column_default, '1', table)
      }
      const { rows } = await db.query<{ session_version: number }>(
        'SELECT session_version FROM users WHERE id = $1',
        [userId]
      )
      assert.equal(rows[0]?.session_version, 1)
    })
  })

  it('creates both session tables, whose rows cascade with their account', async () => {
    await inRewoundSchema(async (db) => {
      await db.query(scriptBody())
      await db.query(scriptBody())

      assert.equal(await tableExists(db, 'user_sessions'), true)
      assert.equal(await tableExists(db, 'admin_sessions'), true)

      const userId = await insertUser(db)
      await db.query(
        `INSERT INTO user_sessions (id, user_id, origin, remember_me, session_version, expires_at, refresh_expires_at)
         VALUES ($1, $2, 'lti', false, 1, now() + interval '2 days', now() + interval '2 days')`,
        [uuidv7(), userId]
      )
      await db.query('DELETE FROM users WHERE id = $1', [userId])
      const { rows } = await db.query<{ count: string }>(
        'SELECT count(*) AS count FROM user_sessions'
      )
      assert.equal(Number(rows[0]?.count), 0)

      const { rows: indexes } = await db.query<{ indexname: string }>(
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

  it('adds the session foreign keys even when another table has a constraint of the same name', async () => {
    await inRewoundSchema(async (db) => {
      await db.query(`
        ALTER TABLE "users" ADD CONSTRAINT "user_sessions_user_id_users_id_fk" CHECK (true);
        ALTER TABLE "admin_users" ADD CONSTRAINT "admin_sessions_admin_user_id_admin_users_id_fk" CHECK (true);
      `)

      await db.query(scriptBody())

      assert.deepEqual(await cascadingForeignKeys(db, 'user_sessions'), [
        'user_sessions_user_id_users_id_fk',
      ])
      assert.deepEqual(await cascadingForeignKeys(db, 'admin_sessions'), [
        'admin_sessions_admin_user_id_admin_users_id_fk',
      ])
    })
  })
})
