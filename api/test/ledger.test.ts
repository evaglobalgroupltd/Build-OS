import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'

import { feeBps, feeFor } from '../src/ledger'
import { hmacHex, newId } from '../src/lib'
import { call, fundEscrow, makeAdmin, makeUserWithRole, signUp, topUp } from './helpers'

const NAIRA = 100 // kobo per naira
const post = (path: string, token: string, body?: unknown, headers?: Record<string, string>) => call(path, { method: 'POST', token, body, headers })
const walletOf = async (token: string) => (await call('/api/wallet', { token })).body.balanceKobo as number
const escrowOf = async (token: string, projectId: string) => (await call(`/api/projects/${projectId}/escrow`, { token })).body.escrow

/** A project with a milestone that is verified and waiting for the client's approval. */
async function readyToApprove(amountKobo = 1_000_000 * NAIRA) {
  const admin = await makeAdmin()
  const client = await signUp({ role: 'client' })
  const contractor = await signUp({ role: 'contractor' })
  const pm = await makeUserWithRole(admin, 'project_manager')

  const projectId = (await post('/api/projects', client.accessToken, { name: 'Escrow Test Build', budgetKobo: amountKobo * 3 })).body.project.id as string
  await call(`/api/projects/${projectId}/contractor`, { method: 'PUT', token: client.accessToken, body: { contractorId: contractor.user.id } })
  await call(`/api/projects/${projectId}/pm`, { method: 'PUT', token: admin.accessToken, body: { pmId: pm.id } })
  const milestoneId = (await post(`/api/projects/${projectId}/milestones`, client.accessToken, { title: 'Foundation', amountKobo })).body.milestone.id as string

  await post(`/api/milestones/${milestoneId}/start`, contractor.accessToken)
  const evidence = await post(`/api/milestones/${milestoneId}/evidence`, contractor.accessToken, { kind: 'note', title: 'Slab poured' })
  await post(`/api/milestones/${milestoneId}/submit`, contractor.accessToken)
  await call(`/api/evidence/${evidence.body.evidence.id}/review`, { method: 'PATCH', token: pm.accessToken, body: { status: 'verified' } })
  await post(`/api/milestones/${milestoneId}/verify`, pm.accessToken)
  return { admin, client, contractor, pm, projectId, milestoneId, amountKobo }
}

/** The books must always balance. Called after the trickiest tests. */
async function expectBooksBalance(adminToken: string) {
  const summary = await call('/api/admin/ledger/summary', { token: adminToken })
  expect(summary.body.checks).toEqual({ unbalancedEntries: 0, balanceMismatches: 0, totalOfAllAccountsKobo: 0 })
  expect(summary.body.ok).toBe(true)
}

describe('fees', () => {
  it('rounds down to a whole kobo and never takes more than 20%', () => {
    expect(feeFor(1_000_000_000, 250)).toBe(25_000_000)
    expect(feeFor(999, 250)).toBe(24) // 24.975 -> 24, never rounds up
    expect(feeFor(1, 250)).toBe(0)
    expect(feeBps({ PLATFORM_FEE_BPS: '9999' } as never)).toBe(2000)
    expect(feeBps({ PLATFORM_FEE_BPS: '-5' } as never)).toBe(0)
    expect(feeBps({ PLATFORM_FEE_BPS: 'abc' } as never)).toBe(0)
    expect(feeBps({ PLATFORM_FEE_BPS: '250' } as never)).toBe(250)
  })
})

describe('topping up a wallet', () => {
  it('credits the wallet once the payment succeeds, and not before', async () => {
    const user = await signUp()
    expect(await walletOf(user.accessToken)).toBe(0)
    const started = await post('/api/wallet/fund', user.accessToken, { amountKobo: 50_000 * NAIRA })
    expect(started.status).toBe(201)
    expect(started.body.payment.status).toBe('pending')
    expect(started.body.checkoutUrl).toContain('/mock-checkout/')
    expect(await walletOf(user.accessToken)).toBe(0) // pending money is not spendable

    const done = await post(`/api/payments/${started.body.payment.id}/mock-complete`, user.accessToken, { outcome: 'success' })
    expect(done.body.payment.status).toBe('succeeded')
    expect(await walletOf(user.accessToken)).toBe(50_000 * NAIRA)

    const activity = (await call('/api/wallet', { token: user.accessToken })).body.activity
    expect(activity[0]).toMatchObject({ amountKobo: 50_000 * NAIRA, kind: 'wallet_funding' })
  })

  it('credits nothing when the payment fails', async () => {
    const user = await signUp()
    const started = await post('/api/wallet/fund', user.accessToken, { amountKobo: 20_000 * NAIRA })
    const failed = await post(`/api/payments/${started.body.payment.id}/mock-complete`, user.accessToken, { outcome: 'failed' })
    expect(failed.body.payment.status).toBe('failed')
    expect(await walletOf(user.accessToken)).toBe(0)
    // A payment that failed cannot be turned into a success afterwards.
    await post(`/api/payments/${started.body.payment.id}/mock-complete`, user.accessToken, { outcome: 'success' })
    expect(await walletOf(user.accessToken)).toBe(0)
  })

  it('credits only once even if the same payment is settled many times, at once', async () => {
    const user = await signUp()
    const started = await post('/api/wallet/fund', user.accessToken, { amountKobo: 10_000 * NAIRA })
    const id = started.body.payment.id
    await Promise.all([1, 2, 3, 4].map(() => post(`/api/payments/${id}/mock-complete`, user.accessToken, { outcome: 'success' })))
    expect(await walletOf(user.accessToken)).toBe(10_000 * NAIRA)
  })

  it('rejects silly amounts', async () => {
    const user = await signUp()
    for (const amountKobo of [0, -100, 5_000, 10_000_000_001, 100.5, '1000', null]) {
      expect((await post('/api/wallet/fund', user.accessToken, { amountKobo })).status).toBe(400)
    }
  })

  it('keeps payments private, and admins have no wallet', async () => {
    const user = await signUp()
    const other = await signUp()
    const admin = await makeAdmin()
    const started = await post('/api/wallet/fund', user.accessToken, { amountKobo: 10_000 * NAIRA })
    expect((await call(`/api/payments/${started.body.payment.id}`, { token: other.accessToken })).status).toBe(404)
    expect((await post(`/api/payments/${started.body.payment.id}/mock-complete`, other.accessToken, { outcome: 'success' })).status).toBe(404)
    expect((await call(`/api/payments/${started.body.payment.id}`, { token: admin.accessToken })).status).toBe(200)
    expect((await call('/api/wallet', { token: admin.accessToken })).status).toBe(403)
    expect((await post('/api/wallet/fund', admin.accessToken, { amountKobo: 10_000 * NAIRA })).status).toBe(403)
  })

  it('refuses the mock completion endpoint in production', async () => {
    const user = await signUp()
    const started = await post('/api/wallet/fund', user.accessToken, { amountKobo: 10_000 * NAIRA })
    const original = env.ENVIRONMENT
    ;(env as { ENVIRONMENT: string }).ENVIRONMENT = 'production'
    try {
      expect((await post(`/api/payments/${started.body.payment.id}/mock-complete`, user.accessToken, { outcome: 'success' })).status).toBe(404)
    } finally {
      ;(env as { ENVIRONMENT: string }).ENVIRONMENT = original
    }
    expect(await walletOf(user.accessToken)).toBe(0)
  })
})

describe('payment webhook', () => {
  const send = async (payload: unknown, signature?: string) => {
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload)
    return call('/api/webhooks/payments', {
      method: 'POST',
      rawBody: raw,
      headers: { 'X-Signature': signature ?? (await hmacHex(env.PAYMENT_WEBHOOK_SECRET, raw)) },
    })
  }

  it('settles a payment when correctly signed, and a replay changes nothing', async () => {
    const user = await signUp()
    const started = await post('/api/wallet/fund', user.accessToken, { amountKobo: 30_000 * NAIRA })
    const reference = started.body.payment.reference
    expect((await send({ reference, status: 'success' })).status).toBe(200)
    expect(await walletOf(user.accessToken)).toBe(30_000 * NAIRA)
    expect((await send({ reference, status: 'success' })).status).toBe(200) // provider retries are normal
    expect(await walletOf(user.accessToken)).toBe(30_000 * NAIRA)
  })

  it('refuses unsigned, wrongly signed and tampered requests, and credits nothing', async () => {
    const user = await signUp()
    const started = await post('/api/wallet/fund', user.accessToken, { amountKobo: 30_000 * NAIRA })
    const reference = started.body.payment.reference
    const body = JSON.stringify({ reference, status: 'success' })

    expect((await call('/api/webhooks/payments', { method: 'POST', rawBody: body })).status).toBe(401)
    expect((await send(body, 'deadbeef')).status).toBe(401)
    expect((await send(body, await hmacHex('some-other-secret', body))).status).toBe(401)
    // A valid signature for a DIFFERENT body must not authorise this one.
    const otherSignature = await hmacHex(env.PAYMENT_WEBHOOK_SECRET, JSON.stringify({ reference, status: 'failed' }))
    expect((await send(body, otherSignature)).status).toBe(401)
    expect(await walletOf(user.accessToken)).toBe(0)
  })

  it('ignores interim events such as "pending", so a payment that can still succeed is never failed', async () => {
    const user = await signUp()
    const started = await post('/api/wallet/fund', user.accessToken, { amountKobo: 30_000 * NAIRA })
    const reference = started.body.payment.reference
    expect((await send({ reference, status: 'pending' })).status).toBe(200)
    expect((await call(`/api/payments/${started.body.payment.id}`, { token: user.accessToken })).body.payment.status).toBe('pending')
    expect((await send({ reference, status: 'success' })).status).toBe(200)
    expect(await walletOf(user.accessToken)).toBe(30_000 * NAIRA)
  })

  it('refuses to credit a payment when the provider reports a different amount', async () => {
    const user = await signUp()
    const started = await post('/api/wallet/fund', user.accessToken, { amountKobo: 30_000 * NAIRA })
    const reference = started.body.payment.reference
    expect((await send({ reference, status: 'success', amountKobo: 1_000 * NAIRA })).status).toBe(422)
    expect(await walletOf(user.accessToken)).toBe(0)
  })

  it('acknowledges unknown references and rejects broken bodies', async () => {
    expect((await send({ reference: 'nope', status: 'success' })).status).toBe(200)
    expect((await send('{not json')).status).toBe(400)
  })
})

describe('funding a project escrow', () => {
  async function client() {
    const admin = await makeAdmin()
    const owner = await signUp({ role: 'client' })
    const projectId = (await post('/api/projects', owner.accessToken, { name: 'Funded Project' })).body.project.id as string
    return { admin, owner, projectId }
  }

  it('moves money from the wallet into escrow without creating or losing any', async () => {
    const { admin, owner, projectId } = await client()
    await topUp(owner.accessToken, 100_000 * NAIRA)
    const res = await post(`/api/projects/${projectId}/escrow/fund`, owner.accessToken, { amountKobo: 40_000 * NAIRA })
    expect(res.status).toBe(201)
    expect(res.body.walletBalanceKobo).toBe(60_000 * NAIRA)
    expect(res.body.escrowBalanceKobo).toBe(40_000 * NAIRA)
    expect((await escrowOf(owner.accessToken, projectId)).fundedKobo).toBe(40_000 * NAIRA)
    await expectBooksBalance(admin.accessToken)
  })

  it('refuses when the wallet is short, and nothing moves', async () => {
    const { owner, projectId } = await client()
    await topUp(owner.accessToken, 10_000 * NAIRA)
    const res = await post(`/api/projects/${projectId}/escrow/fund`, owner.accessToken, { amountKobo: 10_000 * NAIRA + 1 })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('insufficient_funds')
    expect(await walletOf(owner.accessToken)).toBe(10_000 * NAIRA)
    expect((await escrowOf(owner.accessToken, projectId)).balanceKobo).toBe(0)
  })

  it('is safe to retry: the same Idempotency-Key moves the money once', async () => {
    const { owner, projectId } = await client()
    await topUp(owner.accessToken, 50_000 * NAIRA)
    const headers = { 'Idempotency-Key': 'retry-me-123' }
    const first = await post(`/api/projects/${projectId}/escrow/fund`, owner.accessToken, { amountKobo: 10_000 * NAIRA }, headers)
    const again = await post(`/api/projects/${projectId}/escrow/fund`, owner.accessToken, { amountKobo: 10_000 * NAIRA }, headers)
    expect(first.status).toBe(201)
    expect(again.status).toBe(200)
    expect(again.body.duplicate).toBe(true)
    expect((await escrowOf(owner.accessToken, projectId)).balanceKobo).toBe(10_000 * NAIRA)
  })

  it('lets only the owner fund it, and only while the project is open', async () => {
    const { admin, owner, projectId } = await client()
    const contractor = await signUp({ role: 'contractor' })
    const stranger = await signUp({ role: 'client' })
    await call(`/api/projects/${projectId}/contractor`, { method: 'PUT', token: owner.accessToken, body: { contractorId: contractor.user.id } })
    await topUp(owner.accessToken, 20_000 * NAIRA)
    await topUp(contractor.accessToken, 20_000 * NAIRA)
    expect((await post(`/api/projects/${projectId}/escrow/fund`, contractor.accessToken, { amountKobo: 5_000 * NAIRA })).status).toBe(403)
    expect((await post(`/api/projects/${projectId}/escrow/fund`, admin.accessToken, { amountKobo: 5_000 * NAIRA })).status).toBe(403)
    expect((await post(`/api/projects/${projectId}/escrow/fund`, stranger.accessToken, { amountKobo: 5_000 * NAIRA })).status).toBe(404)
    for (const amountKobo of [0, -5, 1.5]) {
      expect((await post(`/api/projects/${projectId}/escrow/fund`, owner.accessToken, { amountKobo })).status).toBe(400)
    }
    await call(`/api/projects/${projectId}`, { method: 'PATCH', token: owner.accessToken, body: { status: 'cancelled' } })
    expect((await post(`/api/projects/${projectId}/escrow/fund`, owner.accessToken, { amountKobo: 5_000 * NAIRA })).status).toBe(409)
  })

  it('shows escrow figures only to people who should see money', async () => {
    const { owner, projectId } = await client()
    const contractor = await signUp({ role: 'contractor' })
    const architect = await signUp({ role: 'professional' })
    const stranger = await signUp({ role: 'client' })
    await call(`/api/projects/${projectId}/contractor`, { method: 'PUT', token: owner.accessToken, body: { contractorId: contractor.user.id } })
    await post(`/api/projects/${projectId}/members`, owner.accessToken, { userId: architect.user.id })
    expect((await call(`/api/projects/${projectId}/escrow`, { token: owner.accessToken })).status).toBe(200)
    expect((await call(`/api/projects/${projectId}/escrow`, { token: contractor.accessToken })).status).toBe(200)
    expect((await call(`/api/projects/${projectId}/escrow`, { token: architect.accessToken })).status).toBe(403)
    expect((await call(`/api/projects/${projectId}/escrow`, { token: stranger.accessToken })).status).toBe(404)
  })
})

describe('approving a milestone pays the contractor', () => {
  it('releases the money, takes the fee, and the books still balance', async () => {
    const ctx = await readyToApprove(1_000_000 * NAIRA)
    await fundEscrow(ctx.client.accessToken, ctx.projectId, 1_000_000 * NAIRA)

    const approved = await post(`/api/milestones/${ctx.milestoneId}/approve`, ctx.client.accessToken)
    expect(approved.status).toBe(200)
    expect(approved.body.milestone.status).toBe('approved')
    // 2.5% fee (set for the tests): ₦25,000 of ₦1,000,000 stays with the platform.
    expect(approved.body.release).toEqual({ amountKobo: 1_000_000 * NAIRA, feeKobo: 25_000 * NAIRA, paidKobo: 975_000 * NAIRA })

    expect(await walletOf(ctx.contractor.accessToken)).toBe(975_000 * NAIRA)
    const escrow = await escrowOf(ctx.client.accessToken, ctx.projectId)
    expect(escrow.balanceKobo).toBe(0)
    expect(escrow.releasedKobo).toBe(1_000_000 * NAIRA)
    expect(escrow.approvedKobo).toBe(1_000_000 * NAIRA)

    // The release is one balanced journal entry: escrow -, contractor +, platform fees +.
    const entries = await call(`/api/admin/ledger/entries?projectId=${ctx.projectId}&kind=milestone_release`, { token: ctx.admin.accessToken })
    expect(entries.body.entries).toHaveLength(1)
    const postings = entries.body.entries[0].postings as { amountKobo: number; accountKind: string }[]
    expect(postings.reduce((sum, p) => sum + p.amountKobo, 0)).toBe(0)
    expect(postings.map((p) => p.accountKind).sort()).toEqual(['platform_fees', 'project_escrow', 'user_wallet'])
    await expectBooksBalance(ctx.admin.accessToken)
  })

  it('will not approve when escrow cannot cover it, leaves the milestone waiting, then works once funded', async () => {
    const ctx = await readyToApprove(500_000 * NAIRA)
    await fundEscrow(ctx.client.accessToken, ctx.projectId, 200_000 * NAIRA)

    const short = await post(`/api/milestones/${ctx.milestoneId}/approve`, ctx.client.accessToken)
    expect(short.status).toBe(409)
    expect(short.body.error.code).toBe('escrow_underfunded')
    expect(short.body.error.details.shortfallKobo).toBe(300_000 * NAIRA)
    expect((await call(`/api/projects/${ctx.projectId}`, { token: ctx.client.accessToken })).body.milestones[0].status).toBe('under_review')
    expect(await walletOf(ctx.contractor.accessToken)).toBe(0)
    expect((await escrowOf(ctx.client.accessToken, ctx.projectId)).shortfallKobo).toBe(300_000 * NAIRA)

    await fundEscrow(ctx.client.accessToken, ctx.projectId, 300_000 * NAIRA)
    expect((await post(`/api/milestones/${ctx.milestoneId}/approve`, ctx.client.accessToken)).status).toBe(200)
    expect(await walletOf(ctx.contractor.accessToken)).toBe(487_500 * NAIRA)
  })

  it('pays the contractor exactly once when two approvals arrive together', async () => {
    const ctx = await readyToApprove(100_000 * NAIRA)
    await fundEscrow(ctx.client.accessToken, ctx.projectId, 300_000 * NAIRA) // plenty: a double payment would be possible
    const results = await Promise.all([1, 2, 3].map(() => post(`/api/milestones/${ctx.milestoneId}/approve`, ctx.client.accessToken)))
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409])
    expect(await walletOf(ctx.contractor.accessToken)).toBe(97_500 * NAIRA)
    expect((await escrowOf(ctx.client.accessToken, ctx.projectId)).balanceKobo).toBe(200_000 * NAIRA)
    await expectBooksBalance(ctx.admin.accessToken)
  })

  it('cannot pay a milestone twice by approving again later', async () => {
    const ctx = await readyToApprove(100_000 * NAIRA)
    await fundEscrow(ctx.client.accessToken, ctx.projectId, 300_000 * NAIRA)
    await post(`/api/milestones/${ctx.milestoneId}/approve`, ctx.client.accessToken)
    expect((await post(`/api/milestones/${ctx.milestoneId}/approve`, ctx.client.accessToken)).status).toBe(409)
    expect(await walletOf(ctx.contractor.accessToken)).toBe(97_500 * NAIRA)
  })

  it('refuses to approve a project that has no contractor to pay', async () => {
    const ctx = await readyToApprove(100_000 * NAIRA)
    await fundEscrow(ctx.client.accessToken, ctx.projectId, 100_000 * NAIRA)
    await call(`/api/projects/${ctx.projectId}/contractor`, { method: 'PUT', token: ctx.client.accessToken, body: { contractorId: null } })
    const res = await post(`/api/milestones/${ctx.milestoneId}/approve`, ctx.client.accessToken)
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('no_contractor')
  })

  it('records the payment in the audit trail with the amounts', async () => {
    const ctx = await readyToApprove(100_000 * NAIRA)
    await fundEscrow(ctx.client.accessToken, ctx.projectId, 100_000 * NAIRA)
    await post(`/api/milestones/${ctx.milestoneId}/approve`, ctx.client.accessToken)
    const audit = await call(`/api/admin/audit?entityType=milestone&entityId=${ctx.milestoneId}&action=milestone.approve`, { token: ctx.admin.accessToken })
    expect(audit.body.entries).toHaveLength(1)
    expect(audit.body.entries[0].details).toMatchObject({ amountKobo: 100_000 * NAIRA, feeKobo: 2_500 * NAIRA, paidKobo: 97_500 * NAIRA })
  })
})

describe('withdrawing money', () => {
  const bank = { bankName: 'GTBank', accountNumber: '0123456789', accountName: 'Obi Builders Ltd' }

  async function earner() {
    const ctx = await readyToApprove(100_000 * NAIRA)
    await fundEscrow(ctx.client.accessToken, ctx.projectId, 100_000 * NAIRA)
    await post(`/api/milestones/${ctx.milestoneId}/approve`, ctx.client.accessToken)
    return ctx // contractor now holds ₦97,500
  }

  it('takes the money out of the wallet straight away and keeps only the last four digits', async () => {
    const ctx = await earner()
    const res = await post('/api/wallet/withdraw', ctx.contractor.accessToken, { amountKobo: 40_000 * NAIRA, ...bank })
    expect(res.status).toBe(201)
    expect(res.body.payout).toMatchObject({ status: 'pending', accountLast4: '6789', amountKobo: 40_000 * NAIRA })
    expect(JSON.stringify(res.body)).not.toContain('0123456789')
    expect(await walletOf(ctx.contractor.accessToken)).toBe(57_500 * NAIRA)
  })

  it('cannot withdraw more than the wallet holds, even with several requests at once', async () => {
    const ctx = await earner()
    const results = await Promise.all([1, 2, 3].map(() => post('/api/wallet/withdraw', ctx.contractor.accessToken, { amountKobo: 50_000 * NAIRA, ...bank })))
    expect(results.filter((r) => r.status === 201)).toHaveLength(1) // ₦97,500 only covers one ₦50,000 payout
    expect(results.filter((r) => r.status === 409)).toHaveLength(2)
    expect(await walletOf(ctx.contractor.accessToken)).toBe(47_500 * NAIRA)
    await expectBooksBalance(ctx.admin.accessToken)
  })

  it('validates the request', async () => {
    const ctx = await earner()
    const token = ctx.contractor.accessToken
    expect((await post('/api/wallet/withdraw', token, { amountKobo: 1_000_000 * NAIRA, ...bank })).status).toBe(409)
    expect((await post('/api/wallet/withdraw', token, { amountKobo: 5_000, ...bank })).status).toBe(400)
    expect((await post('/api/wallet/withdraw', token, { amountKobo: 10_000 * NAIRA, ...bank, accountNumber: '123' })).status).toBe(400)
    expect((await post('/api/wallet/withdraw', token, { amountKobo: 10_000 * NAIRA, ...bank, accountNumber: 'abcdefghij' })).status).toBe(400)
    expect(await walletOf(token)).toBe(97_500 * NAIRA)
  })

  it('marks a payout paid, and puts the money back if the bank transfer fails', async () => {
    const ctx = await earner()
    const paid = await post('/api/wallet/withdraw', ctx.contractor.accessToken, { amountKobo: 30_000 * NAIRA, ...bank })
    const failed = await post('/api/wallet/withdraw', ctx.contractor.accessToken, { amountKobo: 20_000 * NAIRA, ...bank })
    expect(await walletOf(ctx.contractor.accessToken)).toBe(47_500 * NAIRA)

    // Only an admin can record the bank's answer.
    expect((await post(`/api/payouts/${paid.body.payout.id}/mock-complete`, ctx.contractor.accessToken, { outcome: 'success' })).status).toBe(403)
    expect((await post(`/api/payouts/${paid.body.payout.id}/mock-complete`, ctx.admin.accessToken, { outcome: 'success' })).body.payout.status).toBe('paid')
    expect((await post(`/api/payouts/${failed.body.payout.id}/mock-complete`, ctx.admin.accessToken, { outcome: 'failed' })).body.payout.status).toBe('failed')
    expect(await walletOf(ctx.contractor.accessToken)).toBe(67_500 * NAIRA) // the failed ₦20,000 came back

    // Repeating the bank's answer changes nothing.
    await post(`/api/payouts/${failed.body.payout.id}/mock-complete`, ctx.admin.accessToken, { outcome: 'failed' })
    await post(`/api/payouts/${paid.body.payout.id}/mock-complete`, ctx.admin.accessToken, { outcome: 'failed' })
    expect(await walletOf(ctx.contractor.accessToken)).toBe(67_500 * NAIRA)
    await expectBooksBalance(ctx.admin.accessToken)
  })

  it('lists a person their own payouts, and admins everyone', async () => {
    const ctx = await earner()
    await post('/api/wallet/withdraw', ctx.contractor.accessToken, { amountKobo: 10_000 * NAIRA, ...bank })
    expect((await call('/api/payouts', { token: ctx.contractor.accessToken })).body.payouts).toHaveLength(1)
    expect((await call('/api/payouts', { token: ctx.client.accessToken })).body.payouts).toHaveLength(0)
    expect((await call('/api/payouts', { token: ctx.admin.accessToken })).body.payouts.length).toBeGreaterThanOrEqual(1)
  })
})

describe('refunds', () => {
  it('lets only an admin return escrow money to the client, with a reason', async () => {
    const ctx = await readyToApprove(100_000 * NAIRA)
    await fundEscrow(ctx.client.accessToken, ctx.projectId, 100_000 * NAIRA)
    const path = `/api/projects/${ctx.projectId}/escrow/refund`
    expect((await post(path, ctx.client.accessToken, { amountKobo: 10_000 * NAIRA, reason: 'Changed my mind' })).status).toBe(403)
    expect((await post(path, ctx.contractor.accessToken, { amountKobo: 10_000 * NAIRA, reason: 'Please' })).status).toBe(403)
    expect((await post(path, ctx.admin.accessToken, { amountKobo: 10_000 * NAIRA })).status).toBe(400) // reason required
    expect((await post(path, ctx.admin.accessToken, { amountKobo: 999_999 * NAIRA, reason: 'Too much' })).status).toBe(409)

    const ok = await post(path, ctx.admin.accessToken, { amountKobo: 25_000 * NAIRA, reason: 'Scope reduced' })
    expect(ok.status).toBe(200)
    expect(ok.body.escrowBalanceKobo).toBe(75_000 * NAIRA)
    expect(await walletOf(ctx.client.accessToken)).toBe(25_000 * NAIRA)
    expect((await escrowOf(ctx.client.accessToken, ctx.projectId)).refundedKobo).toBe(25_000 * NAIRA)
    await expectBooksBalance(ctx.admin.accessToken)
  })
})

describe('what the database itself refuses', () => {
  it('will not edit or delete a posting or a journal entry', async () => {
    const ctx = await readyToApprove(100_000 * NAIRA)
    await fundEscrow(ctx.client.accessToken, ctx.projectId, 100_000 * NAIRA)
    await expect(env.DB.prepare('UPDATE postings SET amount_kobo = 1 WHERE id = (SELECT MAX(id) FROM postings)').run()).rejects.toThrow(/append-only/)
    await expect(env.DB.prepare('DELETE FROM postings WHERE id = (SELECT MAX(id) FROM postings)').run()).rejects.toThrow(/append-only/)
    await expect(env.DB.prepare('UPDATE journal_entries SET kind = kind').run()).rejects.toThrow(/append-only/)
    await expect(env.DB.prepare('DELETE FROM journal_entries').run()).rejects.toThrow(/append-only/)
  })

  it('will not let a real account go below zero, even if the app tried', async () => {
    const user = await signUp()
    await topUp(user.accessToken, 1_000 * NAIRA)
    const walletId = (await env.DB.prepare("SELECT id FROM ledger_accounts WHERE kind = 'user_wallet' AND owner_user_id = ?").bind(user.user.id).first<{ id: string }>())!.id
    const entryId = newId()
    await expect(
      env.DB.batch([
        env.DB.prepare("INSERT INTO journal_entries (id, kind, idempotency_key) VALUES (?, 'withdrawal', ?)").bind(entryId, `rogue:${entryId}`),
        env.DB.prepare('INSERT INTO postings (entry_id, account_id, amount_kobo) VALUES (?, ?, ?)').bind(entryId, walletId, -2_000 * NAIRA),
        env.DB.prepare("INSERT INTO postings (entry_id, account_id, amount_kobo) VALUES (?, 'sys-external-payout', ?)").bind(entryId, 2_000 * NAIRA),
      ]),
    ).rejects.toThrow(/CHECK constraint/)
    expect(await walletOf(user.accessToken)).toBe(1_000 * NAIRA)
    // The whole attempt rolled back, including the journal entry.
    expect(await env.DB.prepare('SELECT 1 AS x FROM journal_entries WHERE id = ?').bind(entryId).first()).toBeNull()
  })

  it('will not accept the same idempotency key twice', async () => {
    const key = `dup:${newId()}`
    await env.DB.prepare("INSERT INTO journal_entries (id, kind, idempotency_key) VALUES (?, 'withdrawal', ?)").bind(newId(), key).run()
    await expect(env.DB.prepare("INSERT INTO journal_entries (id, kind, idempotency_key) VALUES (?, 'withdrawal', ?)").bind(newId(), key).run()).rejects.toThrow(/UNIQUE/)
  })
})

describe('the integrity check', () => {
  it('is admin-only, and notices when a stored balance has been tampered with', async () => {
    const admin = await makeAdmin()
    const user = await signUp()
    expect((await call('/api/admin/ledger/summary', { token: user.accessToken })).status).toBe(403)
    expect((await call('/api/admin/ledger/entries', { token: user.accessToken })).status).toBe(403)
    await topUp(user.accessToken, 5_000 * NAIRA)
    await expectBooksBalance(admin.accessToken)

    // Someone edits a balance directly in the database, bypassing the ledger...
    await env.DB.prepare("UPDATE ledger_accounts SET balance_kobo = balance_kobo + 500 WHERE kind = 'user_wallet' AND owner_user_id = ?").bind(user.user.id).run()
    const broken = await call('/api/admin/ledger/summary', { token: admin.accessToken })
    expect(broken.body.ok).toBe(false)
    expect(broken.body.checks.balanceMismatches).toBeGreaterThanOrEqual(1)
    expect(broken.body.checks.totalOfAllAccountsKobo).toBe(500)

    // ...and putting it back makes the books balance again.
    await env.DB.prepare("UPDATE ledger_accounts SET balance_kobo = balance_kobo - 500 WHERE kind = 'user_wallet' AND owner_user_id = ?").bind(user.user.id).run()
    await expectBooksBalance(admin.accessToken)
  })
})

describe('cancelling a project that holds money', () => {
  it('is refused for the owner until the escrow is empty, but an admin can do it', async () => {
    const ctx = await readyToApprove(100_000 * NAIRA)
    await fundEscrow(ctx.client.accessToken, ctx.projectId, 100_000 * NAIRA)
    const cancel = (token: string) => call(`/api/projects/${ctx.projectId}`, { method: 'PATCH', token, body: { status: 'cancelled' } })

    const refused = await cancel(ctx.client.accessToken)
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('escrow_not_empty')
    expect((await cancel(ctx.admin.accessToken)).status).toBe(200)
  })
})

describe('the daily withdrawal limit', () => {
  const payoutBank = { bankName: 'GTBank', accountNumber: '0123456789', accountName: 'Test Person' }

  it('counts everything withdrawn in the last 24 hours against the limit', async () => {
    const user = await signUp({ role: 'contractor' })
    await topUp(user.accessToken, 6_000_000 * NAIRA)
    const withdraw = (naira: number) => post('/api/wallet/withdraw', user.accessToken, { amountKobo: naira * NAIRA, ...payoutBank })

    expect((await withdraw(4_000_000)).status).toBe(201)
    const over = await withdraw(2_000_000) // 4M + 2M is above the ₦5,000,000 limit in wrangler.jsonc
    expect(over.status).toBe(409)
    expect(over.body.error.code).toBe('daily_limit')
    expect((await withdraw(1_000_000)).status).toBe(201) // exactly at the limit is fine
  })
})
