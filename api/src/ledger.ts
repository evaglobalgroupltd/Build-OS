/* =============================================================================
 * api/src/ledger.ts
 *
 * Money: wallets, project escrow, payments in, payouts out, and the audit view.
 *
 * HOW MONEY MOVES (double entry)
 *   Every movement is ONE journal entry made of postings that add up to exactly zero.
 *   Money is never created or destroyed, only moved between accounts:
 *
 *     top up wallet      outside world  ──▶  user wallet
 *     fund escrow        user wallet    ──▶  project escrow
 *     approve milestone  project escrow ──▶  contractor wallet  (+ platform fee)
 *     refund             project escrow ──▶  client wallet
 *     withdraw           user wallet    ──▶  outside world
 *
 *   The database refuses edits and deletes to postings, and refuses to let any real
 *   account go below zero. Each entry carries a unique idempotency key, so a retried
 *   request can never move money twice.
 *
 * PAYMENT PROVIDER
 *   Pay-ins go through a PaymentProvider. Only the "mock" provider exists today, so the
 *   whole flow can be built and tested without a real gateway. Adding Paystack or
 *   Flutterwave later means implementing `createCharge` for it and verifying its webhook
 *   signature; nothing else changes.
 *
 * ENDPOINTS
 *   GET  /api/wallet                           my balance and recent activity
 *   POST /api/wallet/fund                      start a top-up
 *   GET  /api/payments, /api/payments/:id      my top-ups
 *   POST /api/payments/:id/mock-complete       (mock provider only) pretend the customer paid or failed
 *   POST /api/webhooks/payments                the mock provider tells us a payment settled (shared-secret signed)
 *   POST /api/webhooks/paystack                Paystack tells us a charge succeeded (HMAC-SHA512 signed, then verified with Paystack)
 *   POST /api/payments/:id/verify              the customer is back from checkout: confirm with the provider now
 *   POST /api/wallet/withdraw                  request a payout to a bank account
 *   GET  /api/payouts                          my payouts
 *   POST /api/payouts/:id/mock-complete        (admin, mock) mark a payout paid or failed
 *   GET  /api/projects/:id/escrow              escrow balance, totals and activity
 *   POST /api/projects/:id/escrow/fund         owner moves wallet money into escrow
 *   POST /api/projects/:id/escrow/refund       admin moves escrow money back to the owner's wallet
 *   GET  /api/admin/ledger/summary             balances plus integrity checks
 *   GET  /api/admin/ledger/entries             journal entries with their postings
 * ========================================================================== */

import { Hono } from 'hono'
import { z } from 'zod'

import { access, need, type MilestoneRow, type ProjectRow } from './access'
import { requireAuth, requireRole } from './auth'
import { naira, notify } from './notifications'
import { createPaystackProvider, createRecipient, listBanks, resolveAccount, startTransfer, verifyPaystackSignature, verifyTransfer, type PaystackBank, type PaystackVerification } from './paystack'
import {
  ApiError,
  all,
  auditStmt,
  badRequest,
  conflict,
  fields,
  forbidden,
  first,
  hexEqual,
  hmacHex,
  jsonBody,
  mockPaymentsAllowed,
  newId,
  notFound,
  now,
  pageQuery,
  parse,
  type AppEnv,
  type Ctx,
  type Env,
} from './lib'

export const ledger = new Hono<AppEnv>()

/* ---------------------------------------------------------------- limits */

const MIN_TOPUP_KOBO = 10_000 // ₦100
const MAX_TOPUP_KOBO = 10_000_000_000 // ₦100,000,000
const MAX_FEE_BPS = 2000 // 20%: a typo in configuration can never take more than this

const SYS_FUNDING = 'sys-external-funding'
const SYS_PAYOUT = 'sys-external-payout'
const SYS_FEES = 'sys-platform-fees'

/* -------------------------------------------------------- core primitives */

export interface Line {
  accountId: string
  amountKobo: number
}

/** Gets (creating if needed) the wallet account for a user. */
export async function ensureWallet(c: Ctx, userId: string): Promise<string> {
  await c.env.DB.prepare("INSERT OR IGNORE INTO ledger_accounts (id, kind, owner_user_id) VALUES (?, 'user_wallet', ?)").bind(newId(), userId).run()
  const row = await first<{ id: string }>(
    c.env.DB.prepare("SELECT id FROM ledger_accounts WHERE kind = 'user_wallet' AND owner_user_id = ?").bind(userId),
  )
  return row!.id
}

/** Gets (creating if needed) the escrow account for a project. */
export async function ensureEscrow(c: Ctx, projectId: string): Promise<string> {
  await c.env.DB.prepare("INSERT OR IGNORE INTO ledger_accounts (id, kind, project_id) VALUES (?, 'project_escrow', ?)").bind(newId(), projectId).run()
  const row = await first<{ id: string }>(
    c.env.DB.prepare("SELECT id FROM ledger_accounts WHERE kind = 'project_escrow' AND project_id = ?").bind(projectId),
  )
  return row!.id
}

const balanceOf = async (c: Ctx, accountId: string) =>
  (await first<{ balance_kobo: number }>(c.env.DB.prepare('SELECT balance_kobo FROM ledger_accounts WHERE id = ?').bind(accountId)))?.balance_kobo ?? 0

interface EntryInput {
  kind: 'wallet_funding' | 'escrow_funding' | 'milestone_release' | 'escrow_refund' | 'withdrawal' | 'withdrawal_reversal'
  key: string
  description?: string
  userId?: string | null
  projectId?: string | null
  milestoneId?: string | null
}

/**
 * Builds the statements for one journal entry. Put them in a db.batch([...]) so they succeed or fail together.
 * `afterChange: true` makes the entry apply only if the statement just before it changed a row
 * (used to tie a payment to the status change that justifies it).
 */
export function entryStatements(c: Ctx, entry: EntryInput, lines: Line[], afterChange = false) {
  const total = lines.reduce((sum, line) => sum + line.amountKobo, 0)
  if (lines.length < 2 || total !== 0 || lines.some((l) => !Number.isSafeInteger(l.amountKobo) || l.amountKobo === 0)) {
    // This is a programming error, never user input: refuse to write an unbalanced entry.
    throw new Error(`Unbalanced ledger entry (${entry.kind}): ${JSON.stringify(lines)}`)
  }

  const id = newId()
  const stamp = now()
  const columns = 'id, kind, project_id, milestone_id, user_id, idempotency_key, description, created_at'
  const values = [id, entry.kind, entry.projectId ?? null, entry.milestoneId ?? null, entry.userId ?? null, entry.key, entry.description ?? null, stamp]

  const journal = afterChange
    ? c.env.DB.prepare(`INSERT INTO journal_entries (${columns}) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() > 0`).bind(...values)
    : c.env.DB.prepare(`INSERT INTO journal_entries (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(...values)

  const postings = lines.map((line) =>
    c.env.DB.prepare(
      'INSERT INTO postings (entry_id, account_id, amount_kobo, created_at) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM journal_entries WHERE id = ?)',
    ).bind(id, line.accountId, line.amountKobo, stamp, id),
  )
  return { id, statements: [journal, ...postings] }
}

/** True when a batch failed because this idempotency key was already used (the request is a repeat). */
const isDuplicateKey = (error: unknown) => String(error).includes('idempotency_key')

/** Turns the database's overdraft rule into a friendly error if two requests race past the pre-check. */
function translateLedgerError(error: unknown): never {
  if (String(error).includes('CHECK constraint failed')) {
    throw conflict('insufficient_funds', 'There is not enough money in that account for this.')
  }
  throw error
}

/* ----------------------------------------------------- payment provider */

export interface PaymentProvider {
  name: string
  /** Starts a charge with the provider and says where the customer should pay. */
  createCharge(input: { paymentId: string; amountKobo: number; email: string }): Promise<{ reference: string; checkoutUrl: string }>
  /** Asks the provider what really happened to a payment. Providers with no such call (mock) leave it out. */
  verify?(reference: string): Promise<PaystackVerification>
}

/** Pretends to be a provider so everything can be built and tested without real money. */
const mockProvider: PaymentProvider = {
  name: 'mock',
  async createCharge({ paymentId }) {
    const reference = `mock_${paymentId}`
    return { reference, checkoutUrl: `/mock-checkout/${reference}` }
  },
}

function providerFor(env: Env): PaymentProvider {
  if (env.PAYMENT_PROVIDER === 'paystack') return paystackFor(env)
  if (mockPaymentsAllowed(env)) return mockProvider
  throw new ApiError(501, 'provider_not_configured', 'Online payments are not set up yet.')
}

function paystackFor(env: Env): PaymentProvider {
  if (!env.PAYSTACK_SECRET_KEY) throw new ApiError(501, 'provider_not_configured', 'Online payments are not set up yet.')
  return createPaystackProvider(env.PAYSTACK_SECRET_KEY, env.PAYSTACK_CALLBACK_URL || undefined)
}

/* -------------------------------------------------------------- settling */

interface PaymentRow {
  id: string
  user_id: string
  provider: string
  reference: string
  amount_kobo: number
  status: 'pending' | 'succeeded' | 'failed'
  created_at: string
  completed_at: string | null
}

const paymentPayload = (row: PaymentRow) => ({
  id: row.id,
  provider: row.provider,
  reference: row.reference,
  amountKobo: row.amount_kobo,
  status: row.status,
  createdAt: row.created_at,
  completedAt: row.completed_at,
})

/** Marks a payment succeeded or failed and, on success, credits the wallet. Safe to call twice. */
async function settlePayment(c: Ctx, paymentId: string, outcome: 'success' | 'failed') {
  const payment = await first<PaymentRow>(c.env.DB.prepare('SELECT * FROM payments WHERE id = ?').bind(paymentId))
  if (!payment) throw notFound('That payment')
  if (payment.status !== 'pending') return payment // already settled: a repeat changes nothing

  const stamp = now()
  if (outcome === 'failed') {
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE payments SET status = 'failed', completed_at = ? WHERE id = ? AND status = 'pending'").bind(stamp, payment.id),
      auditStmt(c, null, 'payment.failed', 'payment', payment.id, undefined, true),
    ])
  } else {
    const walletId = await ensureWallet(c, payment.user_id)
    const entry = entryStatements(
      c,
      { kind: 'wallet_funding', key: `fund:${payment.id}`, userId: payment.user_id, description: 'Wallet top-up' },
      [
        { accountId: SYS_FUNDING, amountKobo: -payment.amount_kobo },
        { accountId: walletId, amountKobo: payment.amount_kobo },
      ],
      true,
    )
    try {
      await c.env.DB.batch([
        c.env.DB.prepare("UPDATE payments SET status = 'succeeded', completed_at = ? WHERE id = ? AND status = 'pending'").bind(stamp, payment.id),
        ...entry.statements,
        auditStmt(c, null, 'payment.succeeded', 'payment', payment.id, { amountKobo: payment.amount_kobo }, true),
      ])
    } catch (error) {
      if (!isDuplicateKey(error)) throw error
    }
  }
  const settled = (await first<PaymentRow>(c.env.DB.prepare('SELECT * FROM payments WHERE id = ?').bind(payment.id)))!
  // Only the request that actually settled it (not a repeat) rings the bell.
  if (settled.completed_at === stamp) {
    await notify(
      c,
      [payment.user_id],
      settled.status === 'succeeded'
        ? { type: 'payment', title: `Wallet topped up: ${naira(payment.amount_kobo)}`, body: 'The money is ready to use.', entityType: 'wallet' }
        : { type: 'payment', title: 'Your payment did not go through', body: 'Nothing was added to your wallet.', entityType: 'wallet' },
    )
  }
  return settled
}

/* ---------------------------------------------------------------- wallet */

interface Activity {
  id: number
  amount_kobo: number
  created_at: string
  kind: string
  description: string | null
  project_id: string | null
  milestone_id: string | null
}

const activityPayload = (row: Activity) => ({
  id: row.id,
  amountKobo: row.amount_kobo, // positive = money in, negative = money out
  kind: row.kind,
  description: row.description,
  projectId: row.project_id,
  milestoneId: row.milestone_id,
  createdAt: row.created_at,
})

const activityFor = (c: Ctx, accountId: string, limit: number, offset: number) =>
  all<Activity>(
    c.env.DB.prepare(
      `SELECT p.id, p.amount_kobo, p.created_at, e.kind, e.description, e.project_id, e.milestone_id
         FROM postings p JOIN journal_entries e ON e.id = p.entry_id
        WHERE p.account_id = ? ORDER BY p.id DESC LIMIT ? OFFSET ?`,
    ).bind(accountId, limit, offset),
  )

ledger.get('/wallet', requireAuth, requireRole('client', 'diaspora_client', 'contractor', 'market_place', 'professional', 'project_manager'), async (c) => {
  const query = parse(pageQuery, c.req.query())
  const accountId = await ensureWallet(c, c.get('user').id)
  const [balanceKobo, activity] = await Promise.all([balanceOf(c, accountId), activityFor(c, accountId, query.limit, query.offset)])
  return c.json({ balanceKobo, activity: activity.map(activityPayload), limit: query.limit, offset: query.offset })
})

const fundSchema = z.object({ amountKobo: fields.kobo.min(MIN_TOPUP_KOBO, 'The smallest top-up is ₦100.').max(MAX_TOPUP_KOBO, 'That is above the top-up limit.') })

ledger.post('/wallet/fund', requireAuth, requireRole('client', 'diaspora_client', 'contractor', 'market_place', 'professional'), async (c) => {
  const user = c.get('user')
  const { amountKobo } = parse(fundSchema, await jsonBody(c))
  const provider = providerFor(c.env)

  const paymentId = newId()
  const charge = await provider.createCharge({ paymentId, amountKobo, email: user.email })
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO payments (id, user_id, provider, reference, amount_kobo) VALUES (?, ?, ?, ?, ?)').bind(
      paymentId,
      user.id,
      provider.name,
      charge.reference,
      amountKobo,
    ),
    auditStmt(c, user.id, 'payment.start', 'payment', paymentId, { amountKobo }),
  ])
  const row = await first<PaymentRow>(c.env.DB.prepare('SELECT * FROM payments WHERE id = ?').bind(paymentId))
  return c.json({ payment: paymentPayload(row!), checkoutUrl: charge.checkoutUrl }, 201)
})

ledger.get('/payments', requireAuth, async (c) => {
  const query = parse(pageQuery, c.req.query())
  const rows = await all<PaymentRow>(
    c.env.DB.prepare('SELECT * FROM payments WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?').bind(c.get('user').id, query.limit, query.offset),
  )
  return c.json({ payments: rows.map(paymentPayload) })
})

async function ownPayment(c: Ctx, id: string) {
  const user = c.get('user')
  const payment = await first<PaymentRow>(c.env.DB.prepare('SELECT * FROM payments WHERE id = ?').bind(id))
  if (!payment || (payment.user_id !== user.id && user.role !== 'admin')) throw notFound('That payment')
  return payment
}

ledger.get('/payments/:id', requireAuth, async (c) => c.json({ payment: paymentPayload(await ownPayment(c, c.req.param('id'))) }))

/**
 * Asks the provider what really happened and settles the payment to match. This is the ONLY way a real
 * provider's payment is credited: the amount Paystack reports must equal the amount we asked to charge.
 * Safe to call any number of times (settling is idempotent).
 */
async function settleFromProvider(c: Ctx, payment: PaymentRow): Promise<PaymentRow> {
  if (payment.status !== 'pending' || payment.provider !== 'paystack') return payment
  const result = await paystackFor(c.env).verify!(payment.reference)
  if (result.status === 'success') {
    if (result.amountKobo !== payment.amount_kobo || result.currency !== 'NGN') {
      console.error('Provider amount mismatch', { paymentId: payment.id, expected: payment.amount_kobo, got: result.amountKobo, currency: result.currency })
      throw new ApiError(422, 'amount_mismatch', 'The amount does not match this payment.')
    }
    return settlePayment(c, payment.id, 'success')
  }
  if (result.status === 'failed') return settlePayment(c, payment.id, 'failed')
  return payment // still waiting, or abandoned: leave it pending
}

/** The customer is back from the checkout page: confirm with the provider so their wallet updates straight away. */
ledger.post('/payments/:id/verify', requireAuth, async (c) => {
  const payment = await ownPayment(c, c.req.param('id'))
  return c.json({ payment: paymentPayload(await settleFromProvider(c, payment)) })
})

/** Stands in for the customer finishing (or abandoning) payment on the provider's page. Mock provider only. */
ledger.post('/payments/:id/mock-complete', requireAuth, async (c) => {
  if (!mockPaymentsAllowed(c.env)) throw notFound('That endpoint')
  const payment = await ownPayment(c, c.req.param('id'))
  const { outcome } = parse(z.object({ outcome: z.enum(['success', 'failed']) }), await jsonBody(c))
  return c.json({ payment: paymentPayload(await settlePayment(c, payment.id, outcome)) })
})

/**
 * The provider calls this when a payment settles. The body is signed with a shared secret
 * (header X-Signature = hex HMAC-SHA256 of the raw body); anything unsigned or wrongly signed is refused.
 */
ledger.post('/webhooks/payments', async (c) => {
  const raw = await c.req.text()
  const signature = c.req.header('X-Signature') ?? ''
  if (!c.env.PAYMENT_WEBHOOK_SECRET || !hexEqual(await hmacHex(c.env.PAYMENT_WEBHOOK_SECRET, raw), signature)) {
    throw new ApiError(401, 'bad_signature', 'Signature check failed.')
  }
  let body: { reference?: string; status?: string; amountKobo?: number }
  try {
    body = JSON.parse(raw)
  } catch {
    throw badRequest('Send a JSON body.')
  }
  // Only a definite outcome settles a payment. Interim events ("pending", "processing", ...) must never
  // fail a payment that could still succeed, so anything else is acknowledged and ignored.
  const outcome = body.status === 'success' ? 'success' : body.status === 'failed' ? 'failed' : null
  if (!outcome) return c.json({ ok: true, ignored: true })

  const payment = await first<PaymentRow>(c.env.DB.prepare('SELECT * FROM payments WHERE reference = ?').bind(String(body.reference ?? '')))
  // This shared-secret route is for the mock provider only. A real provider's payments are settled by its own
  // signed webhook and a direct verify call, so a leaked shared secret can never credit them.
  // Unknown references are acknowledged, not errors, so the provider does not keep retrying them.
  if (payment && payment.provider === 'mock') {
    // If the provider reports an amount, it must match what we asked to charge before we credit anything.
    if (outcome === 'success' && body.amountKobo !== undefined && body.amountKobo !== payment.amount_kobo) {
      console.error('Webhook amount mismatch', { paymentId: payment.id, expected: payment.amount_kobo, got: body.amountKobo })
      throw new ApiError(422, 'amount_mismatch', 'The amount does not match this payment.')
    }
    await settlePayment(c, payment.id, outcome)
  }
  return c.json({ ok: true })
})

/**
 * Paystack's webhook. The signature (HMAC-SHA512 of the raw body, keyed with the secret key) proves the call
 * is from Paystack; the settle step then asks Paystack directly before crediting anything.
 * A 5xx answer makes Paystack retry later, which is what we want if Paystack could not be reached.
 */
ledger.post('/webhooks/paystack', async (c) => {
  const raw = await c.req.text()
  if (!(await verifyPaystackSignature(c.env.PAYSTACK_SECRET_KEY, raw, c.req.header('x-paystack-signature')))) {
    throw new ApiError(401, 'bad_signature', 'Signature check failed.')
  }
  let event: { event?: string; data?: { reference?: string } }
  try {
    event = JSON.parse(raw)
  } catch {
    throw badRequest('Send a JSON body.')
  }
  // Money going out: the bank finished (or failed) a transfer we sent. Paystack is asked directly before anything changes.
  if (event.event === 'transfer.success' || event.event === 'transfer.failed' || event.event === 'transfer.reversed') {
    const payout = await first<PayoutRow>(c.env.DB.prepare('SELECT * FROM payouts WHERE transfer_reference = ?').bind(String(event.data?.reference ?? '')))
    if (payout) await settlePayoutFromProvider(c, payout, null)
    return c.json({ ok: true })
  }
  // Only a successful charge matters for money coming in. Everything else is acknowledged and ignored.
  if (event.event !== 'charge.success') return c.json({ ok: true, ignored: true })

  const payment = await first<PaymentRow>(
    c.env.DB.prepare("SELECT * FROM payments WHERE reference = ? AND provider = 'paystack'").bind(String(event.data?.reference ?? '')),
  )
  if (payment) await settleFromProvider(c, payment)
  return c.json({ ok: true })
})

/* --------------------------------------------------------------- payouts */

interface PayoutRow {
  id: string
  user_id: string
  amount_kobo: number
  bank_name: string
  account_last4: string
  account_name: string
  status: 'pending' | 'paid' | 'failed'
  created_at: string
  completed_at: string | null
  bank_code: string | null
  recipient_code: string | null
  transfer_reference: string | null
  transfer_code: string | null
}

const payoutPayload = (row: PayoutRow) => ({
  id: row.id,
  userId: row.user_id,
  amountKobo: row.amount_kobo,
  bankName: row.bank_name,
  accountLast4: row.account_last4,
  accountName: row.account_name,
  status: row.status,
  /** True when the bank details were saved with Paystack, so an admin can send this payout from the app. */
  viaProvider: Boolean(row.recipient_code),
  /** True once the transfer has been handed to Paystack and we are waiting for the bank. */
  processing: Boolean(row.transfer_reference),
  createdAt: row.created_at,
  completedAt: row.completed_at,
})

const withdrawSchema = z.object({
  amountKobo: fields.kobo.min(MIN_TOPUP_KOBO, 'The smallest withdrawal is ₦100.'),
  bankName: z.string().trim().min(2).max(80),
  accountNumber: z.string().trim().regex(/^\d{10}$/, 'A Nigerian account number has 10 digits.'),
  accountName: z.string().trim().min(2).max(120),
  /** Paystack's code for the bank. Required when real payments are on. */
  bankCode: z.string().trim().regex(/^\d{3,6}$/, 'Choose your bank from the list.').optional(),
})

ledger.post('/wallet/withdraw', requireAuth, requireRole('client', 'diaspora_client', 'contractor', 'market_place', 'professional'), async (c) => {
  const user = c.get('user')
  const body = parse(withdrawSchema, await jsonBody(c))

  if (c.env.REQUIRE_VERIFIED_EMAIL === 'true') {
    const mail = await first<{ email_verified_at: string | null }>(c.env.DB.prepare('SELECT email_verified_at FROM users WHERE id = ?').bind(user.id))
    if (!mail?.email_verified_at) {
      throw new ApiError(403, 'email_not_verified', 'Confirm your email address before withdrawing money. We can send you a new link.')
    }
  }
  if (c.env.WITHDRAW_REQUIRE_VERIFIED === 'true') {
    const me = await first<{ verification_status: string }>(c.env.DB.prepare('SELECT verification_status FROM users WHERE id = ?').bind(user.id))
    if (me?.verification_status !== 'verified') {
      throw new ApiError(403, 'verification_required', 'Verify your account before withdrawing money.')
    }
  }
  const dailyLimit = Number(c.env.WITHDRAW_DAILY_LIMIT_KOBO)
  if (Number.isSafeInteger(dailyLimit) && dailyLimit > 0) {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
    const recent = await first<{ s: number }>(
      c.env.DB.prepare("SELECT COALESCE(SUM(amount_kobo), 0) AS s FROM payouts WHERE user_id = ? AND status != 'failed' AND created_at >= ?").bind(user.id, since),
    )
    if ((recent?.s ?? 0) + body.amountKobo > dailyLimit) {
      throw new ApiError(409, 'daily_limit', 'That is above your daily withdrawal limit. Try a smaller amount or try again tomorrow.', {
        limitKobo: dailyLimit,
        usedKobo: recent?.s ?? 0,
      })
    }
  }

  const walletId = await ensureWallet(c, user.id)

  const balance = await balanceOf(c, walletId)
  if (balance < body.amountKobo) {
    throw new ApiError(409, 'insufficient_funds', 'Your wallet does not have enough money for that.', { balanceKobo: balance })
  }

  // With real payments the bank account is saved with Paystack BEFORE any money moves, so a bad account
  // number is caught now and costs nothing. We keep only Paystack's recipient code, never the full number.
  let recipient: { recipientCode: string; bankCode: string; accountName: string } | null = null
  if (c.env.PAYMENT_PROVIDER === 'paystack') {
    if (!body.bankCode) throw new ApiError(400, 'bank_required', 'Choose your bank from the list.')
    const secret = requireSecret(c.env)
    const accountName = await resolveAccount(secret, body.accountNumber, body.bankCode)
    recipient = { recipientCode: await createRecipient(secret, { name: accountName, accountNumber: body.accountNumber, bankCode: body.bankCode }), bankCode: body.bankCode, accountName }
  }

  const payoutId = newId()
  const entry = entryStatements(
    c,
    { kind: 'withdrawal', key: `withdraw:${payoutId}`, userId: user.id, description: `Withdrawal to ${body.bankName}` },
    [
      { accountId: walletId, amountKobo: -body.amountKobo },
      { accountId: SYS_PAYOUT, amountKobo: body.amountKobo },
    ],
  )
  try {
    await c.env.DB.batch([
      c.env.DB.prepare(
        'INSERT INTO payouts (id, user_id, amount_kobo, bank_name, account_last4, account_name, bank_code, recipient_code) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).bind(payoutId, user.id, body.amountKobo, body.bankName, body.accountNumber.slice(-4), recipient?.accountName ?? body.accountName, recipient?.bankCode ?? null, recipient?.recipientCode ?? null),
      ...entry.statements,
      auditStmt(c, user.id, 'payout.request', 'payout', payoutId, { amountKobo: body.amountKobo }),
    ])
  } catch (error) {
    translateLedgerError(error)
  }
  const row = await first<PayoutRow>(c.env.DB.prepare('SELECT * FROM payouts WHERE id = ?').bind(payoutId))
  return c.json({ payout: payoutPayload(row!) }, 201)
})

ledger.get('/payouts', requireAuth, async (c) => {
  const query = parse(pageQuery, c.req.query())
  const user = c.get('user')
  const rows =
    user.role === 'admin'
      ? await all<PayoutRow>(c.env.DB.prepare('SELECT * FROM payouts ORDER BY created_at DESC LIMIT ? OFFSET ?').bind(query.limit, query.offset))
      : await all<PayoutRow>(c.env.DB.prepare('SELECT * FROM payouts WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?').bind(user.id, query.limit, query.offset))
  return c.json({ payouts: rows.map(payoutPayload) })
})

const requireSecret = (env: Env): string => {
  if (!env.PAYSTACK_SECRET_KEY) throw new ApiError(501, 'provider_not_configured', 'Online payments are not set up yet.')
  return env.PAYSTACK_SECRET_KEY
}

const loadPayout = (c: Ctx, id: string) => first<PayoutRow>(c.env.DB.prepare('SELECT * FROM payouts WHERE id = ?').bind(id))

/**
 * Closes a pending payout. Paid: nothing else moves (the money already left the wallet when it was requested).
 * Failed: the money goes back to the wallet in the same step. Safe to call twice: only a pending payout changes.
 * `onlyIfUnsent` makes a rejection impossible once the transfer has been handed to Paystack.
 */
async function settlePayout(c: Ctx, payout: PayoutRow, outcome: 'paid' | 'failed', actorId: string | null, options: { reason?: string; onlyIfUnsent?: boolean } = {}) {
  if (payout.status !== 'pending') return
  const stamp = now()
  const details = options.reason ? { reason: options.reason } : undefined
  if (outcome === 'paid') {
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE payouts SET status = 'paid', completed_at = ? WHERE id = ? AND status = 'pending'").bind(stamp, payout.id),
      auditStmt(c, actorId, 'payout.paid', 'payout', payout.id, details, true),
    ])
    const after = await loadPayout(c, payout.id)
    if (after?.status === 'paid' && after.completed_at === stamp) {
      await notify(c, [payout.user_id], { type: 'payment', title: `Withdrawal sent: ${naira(payout.amount_kobo)}`, body: `Paid to ${payout.account_name}, ${payout.bank_name} ****${payout.account_last4}.`, entityType: 'wallet' })
    }
    return
  }
  const walletId = await ensureWallet(c, payout.user_id)
  const entry = entryStatements(
    c,
    { kind: 'withdrawal_reversal', key: `withdraw-reversal:${payout.id}`, userId: payout.user_id, description: 'Withdrawal failed, money returned' },
    [
      { accountId: SYS_PAYOUT, amountKobo: -payout.amount_kobo },
      { accountId: walletId, amountKobo: payout.amount_kobo },
    ],
    true,
  )
  try {
    await c.env.DB.batch([
      c.env.DB.prepare(`UPDATE payouts SET status = 'failed', completed_at = ? WHERE id = ? AND status = 'pending'${options.onlyIfUnsent ? ' AND transfer_reference IS NULL' : ''}`).bind(stamp, payout.id),
      ...entry.statements,
      auditStmt(c, actorId, 'payout.failed', 'payout', payout.id, details, true),
    ])
  } catch (error) {
    if (!isDuplicateKey(error)) throw error
  }
  const after = await loadPayout(c, payout.id)
  if (after?.status === 'failed' && after.completed_at === stamp) {
    await notify(c, [payout.user_id], {
      type: 'payment',
      title: `Withdrawal returned: ${naira(payout.amount_kobo)}`,
      body: `${options.reason ?? 'The bank transfer did not go through'}. The money is back in your wallet.`,
      entityType: 'wallet',
    })
  }
}

/** Asks Paystack what happened to a sent transfer and closes the payout to match. Safe to repeat. */
async function settlePayoutFromProvider(c: Ctx, payout: PayoutRow, actorId: string | null): Promise<{ payout: PayoutRow; notFound: boolean }> {
  if (payout.status !== 'pending' || !payout.transfer_reference) return { payout, notFound: false }
  const result = await verifyTransfer(requireSecret(c.env), payout.transfer_reference)
  if (result.status === 'not_found') return { payout, notFound: true }
  if (result.status === 'success') {
    if (result.amountKobo !== payout.amount_kobo) {
      console.error('Transfer amount mismatch', { payoutId: payout.id, expected: payout.amount_kobo, got: result.amountKobo })
      throw new ApiError(422, 'amount_mismatch', 'The amount does not match this payout.')
    }
    await settlePayout(c, payout, 'paid', actorId)
  } else if (result.status === 'failed') {
    await settlePayout(c, payout, 'failed', actorId, { reason: 'The bank transfer failed.' })
  }
  return { payout: (await loadPayout(c, payout.id))!, notFound: false }
}

/** Mock bank transfer result. A failed payout puts the money back in the wallet. */
ledger.post('/payouts/:id/mock-complete', requireAuth, requireRole('admin'), async (c) => {
  if (!mockPaymentsAllowed(c.env)) throw notFound('That endpoint')
  const payout = await loadPayout(c, c.req.param('id'))
  if (!payout) throw notFound('That payout')
  const { outcome } = parse(z.object({ outcome: z.enum(['success', 'failed']) }), await jsonBody(c))
  await settlePayout(c, payout, outcome === 'success' ? 'paid' : 'failed', c.get('user').id)
  return c.json({ payout: payoutPayload((await loadPayout(c, payout.id))!) })
})

/** Hands a pending payout to Paystack to pay into the person's bank. An admin presses the button: a person approves every payout. */
ledger.post('/payouts/:id/send', requireAuth, requireRole('admin'), async (c) => {
  const actor = c.get('user').id
  const payout = await loadPayout(c, c.req.param('id'))
  if (!payout) throw notFound('That payout')
  if (payout.status !== 'pending') throw conflict('not_pending', 'This payout is already closed.')
  if (!payout.recipient_code) throw conflict('no_recipient', 'This payout has no saved bank recipient, so it cannot be sent from here.')
  if (payout.transfer_reference) throw conflict('already_sent', 'This payout was already sent to Paystack. Use "Check status".')
  if (payout.user_id === actor) throw forbidden('You cannot approve your own withdrawal.')
  const secret = requireSecret(c.env)

  // Claim first, then send. The reference is fixed per payout, so even a double click, a retry or two admins
  // at once can only ever produce ONE transfer.
  const reference = `bos-payout-${payout.id}`
  const claim = await c.env.DB.prepare(
    "UPDATE payouts SET transfer_reference = ?, sent_by = ?, sent_at = ? WHERE id = ? AND status = 'pending' AND transfer_reference IS NULL",
  )
    .bind(reference, actor, now(), payout.id)
    .run()
  if (claim.meta.changes !== 1) throw conflict('already_sent', 'This payout was already sent to Paystack. Use "Check status".')

  const started = await startTransfer(secret, { amountKobo: payout.amount_kobo, recipientCode: payout.recipient_code, reference, reason: 'Build OS withdrawal' })

  if (started.kind === 'refused') {
    // Paystack said no, so nothing went out and the payout can be tried again (for example after topping up Paystack).
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE payouts SET transfer_reference = NULL, sent_by = NULL, sent_at = NULL WHERE id = ? AND status = 'pending' AND transfer_code IS NULL").bind(payout.id),
      auditStmt(c, actor, 'payout.send_refused', 'payout', payout.id, { message: started.message }),
    ])
    throw new ApiError(502, 'transfer_refused', `Paystack did not accept the transfer: ${started.message}`)
  }
  if (started.kind === 'unknown') {
    // We cannot tell whether it went out. The claim stays, so it cannot be sent twice; "Check status" settles it.
    await c.env.DB.batch([auditStmt(c, actor, 'payout.send_unknown', 'payout', payout.id)])
    return c.json({ payout: payoutPayload((await loadPayout(c, payout.id))!), note: 'We could not confirm whether Paystack received the transfer. Wait a minute, then press "Check status".' }, 202)
  }

  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE payouts SET transfer_code = ? WHERE id = ?').bind(started.transferCode, payout.id),
    auditStmt(c, actor, 'payout.send', 'payout', payout.id, { transferCode: started.transferCode, status: started.status }),
  ])
  if (started.status === 'otp') {
    return c.json({ payout: payoutPayload((await loadPayout(c, payout.id))!), note: 'Paystack is waiting for an OTP. Turn off "Confirm transfers before sending" in your Paystack settings, or finish this transfer in the Paystack dashboard.' }, 202)
  }
  if (started.status === 'success') {
    try {
      return c.json({ payout: payoutPayload((await settlePayoutFromProvider(c, (await loadPayout(c, payout.id))!, actor)).payout) })
    } catch (error) {
      console.error('Could not confirm an instant transfer yet; the webhook will', String(error))
    }
  }
  return c.json({ payout: payoutPayload((await loadPayout(c, payout.id))!) })
})

/** Asks Paystack where a sent transfer stands. The webhook normally does this on its own. */
ledger.post('/payouts/:id/refresh', requireAuth, requireRole('admin'), async (c) => {
  const payout = await loadPayout(c, c.req.param('id'))
  if (!payout) throw notFound('That payout')
  if (payout.status !== 'pending' || !payout.transfer_reference) return c.json({ payout: payoutPayload(payout) })

  const { payout: latest, notFound: missing } = await settlePayoutFromProvider(c, payout, c.get('user').id)
  if (missing && !latest.transfer_code) {
    // Paystack has no such transfer, so it never went out: free the payout to be sent again.
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE payouts SET transfer_reference = NULL, sent_by = NULL, sent_at = NULL WHERE id = ? AND status = 'pending' AND transfer_code IS NULL").bind(payout.id),
      auditStmt(c, c.get('user').id, 'payout.send_cleared', 'payout', payout.id),
    ])
    return c.json({ payout: payoutPayload((await loadPayout(c, payout.id))!), note: 'Paystack has no record of that transfer, so nothing was sent. You can send it again.' })
  }
  return c.json({ payout: payoutPayload(latest) })
})

/** Turns a withdrawal down (for example, it looks like fraud). The money goes straight back to the wallet. */
ledger.post('/payouts/:id/reject', requireAuth, requireRole('admin'), async (c) => {
  const payout = await loadPayout(c, c.req.param('id'))
  if (!payout) throw notFound('That payout')
  const { reason } = parse(z.object({ reason: z.string().trim().min(3).max(200) }), await jsonBody(c))
  if (payout.status !== 'pending') throw conflict('not_pending', 'This payout is already closed.')
  if (payout.transfer_reference) throw conflict('already_sent', 'This payout was already sent to Paystack, so it cannot be rejected. Use "Check status".')
  await settlePayout(c, payout, 'failed', c.get('user').id, { reason, onlyIfUnsent: true })
  const after = (await loadPayout(c, payout.id))!
  if (after.status !== 'failed') throw conflict('already_sent', 'This payout was just sent to Paystack, so it cannot be rejected. Use "Check status".')
  return c.json({ payout: payoutPayload(after) })
})

/* ----------------------------------------------------------------- banks */

const MOCK_BANKS: PaystackBank[] = [
  { name: 'Access Bank', code: '044' },
  { name: 'First Bank of Nigeria', code: '011' },
  { name: 'Guaranty Trust Bank', code: '058' },
  { name: 'United Bank for Africa', code: '033' },
  { name: 'Zenith Bank', code: '057' },
]
let bankCache: { at: number; banks: PaystackBank[] } | null = null

/** The banks people can withdraw to. With real payments this is Paystack's own list, so every code is valid. */
ledger.get('/banks', requireAuth, async (c) => {
  if (c.env.PAYMENT_PROVIDER !== 'paystack') return c.json({ providerBanks: false, banks: MOCK_BANKS })
  if (!bankCache || Date.now() - bankCache.at > 6 * 60 * 60 * 1000) bankCache = { at: Date.now(), banks: await listBanks(requireSecret(c.env)) }
  return c.json({ providerBanks: true, banks: bankCache.banks })
})

/* ---------------------------------------------------------------- escrow */

ledger.get('/projects/:id/escrow', requireAuth, async (c) => {
  const { project, relations } = await access(c, c.req.param('id'))
  need(relations, 'owner', 'contractor', 'pm', 'admin') // professionals can see the project, not its money
  const query = parse(pageQuery, c.req.query())
  const accountId = await ensureEscrow(c, project.id)

  const [balanceKobo, totals, planned, activity, reservedKobo] = await Promise.all([
    balanceOf(c, accountId),
    first<{ funded: number; released: number; refunded: number }>(
      c.env.DB.prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN e.kind = 'escrow_funding'    THEN p.amount_kobo END), 0) AS funded,
           COALESCE(SUM(CASE WHEN e.kind = 'milestone_release' THEN -p.amount_kobo END), 0) AS released,
           COALESCE(SUM(CASE WHEN e.kind = 'escrow_refund'     THEN -p.amount_kobo END), 0) AS refunded
         FROM postings p JOIN journal_entries e ON e.id = p.entry_id WHERE p.account_id = ?`,
      ).bind(accountId),
    ),
    first<{ planned: number; approved: number }>(
      c.env.DB.prepare(
        `SELECT COALESCE(SUM(amount_kobo), 0) AS planned,
                COALESCE(SUM(CASE WHEN status = 'approved' THEN amount_kobo END), 0) AS approved
           FROM milestones WHERE project_id = ?`,
      ).bind(project.id),
    ),
    activityFor(c, accountId, query.limit, query.offset),
    reservedForOrders(c, project.id),
  ])

  const stillToPay = (planned?.planned ?? 0) - (planned?.approved ?? 0)
  return c.json({
    escrow: {
      balanceKobo,
      fundedKobo: totals?.funded ?? 0,
      releasedKobo: totals?.released ?? 0,
      refundedKobo: totals?.refunded ?? 0,
      plannedKobo: planned?.planned ?? 0,
      approvedKobo: planned?.approved ?? 0,
      /** How much more must be added so every unpaid milestone is covered. */
      shortfallKobo: Math.max(0, stillToPay + reservedKobo - balanceKobo),
      /** Promised to suppliers whose purchase orders are accepted but not yet paid. */
      reservedKobo,
      availableKobo: balanceKobo - reservedKobo,
    },
    activity: activity.map(activityPayload),
  })
})

const moveSchema = z.object({ amountKobo: fields.kobo.min(1, 'Enter an amount.') })

ledger.post('/projects/:id/escrow/fund', requireAuth, async (c) => {
  const user = c.get('user')
  const { project, relations } = await access(c, c.req.param('id'))
  need(relations, 'owner') // only the client who owns the project spends their own money on it
  if (['cancelled', 'completed'].includes(project.status)) throw conflict('project_closed', 'This project is closed, so it cannot be funded.')
  const { amountKobo } = parse(moveSchema, await jsonBody(c))

  const idemHeader = (c.req.header('Idempotency-Key') ?? '').trim().slice(0, 64)
  const key = `escrow-fund:${project.id}:${idemHeader || newId()}`

  const walletId = await ensureWallet(c, user.id)
  const escrowId = await ensureEscrow(c, project.id)
  const balance = await balanceOf(c, walletId)
  if (balance < amountKobo) {
    throw new ApiError(409, 'insufficient_funds', 'Your wallet does not have enough money. Top up first.', { balanceKobo: balance, neededKobo: amountKobo })
  }

  const entry = entryStatements(c, { kind: 'escrow_funding', key, userId: user.id, projectId: project.id, description: 'Funded project escrow' }, [
    { accountId: walletId, amountKobo: -amountKobo },
    { accountId: escrowId, amountKobo },
  ])
  let duplicate = false
  try {
    await c.env.DB.batch([...entry.statements, auditStmt(c, user.id, 'escrow.fund', 'project', project.id, { amountKobo })])
  } catch (error) {
    if (isDuplicateKey(error)) duplicate = true
    else translateLedgerError(error)
  }
  if (!duplicate) {
    await notify(c, [project.contractor_id, project.pm_id], { type: 'escrow', title: `Escrow funded: ${naira(amountKobo)}`, body: `${project.name} now has money held for the work.`, entityType: 'project', entityId: project.id })
  }
  return c.json({ ok: true, duplicate, escrowBalanceKobo: await balanceOf(c, escrowId), walletBalanceKobo: await balanceOf(c, walletId) }, duplicate ? 200 : 201)
})

ledger.post('/projects/:id/escrow/refund', requireAuth, requireRole('admin'), async (c) => {
  const user = c.get('user')
  const { project } = await access(c, c.req.param('id'))
  const body = parse(moveSchema.extend({ reason: z.string().trim().min(3, 'Say why.').max(500) }), await jsonBody(c))

  const escrowId = await ensureEscrow(c, project.id)
  const walletId = await ensureWallet(c, project.owner_id)
  const balance = (await balanceOf(c, escrowId)) - (await reservedForOrders(c, project.id))
  if (balance < body.amountKobo) {
    throw new ApiError(409, 'insufficient_funds', 'The escrow does not hold that much (some of it is set aside for accepted supplier orders).', { balanceKobo: balance })
  }

  const entry = entryStatements(c, { kind: 'escrow_refund', key: `escrow-refund:${newId()}`, userId: user.id, projectId: project.id, description: body.reason }, [
    { accountId: escrowId, amountKobo: -body.amountKobo },
    { accountId: walletId, amountKobo: body.amountKobo },
  ])
  try {
    await c.env.DB.batch([...entry.statements, auditStmt(c, user.id, 'escrow.refund', 'project', project.id, { amountKobo: body.amountKobo, reason: body.reason })])
  } catch (error) {
    translateLedgerError(error)
  }
  await notify(c, [project.owner_id], { type: 'escrow', title: `Refund received: ${naira(body.amountKobo)}`, body: `${body.reason}. The money is back in your wallet.`, entityType: 'wallet' })
  return c.json({ ok: true, escrowBalanceKobo: await balanceOf(c, escrowId) })
})

/* ------------------------------------------- approving a milestone = paying */

export const feeBps = (env: Env) => {
  const value = Number.parseInt(env.PLATFORM_FEE_BPS ?? '0', 10)
  return Number.isFinite(value) ? Math.min(Math.max(value, 0), MAX_FEE_BPS) : 0
}
export const feeFor = (amountKobo: number, bps: number) => Math.floor((amountKobo * bps) / 10_000)

/**
 * Money in a project's escrow that is already promised to suppliers: accepted purchase orders that have not been
 * paid yet. Milestones and refunds can only use what is left over, so a supplier's order is never undermined.
 */
export async function reservedForOrders(c: Ctx, projectId: string): Promise<number> {
  const row = await first<{ v: number }>(
    c.env.DB.prepare("SELECT COALESCE(SUM(order_total_kobo), 0) AS v FROM material_requests WHERE project_id = ? AND status IN ('ordered','delivered')").bind(projectId),
  )
  return row?.v ?? 0
}

/**
 * Approves a milestone AND pays the contractor in a single transaction:
 * either both happen or neither does. Called by POST /milestones/:id/approve.
 */
export async function approveAndRelease(c: Ctx, milestone: MilestoneRow, project: ProjectRow) {
  if (!project.contractor_id) throw conflict('no_contractor', 'Assign a contractor to this project before approving payment.')

  const escrowId = await ensureEscrow(c, project.id)
  const contractorWalletId = await ensureWallet(c, project.contractor_id)
  const reserved = await reservedForOrders(c, project.id)
  const escrowBalance = (await balanceOf(c, escrowId)) - reserved
  if (escrowBalance < milestone.amount_kobo) {
    throw new ApiError(409, 'escrow_underfunded', 'The project escrow does not hold enough to pay this milestone. Add funds first.', {
      balanceKobo: escrowBalance,
      reservedKobo: reserved,
      neededKobo: milestone.amount_kobo,
      shortfallKobo: milestone.amount_kobo - escrowBalance,
    })
  }

  const fee = feeFor(milestone.amount_kobo, feeBps(c.env))
  const paid = milestone.amount_kobo - fee
  const lines: Line[] = [
    { accountId: escrowId, amountKobo: -milestone.amount_kobo },
    { accountId: contractorWalletId, amountKobo: paid },
  ]
  if (fee > 0) lines.push({ accountId: SYS_FEES, amountKobo: fee })

  const entry = entryStatements(
    c,
    { kind: 'milestone_release', key: `release:${milestone.id}`, userId: c.get('user').id, projectId: project.id, milestoneId: milestone.id, description: `Milestone paid: ${milestone.title}` },
    lines,
    true, // only if the status change just below really happened
  )

  const stamp = now()
  let results
  try {
    results = await c.env.DB.batch([
      c.env.DB.prepare("UPDATE milestones SET status = 'approved', approved_at = ?, updated_at = ? WHERE id = ? AND status = 'under_review'").bind(stamp, stamp, milestone.id),
      ...entry.statements,
      auditStmt(c, c.get('user').id, 'milestone.approve', 'milestone', milestone.id, { amountKobo: milestone.amount_kobo, feeKobo: fee, paidKobo: paid }, true),
    ])
  } catch (error) {
    if (isDuplicateKey(error)) throw conflict('invalid_state', 'This milestone has already been paid.')
    translateLedgerError(error)
  }
  if (results[0]!.meta.changes !== 1) throw conflict('invalid_state', 'Someone else just changed this milestone. Reload and try again.')

  return { amountKobo: milestone.amount_kobo, feeKobo: fee, paidKobo: paid }
}

/**
 * Closes a dispute and moves the milestone's money, all in ONE transaction: the dispute is marked resolved, the
 * milestone moves on, and a single balanced ledger entry pays the contractor and/or returns money to the client.
 * Either every part happens or none does, and a second attempt can never pay again.
 *
 *   release  the contractor is paid the whole milestone (less the platform fee), as if the client had approved it
 *   refund   the whole milestone amount goes back to the client's wallet; the milestone stays closed as "disputed"
 *   split    contractorBps of the amount is paid to the contractor (less fee), the rest goes back to the client
 *   dismiss  no money moves; the milestone returns to where it was and the client can approve or reject as normal
 */
export interface DisputeSettlement {
  disputeId: string
  outcome: 'release' | 'refund' | 'split' | 'dismiss'
  note: string
  contractorBps: number | null
  /** The milestone's status before the dispute, restored on "dismiss". */
  restoreStatus: MilestoneRow['status']
}

export async function settleDispute(c: Ctx, milestone: MilestoneRow, project: ProjectRow, s: DisputeSettlement) {
  const actor = c.get('user').id
  const amount = milestone.amount_kobo
  let pay = 0
  let refund = 0
  if (s.outcome === 'release') pay = amount
  else if (s.outcome === 'refund') refund = amount
  else if (s.outcome === 'split') {
    pay = Math.floor((amount * (s.contractorBps ?? 0)) / 10_000)
    refund = amount - pay
  }
  const fee = pay > 0 ? feeFor(pay, feeBps(c.env)) : 0
  if (pay > 0 && !project.contractor_id) throw conflict('no_contractor', 'This project has no contractor to pay.')

  const finalStatus = s.outcome === 'dismiss' ? s.restoreStatus : s.outcome === 'refund' ? 'disputed' : 'approved'
  const stamp = now()
  const statements = [
    c.env.DB.prepare(
      `UPDATE disputes SET status = 'resolved', resolution = ?, resolution_note = ?, contractor_bps = ?, pay_kobo = ?, refund_kobo = ?,
              resolved_by = ?, resolved_at = ?, updated_at = ? WHERE id = ? AND status = 'open'`,
    ).bind(s.outcome, s.note, s.outcome === 'split' ? s.contractorBps : null, s.outcome === 'dismiss' ? null : pay, s.outcome === 'dismiss' ? null : refund, actor, stamp, stamp, s.disputeId),
    c.env.DB.prepare(
      `UPDATE milestones SET status = ?, ${finalStatus === 'approved' ? 'approved_at = ?, ' : ''}updated_at = ? WHERE id = ? AND status = 'disputed' AND changes() > 0`,
    ).bind(...(finalStatus === 'approved' ? [finalStatus, stamp, stamp, milestone.id] : [finalStatus, stamp, milestone.id])),
  ]

  if (s.outcome !== 'dismiss' && amount > 0) {
    const escrowId = await ensureEscrow(c, project.id)
    const balance = (await balanceOf(c, escrowId)) - (await reservedForOrders(c, project.id))
    if (balance < amount) {
      throw new ApiError(409, 'escrow_underfunded', 'The project escrow does not hold enough to settle this dispute.', { balanceKobo: balance, neededKobo: amount, shortfallKobo: amount - balance })
    }
    const lines: Line[] = [{ accountId: escrowId, amountKobo: -amount }]
    if (pay - fee > 0) lines.push({ accountId: await ensureWallet(c, project.contractor_id!), amountKobo: pay - fee })
    if (fee > 0) lines.push({ accountId: SYS_FEES, amountKobo: fee })
    if (refund > 0) lines.push({ accountId: await ensureWallet(c, project.owner_id), amountKobo: refund })
    const entry = entryStatements(
      c,
      {
        kind: pay === 0 ? 'escrow_refund' : 'milestone_release',
        key: `dispute:${s.disputeId}`,
        userId: actor,
        projectId: project.id,
        milestoneId: milestone.id,
        description: `Dispute resolved (${s.outcome}): ${milestone.title}`,
      },
      lines,
      true, // only if the milestone really moved just above
    )
    statements.push(...entry.statements)
  }
  statements.push(auditStmt(c, actor, 'dispute.resolve', 'dispute', s.disputeId, { outcome: s.outcome, payKobo: pay, feeKobo: fee, refundKobo: refund, note: s.note }, true))

  let results
  try {
    results = await c.env.DB.batch(statements)
  } catch (error) {
    if (isDuplicateKey(error)) throw conflict('already_resolved', 'This dispute has already been settled.')
    translateLedgerError(error)
  }
  if (results[0]!.meta.changes !== 1 || results[1]!.meta.changes !== 1) {
    throw conflict('already_resolved', 'This dispute was just settled by someone else. Reload to see the result.')
  }
  return { payKobo: pay, feeKobo: fee, paidKobo: pay - fee, refundKobo: refund }
}

/**
 * Pays a supplier for a verified delivery, from the project escrow, in ONE transaction: the order is marked
 * verified, the supplier's wallet is credited (less the platform fee) and the books stay balanced. The key
 * `po:<request id>` means an order can only ever be paid once.
 */
export async function settleMaterialOrder(c: Ctx, order: { id: string; title: string; supplier_id: string; order_total_kobo: number }, project: ProjectRow) {
  const actor = c.get('user').id
  const total = order.order_total_kobo
  const escrowId = await ensureEscrow(c, project.id)
  const balance = await balanceOf(c, escrowId)
  if (balance < total) {
    throw new ApiError(409, 'escrow_underfunded', 'The project escrow does not hold enough to pay this supplier. Add funds first.', { balanceKobo: balance, neededKobo: total, shortfallKobo: total - balance })
  }
  const fee = feeFor(total, feeBps(c.env))
  const lines: Line[] = [{ accountId: escrowId, amountKobo: -total }]
  if (total - fee > 0) lines.push({ accountId: await ensureWallet(c, order.supplier_id), amountKobo: total - fee })
  if (fee > 0) lines.push({ accountId: SYS_FEES, amountKobo: fee })

  const entry = entryStatements(
    c,
    { kind: 'milestone_release', key: `po:${order.id}`, userId: actor, projectId: project.id, description: `Materials delivered: ${order.title}` },
    lines,
    true, // only if the order really moved to "verified" just above
  )
  const stamp = now()
  let results
  try {
    results = await c.env.DB.batch([
      c.env.DB.prepare("UPDATE material_requests SET status = 'verified', verified_at = ?, updated_at = ? WHERE id = ? AND status = 'delivered'").bind(stamp, stamp, order.id),
      ...entry.statements,
      auditStmt(c, actor, 'procurement.pay_supplier', 'project', project.id, { requestId: order.id, totalKobo: total, feeKobo: fee }, true),
    ])
  } catch (error) {
    if (isDuplicateKey(error)) throw conflict('already_paid', 'This order has already been paid.')
    translateLedgerError(error)
  }
  if (results[0]!.meta.changes !== 1) throw conflict('invalid_state', 'This order is not waiting for delivery approval.')
  return { totalKobo: total, feeKobo: fee, paidKobo: total - fee }
}

/* ----------------------------------------------------------------- admin */

ledger.get('/admin/ledger/summary', requireAuth, requireRole('admin'), async (c) => {
  const [byKind, unbalanced, drift, grand] = await Promise.all([
    all<{ kind: string; accounts: number; total: number }>(
      c.env.DB.prepare('SELECT kind, COUNT(*) AS accounts, COALESCE(SUM(balance_kobo), 0) AS total FROM ledger_accounts GROUP BY kind'),
    ),
    first<{ n: number }>(c.env.DB.prepare('SELECT COUNT(*) AS n FROM (SELECT entry_id FROM postings GROUP BY entry_id HAVING SUM(amount_kobo) != 0)')),
    first<{ n: number }>(
      c.env.DB.prepare(
        'SELECT COUNT(*) AS n FROM ledger_accounts a WHERE a.balance_kobo != COALESCE((SELECT SUM(amount_kobo) FROM postings WHERE account_id = a.id), 0)',
      ),
    ),
    first<{ total: number }>(c.env.DB.prepare('SELECT COALESCE(SUM(balance_kobo), 0) AS total FROM ledger_accounts')),
  ])

  const checks = {
    unbalancedEntries: unbalanced?.n ?? 0, // entries whose postings do not add up to zero
    balanceMismatches: drift?.n ?? 0, // accounts whose stored balance differs from their postings
    totalOfAllAccountsKobo: grand?.total ?? 0, // must be exactly zero: money is only ever moved
  }
  return c.json({
    ok: checks.unbalancedEntries === 0 && checks.balanceMismatches === 0 && checks.totalOfAllAccountsKobo === 0,
    checks,
    accounts: byKind.map((row) => ({ kind: row.kind, accounts: row.accounts, totalKobo: row.total })),
  })
})

ledger.get('/admin/ledger/entries', requireAuth, requireRole('admin'), async (c) => {
  const query = parse(pageQuery.extend({ projectId: z.string().trim().max(64).optional(), kind: z.string().trim().max(40).optional() }), c.req.query())
  const where: string[] = []
  const binds: unknown[] = []
  if (query.projectId) (where.push('e.project_id = ?'), binds.push(query.projectId))
  if (query.kind) (where.push('e.kind = ?'), binds.push(query.kind))

  const entries = await all<{ id: string; kind: string; project_id: string | null; milestone_id: string | null; user_id: string | null; description: string | null; created_at: string }>(
    c.env.DB.prepare(`SELECT e.* FROM journal_entries e ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY e.created_at DESC, e.rowid DESC LIMIT ? OFFSET ?`).bind(
      ...binds,
      query.limit,
      query.offset,
    ),
  )
  // One query for every entry's postings (not one per entry). At most 100 entries, within D1's bind limit.
  const postingRows = entries.length
    ? await all<{ entry_id: string; account_id: string; kind: string; amount_kobo: number }>(
        c.env.DB.prepare(
          `SELECT p.entry_id, p.account_id, a.kind, p.amount_kobo FROM postings p JOIN ledger_accounts a ON a.id = p.account_id
            WHERE p.entry_id IN (${entries.map(() => '?').join(',')}) ORDER BY p.id`,
        ).bind(...entries.map((e) => e.id)),
      )
    : []
  const result = []
  for (const entry of entries) {
    const lines = postingRows.filter((row) => row.entry_id === entry.id)
    result.push({
      id: entry.id,
      kind: entry.kind,
      projectId: entry.project_id,
      milestoneId: entry.milestone_id,
      userId: entry.user_id,
      description: entry.description,
      createdAt: entry.created_at,
      postings: lines.map((l) => ({ accountId: l.account_id, accountKind: l.kind, amountKobo: l.amount_kobo })),
    })
  }
  return c.json({ entries: result, limit: query.limit, offset: query.offset })
})

