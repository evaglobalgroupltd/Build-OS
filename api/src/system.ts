/* =============================================================================
 * api/src/system.ts
 *
 * Tools for the person running the platform, admins only:
 *
 *   GET  /api/admin/system-check   is everything set up for real use? (never shows a secret)
 *   POST /api/admin/email-test     send a test email and show exactly what the email service said
 * ========================================================================== */

import { Hono } from 'hono'
import { z } from 'zod'

import { requireAuth, requireRole } from './auth'
import { sendEmailDetailed } from './email'
import { all, auditStmt, fields, jsonBody, mockPaymentsAllowed, newId, parse, type AppEnv, type Ctx, type Env } from './lib'

export const system = new Hono<AppEnv>()
system.use('/admin/system-check', requireAuth, requireRole('admin'))
system.use('/admin/email-test', requireAuth, requireRole('admin'))

type Status = 'ok' | 'warn' | 'fail'
interface Check {
  key: string
  label: string
  status: Status
  detail: string
}

/** Something that is switched to "easy" for testing and must be tightened before real users arrive. */
export interface Leniency {
  key: string
  label: string
  /** The setting to change, and what to change it to. */
  fix: string
}

/** Every relaxed setting right now. An empty list means the platform is running strictly. */
export function lenientSettings(env: Env): Leniency[] {
  const list: Leniency[] = []
  const add = (key: string, label: string, fix: string) => list.push({ key, label, fix })
  if (env.ENVIRONMENT !== 'production') add('environment', `ENVIRONMENT is "${env.ENVIRONMENT}", not "production".`, 'ENVIRONMENT = production')
  if (mockPaymentsAllowed(env)) add('mock_payments', 'Test payments are on: anyone can add free money to a wallet.', 'PAYMENT_PROVIDER = paystack (and ENVIRONMENT = production)')
  if (env.WITHDRAW_REQUIRE_VERIFIED !== 'true') add('withdraw_verified', 'People can withdraw money without being verified.', 'WITHDRAW_REQUIRE_VERIFIED = true')
  if (env.REQUIRE_VERIFIED_EMAIL !== 'true') add('withdraw_email', 'People can withdraw money without confirming their email.', 'REQUIRE_VERIFIED_EMAIL = true')
  if (env.REQUIRE_VERIFIED_TO_BID !== 'true') add('bid_verified', 'Contractors and suppliers can bid and quote without being verified.', 'REQUIRE_VERIFIED_TO_BID = true')
  if (!(Number(env.WITHDRAW_DAILY_LIMIT_KOBO) > 0)) add('daily_limit', 'There is no daily withdrawal limit.', 'WITHDRAW_DAILY_LIMIT_KOBO = a limit in kobo, for example 500000000')
  if (env.EMAIL_LOG_ONLY === 'true') add('email_log_only', 'Emails are written to the log instead of being sent.', 'EMAIL_LOG_ONLY = false (or remove it)')
  return list
}

const EXPECTED_TABLES = ['users', 'sessions', 'projects', 'milestones', 'journal_entries', 'notifications', 'disputes', 'verification_documents', 'messages', 'tenders', 'documents', 'password_resets']

const originOf = (url: string | undefined) => {
  try {
    return url ? new URL(url).origin : null
  } catch {
    return null
  }
}

async function runChecks(c: Ctx): Promise<Check[]> {
  const env = c.env
  const checks: Check[] = []
  const add = (key: string, label: string, status: Status, detail: string) => checks.push({ key, label, status, detail })

  add(
    'environment',
    'Environment',
    env.ENVIRONMENT === 'production' ? 'ok' : 'warn',
    env.ENVIRONMENT === 'production' ? 'Running in production mode.' : `ENVIRONMENT is "${env.ENVIRONMENT}". Use "production" for the live site: it switches off test payments.`,
  )
  add('secrets', 'Security keys', env.JWT_SECRET && env.JWT_SECRET.length >= 32 && env.PAYMENT_WEBHOOK_SECRET ? 'ok' : 'fail', env.PAYMENT_WEBHOOK_SECRET ? 'Login key and webhook key are set.' : 'PAYMENT_WEBHOOK_SECRET is missing.')

  try {
    const tables = new Set((await all<{ name: string }>(env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table'"))).map((t) => t.name))
    const missing = EXPECTED_TABLES.filter((t) => !tables.has(t))
    add('database', 'Database', missing.length === 0 ? 'ok' : 'fail', missing.length === 0 ? 'Connected, and every feature has its tables.' : `Connected, but these tables are missing: ${missing.join(', ')}. Run the database migrations.`)
  } catch (error) {
    add('database', 'Database', 'fail', `Could not read the database: ${String(error).slice(0, 120)}`)
  }

  try {
    const key = `system-check/${newId()}`
    await env.FILES.put(key, 'ok')
    const read = await env.FILES.get(key)
    await env.FILES.delete(key)
    add('storage', 'File storage', read ? 'ok' : 'fail', read ? 'Files can be saved, read and deleted.' : 'A test file could not be read back.')
  } catch (error) {
    add('storage', 'File storage', 'fail', `Could not use the file storage: ${String(error).slice(0, 120)}`)
  }

  const from = env.EMAIL_FROM ?? ''
  if (!env.RESEND_API_KEY || !from) {
    add('email', 'Email', 'fail', 'RESEND_API_KEY and/or EMAIL_FROM are not set, so no email (verification, password reset) can be sent.')
  } else if (/@resend\.dev/i.test(from)) {
    add('email', 'Email', 'warn', 'The sender is Resend\'s test address. It can only deliver to the email you signed up to Resend with. Verify your own domain in Resend and change EMAIL_FROM before real users sign up.')
  } else {
    add('email', 'Email', 'ok', `Sending as ${from}. Use "Send a test email" to confirm Resend accepts it.`)
  }

  const appOrigin = originOf(env.APP_URL)
  add('app_url', 'Website address (APP_URL)', !appOrigin ? 'fail' : /localhost|127\.0\.0\.1/.test(appOrigin) ? 'warn' : 'ok', !appOrigin ? 'APP_URL is not set, so links in emails cannot be built.' : `Links in emails will open ${appOrigin}.`)

  const allowed = (env.ALLOWED_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean)
  add(
    'cors',
    'Allowed websites (CORS)',
    appOrigin && allowed.includes(appOrigin) ? 'ok' : 'fail',
    appOrigin && allowed.includes(appOrigin) ? 'Your website is allowed to talk to this API.' : `Your website address${appOrigin ? ` (${appOrigin})` : ''} is not in ALLOWED_ORIGINS, so browsers will block it.`,
  )

  if (env.PAYMENT_PROVIDER === 'paystack') {
    const key = env.PAYSTACK_SECRET_KEY ?? ''
    add(
      'payments',
      'Payments',
      !key ? 'fail' : 'ok',
      !key ? 'PAYMENT_PROVIDER is "paystack" but PAYSTACK_SECRET_KEY is not set.' : key.startsWith('sk_live_') ? 'Paystack is connected in LIVE mode: real money moves.' : key.startsWith('sk_test_') ? 'Paystack is connected in TEST mode: no real money moves.' : 'Paystack key is set, but it does not look like a Paystack secret key.',
    )
  } else {
    add('payments', 'Payments', env.ENVIRONMENT === 'production' ? 'warn' : 'ok', env.ENVIRONMENT === 'production' ? 'No payment provider is connected, so wallet top-ups are switched off.' : 'Test payments are on. Nobody pays anything real.')
  }

  const flags = [
    ['WITHDRAW_REQUIRE_VERIFIED', env.WITHDRAW_REQUIRE_VERIFIED],
    ['REQUIRE_VERIFIED_EMAIL', env.REQUIRE_VERIFIED_EMAIL],
    ['REQUIRE_VERIFIED_TO_BID', env.REQUIRE_VERIFIED_TO_BID],
  ].map(([name, value]) => `${name}: ${value === 'true' ? 'on' : 'off'}`)
  add('rules', 'Safety rules', env.WITHDRAW_REQUIRE_VERIFIED === 'true' ? 'ok' : 'warn', `${flags.join(' · ')}. Turning on WITHDRAW_REQUIRE_VERIFIED is recommended for real money.`)
  return checks
}

system.get('/admin/system-check', async (c) => {
  const checks = await runChecks(c)
  const lenient = lenientSettings(c.env)
  const ok = !checks.some((check) => check.status === 'fail')
  return c.json({ ok, lenient, readyForRealUsers: ok && lenient.length === 0, demoDataAvailable: c.env.ENVIRONMENT !== 'production', checks })
})

function hintFor(result: { ok: boolean; status?: number; error?: string; simulated?: boolean }, from: string) {
  if (result.simulated) return 'Email is in log-only test mode, so nothing was sent. The message, with its links, is in the Worker log.'
  if (result.ok) return 'Resend accepted the email. If it does not arrive, check the spam folder.'
  if (!result.status) return result.error?.includes('not set') ? 'Set RESEND_API_KEY and EMAIL_FROM, then try again.' : 'Resend could not be reached. Try again in a moment.'
  if (result.status === 401 || result.status === 403) {
    if (/own email|testing emails|verify a domain|domain is not verified/i.test(result.error ?? '')) {
      return /@resend\.dev/i.test(from)
        ? 'Resend\'s test sender can only deliver to the email address you signed up to Resend with. To email real users, verify your own domain in Resend (Domains), then set EMAIL_FROM to an address on that domain.'
        : 'Your sender domain is not verified in Resend yet. Add the DNS records Resend shows you under Domains, wait until it says Verified, then try again.'
    }
    return 'Resend rejected the API key. Create a new key in Resend (API Keys) and save it again as RESEND_API_KEY.'
  }
  if (result.status === 422) return 'Resend does not accept that sender or recipient. Check that EMAIL_FROM looks like: Build OS <no-reply@yourdomain.com>'
  if (result.status === 429) return 'Resend says too many emails were sent. Wait a minute and try again.'
  return 'Resend refused the email. The message above is Resend\'s own explanation.'
}

system.post('/admin/email-test', async (c) => {
  const admin = c.get('user')
  const { to } = parse(z.object({ to: fields.email.optional() }), await jsonBody(c))
  const recipient = to ?? admin.email
  const result = await sendEmailDetailed(c.env, {
    to: recipient,
    subject: 'Build OS test email',
    text: 'This is a test email from your Build OS admin tools. If you can read this, email sending works.',
  })
  await c.env.DB.batch([auditStmt(c, admin.id, 'system.email_test', 'user', admin.id, { ok: result.ok, status: result.status })])
  return c.json({ ...result, to: recipient, from: c.env.EMAIL_FROM ?? null, hint: hintFor(result, c.env.EMAIL_FROM ?? '') })
})
