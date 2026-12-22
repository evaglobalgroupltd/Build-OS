/* =============================================================================
 * api/src/index.ts
 *
 * The Build OS API (Cloudflare Worker). Wires up security headers, CORS, body
 * limits, error handling and the route files.
 *
 *   auth.ts      accounts, sign-in, sessions, profile
 *   admin.ts     user management and the audit trail
 *   projects.ts  projects, milestones and evidence
 *   ledger.ts    wallets, escrow, payments, payouts and the money audit view
 * ========================================================================== */

import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { cors } from 'hono/cors'
import { secureHeaders } from 'hono/secure-headers'
import { HTTPException } from 'hono/http-exception'
import type { ContentfulStatusCode } from 'hono/utils/http-status'

import { admin } from './admin'
import { auth } from './auth'
import { bidding } from './bidding'
import { decisions } from './decisions'
import { demo } from './demo'
import { disputes } from './disputes'
import { documents } from './documents'
import { ledger } from './ledger'
import { messages } from './messages'
import { notifications } from './notifications'
import { procurement } from './procurement'
import { reports } from './reports'
import { system } from './system'
import { verification } from './verification'
import { MAX_FILE_BYTES, projects } from './projects'
import { ApiError, type AppEnv, type Env } from './lib'

const app = new Hono<AppEnv>()

// Real client address (Cloudflare sets this header). Used for login throttling and the audit log.
app.use('*', async (c, next) => {
  c.set('ip', c.req.header('cf-connecting-ip') ?? 'unknown')
  const requestId = c.req.header('cf-ray') ?? crypto.randomUUID()
  await next()
  // Lets support match a user's report to the Worker logs.
  c.header('X-Request-Id', requestId)
  // API answers hold personal and financial data: never let a browser or proxy keep them.
  if (c.req.path.startsWith('/api/') && !c.res.headers.has('Cache-Control')) c.header('Cache-Control', 'no-store')
})

// Refuse to run with a missing or weak signing secret, instead of quietly issuing forgeable tokens.
app.use('/api/*', async (c, next) => {
  if (!c.env.JWT_SECRET || c.env.JWT_SECRET.length < 32) {
    console.error('JWT_SECRET is missing or shorter than 32 characters. Set it with: wrangler secret put JWT_SECRET')
    return c.json({ error: { code: 'server_error', message: 'Something went wrong. Please try again.' } }, 500)
  }
  await next()
})

app.use('*', secureHeaders())

app.use('/api/*', async (c, next) => {
  const allowed = (c.env.ALLOWED_ORIGINS ?? '').split(',').map((origin) => origin.trim()).filter(Boolean)
  return cors({
    origin: (origin) => (allowed.includes(origin) ? origin : null),
    allowHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key'],
    allowMethods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    maxAge: 600,
  })(c, next)
})

// JSON bodies are small. Evidence file uploads (PUT .../evidence/:id/file) get a larger limit.
const tooLarge = (c: Context) =>
  c.json({ error: { code: 'payload_too_large', message: 'That request is too large.' } }, 413)
const jsonLimit = bodyLimit({ maxSize: 1024 * 1024, onError: tooLarge })
const fileLimit = bodyLimit({ maxSize: MAX_FILE_BYTES + 1024, onError: tooLarge })
app.use('/api/*', async (c, next) => {
  const isUpload =
    (c.req.method === 'PUT' && /\/(evidence\/[^/]+\/file|verification\/documents\/[^/]+)$/.test(c.req.path)) ||
    (c.req.method === 'POST' && /\/(projects\/[^/]+\/documents|documents\/[^/]+\/versions)$/.test(c.req.path))
  return (isUpload ? fileLimit : jsonLimit)(c, next)
})

app.get('/api/health', async (c) => {
  const row = await c.env.DB.prepare('SELECT 1 AS ok').first<{ ok: number }>()
  return c.json({ ok: row?.ok === 1, environment: c.env.ENVIRONMENT })
})

app.route('/api', auth)
app.route('/api', admin)
app.route('/api', projects)
app.route('/api', ledger)
app.route('/api', notifications)
app.route('/api', disputes)
app.route('/api', verification)
app.route('/api', messages)
app.route('/api', decisions)
app.route('/api', bidding)
app.route('/api', documents)
app.route('/api', reports)
app.route('/api', system)
app.route('/api', procurement)
app.route('/api', demo)

app.notFound((c) => c.json({ error: { code: 'not_found', message: 'No such endpoint.' } }, 404))

app.onError((error, c) => {
  if (error instanceof ApiError) {
    const details = error.details as { retryAfterSeconds?: number } | undefined
    if (details?.retryAfterSeconds) c.header('Retry-After', String(details.retryAfterSeconds))
    return c.json({ error: { code: error.code, message: error.message, details: error.details } }, error.status as ContentfulStatusCode)
  }
  if (error instanceof HTTPException) {
    return c.json({ error: { code: 'http_error', message: error.message } }, error.status)
  }
  // Never leak internals to the caller; the full error is in the Worker logs.
  console.error('Unhandled error', error)
  return c.json({ error: { code: 'server_error', message: 'Something went wrong. Please try again.' } }, 500)
})

/** Daily housekeeping so old rows do not pile up forever. Runs from the cron trigger in wrangler.jsonc. */
export async function purgeExpired(env: Env) {
  const sessionCutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString() // keep a week past expiry for reuse detection
  const now = new Date().toISOString()
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(sessionCutoff),
    env.DB.prepare('DELETE FROM password_resets WHERE expires_at < ?').bind(sessionCutoff),
    env.DB.prepare('DELETE FROM login_attempts WHERE window_start < ? AND (locked_until IS NULL OR locked_until < ?)').bind(sessionCutoff, now),
  ])
}

export default {
  fetch: app.fetch,
  scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(purgeExpired(env))
  },
}
