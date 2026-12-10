import 'dotenv/config'
import { Pool } from 'pg'
import { parseMasterKey } from '../src/core/crypto/aes-gcm'
import { assertSafeSchema, pinSearchPath } from '../src/core/db/schema-guard'
import { EncryptedConnectorCredentialStore } from '../src/connector-credentials/encrypted-connector-credential-store'

// Provisions a connector credential for a SYSTEM identity — one with no login, so no human can set
// it through Settings.
//
// Why this script has to exist: the only credential write path is
// `PUT /api/connectors/:id/credential`, and it stores under `this.identify(authorization)` — the
// authenticated caller's OWN username. There is no owner parameter, so there is no API or UI route
// that can provision `workflow-sweep-bot` (REQ-0032's unattended sweep identity, see
// `SWEEP_IDENTITY` in triggers/sweep.service.ts). A hand-written SQL INSERT is not an option either:
// the row's payload is AES-256-GCM sealed under CONNECTOR_SECRET_KEY, so the ciphertext must come
// from the app's own crypto. Hence: same store class the app uses, driven directly.
//
// Secrets are taken from the environment, never from argv — argv lands in shell history and in the
// process list, where any other user on the box can read it.
//
// Usage (from backend/):
//   CRED_OWNER=workflow-sweep-bot \
//   CRED_CONNECTOR=erpnext \
//   CRED_API_KEY=... \
//   CRED_API_SECRET=... \
//   npx ts-node scripts/provision-system-credential.ts
//
// The ERPNext key/secret MUST be write-capable (the sweep's projection issues
// `PUT /api/resource/HD Ticket/:id` — see engine.reconcile -> applyTransition -> adapter.project ->
// relay.transition) — a read-only key provisions fine here but fails confusingly at the first
// transition, not at provisioning time.
//
// Re-running with new values rotates the credential in place (`provide` upserts on
// (owner, connector_id)).

function required(name: string): string {
  const v = process.env[name]
  if (!v) throw new Error(`${name} is not set`)
  return v
}

async function main(): Promise<void> {
  const owner = required('CRED_OWNER')
  const connectorId = required('CRED_CONNECTOR')
  const apiKey = required('CRED_API_KEY')
  const apiSecret = required('CRED_API_SECRET')
  const key = parseMasterKey(required('CONNECTOR_SECRET_KEY'), 'CONNECTOR_SECRET_KEY')

  const schema = assertSafeSchema(process.env.DB_SCHEMA ?? 'app')
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    max: 1,
  })
  // Same pinning DatabaseModule does, so we write to the schema the app actually reads.
  pinSearchPath(pool, schema)

  try {
    const store = new EncryptedConnectorCredentialStore(pool, key)
    await store.onApplicationBootstrap() // create table if it isn't there yet
    await store.provide(
      owner,
      connectorId,
      { kind: 'manual', apiKey, apiSecret },
      new Date().toISOString(),
    )

    // Round-trip through the real resolve path, so a malformed master key or a schema mismatch
    // fails here rather than silently at the first unattended sweep. Compare, never print.
    const back = await store.resolve(owner, connectorId)
    if (back.kind !== 'manual' || back.apiKey !== apiKey || back.apiSecret !== apiSecret) {
      throw new Error('Round-trip mismatch — the stored credential did not decrypt to its input')
    }
    const status = await store.status(owner, connectorId)
    console.log(
      `Provisioned ${owner}/${connectorId}; verified decrypt. updatedAt=${status.updatedAt}`,
    )
  } finally {
    await pool.end()
  }
}

main().catch((err) => {
  // Message only — an error object from `pg` can carry the connection config, password included.
  console.error(`Failed: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
