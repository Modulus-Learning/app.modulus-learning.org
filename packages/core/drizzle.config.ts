import { defineConfig } from 'drizzle-kit'

/**
 * Pin the connection's `search_path` to `public`. Drizzle's migrations create
 * tables without naming a schema, and the default path, `"$user", public`,
 * would put them in a schema named after the connecting role if one exists:
 * the release-script ledger's `modulus` schema, for the `modulus` role.
 * `commands.ts` pins the same path for `modulus db init` and `db upgrade`.
 */
const withPublicSearchPath = (connectionString: string | undefined): string | undefined => {
  if (connectionString == null || connectionString === '') return connectionString
  const url = new URL(connectionString)
  const options = url.searchParams.get('options')
  url.searchParams.set('options', [options, '-c search_path=public'].filter(Boolean).join(' '))
  return url.toString()
}

export default defineConfig({
  dialect: 'postgresql',
  schema: './dist/database/schema/index.js',
  out: './src/database/migrations',
  dbCredentials: {
    // @ts-expect-error
    url: withPublicSearchPath(process.env.POSTGRES_CONNECTION_STRING),
  },
  verbose: true,
  strict: true,
})
