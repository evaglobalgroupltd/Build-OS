import { applyD1Migrations } from 'cloudflare:test'
import { env } from 'cloudflare:workers'

// Sign-up sends a verification email. In tests nothing may leave the machine, so Resend is answered locally.
// (Individual tests that want to read the emails replace this with their own spy.)
const passthroughFetch = globalThis.fetch
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  return url.startsWith('https://api.resend.com/') ? Promise.resolve(Response.json({ id: 'email_stub' })) : passthroughFetch(input, init)
}) as typeof fetch

// Every test run starts from a freshly migrated database.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
