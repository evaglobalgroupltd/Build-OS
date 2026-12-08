import { applyD1Migrations } from 'cloudflare:test'
import { env } from 'cloudflare:workers'

// Every test run starts from a freshly migrated database.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
