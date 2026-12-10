import { sql, type Kysely } from 'kysely'

export async function mysqlFixtureAuth(db: Kysely<any>): Promise<{ serverPublicKey?: string }> {
  // Pin the key from the existing admin connection before authenticating a fresh test account.
  const { rows } = await sql<{
    Value: string
  }>`SHOW GLOBAL STATUS LIKE 'Caching_sha2_password_rsa_public_key'`.execute(db)
  const key = rows[0]?.Value
  return key ? { serverPublicKey: key } : {}
}
