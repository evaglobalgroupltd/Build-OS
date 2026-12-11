import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { hmacSha512Hex } from '../src/paystack'
import { call, makeAdmin, signUp, topUp } from './helpers'

const NAIRA = 100
const realFetch = globalThis.fetch
afterEach(() => vi.restoreAllMocks())

type Reply = () => Response | Promise<Response>
interface Handlers {
  transfer?: Reply
  verify?: Reply
  resolve?: Reply
  recipient?: Reply
  banks?: Reply
}

/** Plays Paystack: each kind of request gets the reply you give it. Returns every request Paystack received. */
function paystack(handlers: Handlers) {
  const calls: { url: string; init?: RequestInit }[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (!url.startsWith('https://api.paystack.co/')) return realFetch(input, init)
    calls.push({ url, init })
    const path = url.slice('https://api.paystack.co'.length)
    const reply = path.startsWith('/transfer/verify/')
      ? handlers.verify
      : path === '/transfer'
        ? handlers.transfer
        : path.startsWith('/bank/resolve')
          ? handlers.resolve
          : path === '/transferrecipient'
            ? handlers.recipient
            : path.startsWith('/bank?')
              ? handlers.banks
              : undefined
    return reply ? reply() : Response.json({ status: false, message: 'unexpected request' }, { status: 500 })
  })
  return calls
}

const ok = (data: unknown) => () => Response.json({ status: true, message: 'ok', data })
const transferStarted = ok({ transfer_code: 'TRF_1', status: 'pending' })
const verifySays = (status: string, amount: number) => ok({ status, amount, currency: 'NGN' })

/** A person with ₦30,000 left and a ₦20,000 withdrawal waiting to be sent. */
async function pendingPayout() {
  const user = await signUp({ role: 'contractor' })
  await topUp(user.accessToken, 50_000 * NAIRA)
  const res = await call('/api/wallet/withdraw', {
    method: 'POST',
    token: user.accessToken,
    body: { amountKobo: 20_000 * NAIRA, bankName: 'Guaranty Trust Bank', accountNumber: '0123456789', accountName: 'Test Person' },
  })
  expect(res.status).toBe(201)
  const id = res.body.payout.id as string
  // Stand-in for what withdrawing does when real payments are on: the bank account was saved with Paystack.
  await env.DB.prepare("UPDATE payouts SET recipient_code = 'RCP_test', bank_code = '058' WHERE id = ?").bind(id).run()
  return { user, id, reference: `bos-payout-${id}` }
}

const sendBy = (token: string, id: string) => call(`/api/payouts/${id}/send`, { method: 'POST', token })
const refreshBy = (token: string, id: string) => call(`/api/payouts/${id}/refresh`, { method: 'POST', token })
const rejectBy = (token: string, id: string, body: unknown) => call(`/api/payouts/${id}/reject`, { method: 'POST', token, body })
const payoutOf = async (token: string, id: string) =>
  ((await call('/api/payouts', { token })).body.payouts as { id: string; status: string; processing: boolean; viaProvider: boolean; accountName: string }[]).find((p) => p.id === id)!
const walletOf = async (token: string) => (await call('/api/wallet', { token })).body.balanceKobo as number
const transferWebhook = async (event: string, reference: string) => {
  const raw = JSON.stringify({ event, data: { reference } })
  return call('/api/webhooks/paystack', { method: 'POST', rawBody: raw, headers: { 'x-paystack-signature': await hmacSha512Hex(env.PAYSTACK_SECRET_KEY!, raw) } })
}

describe('sending a withdrawal through Paystack', () => {
  it('sends once, with the right amount, recipient and reference, and refuses a second send', async () => {
    const { user, id, reference } = await pendingPayout()
    const admin = await makeAdmin()
    const calls = paystack({ transfer: transferStarted })

    const sent = await sendBy(admin.accessToken, id)
    expect(sent.status).toBe(200)
    expect(sent.body.payout).toMatchObject({ status: 'pending', processing: true })

    const request = JSON.parse(calls.find((c) => c.url.endsWith('/transfer'))!.init!.body as string)
    expect(request).toMatchObject({ source: 'balance', amount: 20_000 * NAIRA, recipient: 'RCP_test', reference })

    const again = await sendBy(admin.accessToken, id)
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('already_sent')
    expect(calls.filter((c) => c.url.endsWith('/transfer'))).toHaveLength(1)
    expect((await payoutOf(user.accessToken, id)).processing).toBe(true)
  })

  it('only an admin can send, and only a payout with a saved bank recipient', async () => {
    const { user, id } = await pendingPayout()
    paystack({ transfer: transferStarted })
    expect((await sendBy(user.accessToken, id)).status).toBe(403)

    const admin = await makeAdmin()
    await env.DB.prepare('UPDATE payouts SET recipient_code = NULL WHERE id = ?').bind(id).run()
    const res = await sendBy(admin.accessToken, id)
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('no_recipient')
  })

  it('closes the payout as paid once Paystack confirms, and a repeated webhook changes nothing', async () => {
    const { user, id, reference } = await pendingPayout()
    const admin = await makeAdmin()
    paystack({ transfer: transferStarted, verify: verifySays('success', 20_000 * NAIRA) })
    await sendBy(admin.accessToken, id)

    expect((await transferWebhook('transfer.success', reference)).status).toBe(200)
    expect((await payoutOf(user.accessToken, id)).status).toBe('paid')
    expect((await transferWebhook('transfer.success', reference)).status).toBe(200)
    expect((await payoutOf(user.accessToken, id)).status).toBe('paid')
    expect(await walletOf(user.accessToken)).toBe(30_000 * NAIRA) // the money left the wallet once, when it was requested
  })

  it('puts the money back in the wallet when the bank transfer fails', async () => {
    const { user, id, reference } = await pendingPayout()
    const admin = await makeAdmin()
    paystack({ transfer: transferStarted, verify: verifySays('failed', 20_000 * NAIRA) })
    await sendBy(admin.accessToken, id)

    expect((await transferWebhook('transfer.failed', reference)).status).toBe(200)
    expect((await payoutOf(user.accessToken, id)).status).toBe('failed')
    expect(await walletOf(user.accessToken)).toBe(50_000 * NAIRA)
    expect((await transferWebhook('transfer.failed', reference)).status).toBe(200) // a repeat refunds nothing more
    expect(await walletOf(user.accessToken)).toBe(50_000 * NAIRA)
  })

  it('does not trust the webhook alone: a different amount at Paystack closes nothing', async () => {
    const { user, id, reference } = await pendingPayout()
    const admin = await makeAdmin()
    paystack({ transfer: transferStarted, verify: verifySays('success', 1_000 * NAIRA) })
    await sendBy(admin.accessToken, id)

    expect((await transferWebhook('transfer.success', reference)).status).toBe(422)
    expect((await payoutOf(user.accessToken, id)).status).toBe('pending')
  })

  it('frees the payout to be sent again when Paystack refuses the transfer', async () => {
    const { id } = await pendingPayout()
    const admin = await makeAdmin()
    paystack({ transfer: () => Response.json({ status: false, message: 'Your balance is not enough to fulfil this request' }, { status: 400 }) })
    const refused = await sendBy(admin.accessToken, id)
    expect(refused.status).toBe(502)
    expect(refused.body.error.code).toBe('transfer_refused')
    expect(refused.body.error.message).toContain('balance is not enough')

    vi.restoreAllMocks()
    paystack({ transfer: transferStarted })
    expect((await sendBy(admin.accessToken, id)).status).toBe(200)
  })

  it('never sends twice when Paystack does not answer: it waits to be checked', async () => {
    const { user, id } = await pendingPayout()
    const admin = await makeAdmin()
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'))
    const unsure = await sendBy(admin.accessToken, id)
    expect(unsure.status).toBe(202)
    expect(unsure.body.payout.processing).toBe(true)
    expect((await sendBy(admin.accessToken, id)).status).toBe(409)

    vi.restoreAllMocks()
    paystack({ verify: verifySays('success', 20_000 * NAIRA) })
    const checked = await refreshBy(admin.accessToken, id)
    expect(checked.body.payout.status).toBe('paid')
    expect((await payoutOf(user.accessToken, id)).status).toBe('paid')
  })

  it('lets the payout be sent again when Paystack has no record of the transfer', async () => {
    const { id } = await pendingPayout()
    const admin = await makeAdmin()
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'))
    await sendBy(admin.accessToken, id)

    vi.restoreAllMocks()
    paystack({ verify: () => Response.json({ status: false, message: 'Transfer not found' }, { status: 404 }), transfer: transferStarted })
    const checked = await refreshBy(admin.accessToken, id)
    expect(checked.body.payout.processing).toBe(false)
    expect(checked.body.note).toContain('nothing was sent')
    expect((await sendBy(admin.accessToken, id)).status).toBe(200)
  })
})

describe('turning a withdrawal down', () => {
  it('needs a reason, returns the money, and cannot happen after the transfer was sent', async () => {
    const first = await pendingPayout()
    const admin = await makeAdmin()
    expect((await rejectBy(admin.accessToken, first.id, {})).status).toBe(400)
    const rejected = await rejectBy(admin.accessToken, first.id, { reason: 'Name does not match the account holder' })
    expect(rejected.status).toBe(200)
    expect(rejected.body.payout.status).toBe('failed')
    expect(await walletOf(first.user.accessToken)).toBe(50_000 * NAIRA)
    expect((await rejectBy(admin.accessToken, first.id, { reason: 'again please' })).status).toBe(409)

    const second = await pendingPayout()
    paystack({ transfer: transferStarted })
    await sendBy(admin.accessToken, second.id)
    const late = await rejectBy(admin.accessToken, second.id, { reason: 'too late now' })
    expect(late.status).toBe(409)
    expect(late.body.error.code).toBe('already_sent')
    expect(await walletOf(second.user.accessToken)).toBe(30_000 * NAIRA)
  })
})

describe('banks and saving the bank account', () => {
  it('lists test banks while payments are in test mode', async () => {
    const user = await signUp()
    const res = await call('/api/banks', { token: user.accessToken })
    expect(res.status).toBe(200)
    expect(res.body.providerBanks).toBe(false)
    expect(res.body.banks.length).toBeGreaterThan(0)
    expect((await call('/api/banks')).status).toBe(401)
  })

  it('with Paystack on: lists its banks, saves the account with Paystack, and keeps no account number', async () => {
    const user = await signUp({ role: 'contractor' })
    await topUp(user.accessToken, 50_000 * NAIRA)
    const original = env.PAYMENT_PROVIDER
    env.PAYMENT_PROVIDER = 'paystack'
    try {
      const calls = paystack({
        banks: ok([{ name: 'Guaranty Trust Bank', code: '058', active: true }, { name: 'Closed Bank', code: '999', active: false }]),
        resolve: ok({ account_name: 'TEST PERSON' }),
        recipient: ok({ recipient_code: 'RCP_new' }),
      })
      const banks = await call('/api/banks', { token: user.accessToken })
      expect(banks.body).toEqual({ providerBanks: true, banks: [{ name: 'Guaranty Trust Bank', code: '058' }] })

      const withdraw = (extra: Record<string, unknown> = {}) =>
        call('/api/wallet/withdraw', {
          method: 'POST',
          token: user.accessToken,
          body: { amountKobo: 10_000 * NAIRA, bankName: 'Guaranty Trust Bank', accountNumber: '0123456789', accountName: 'Typed Name', ...extra },
        })

      const noBank = await withdraw()
      expect(noBank.status).toBe(400)
      expect(noBank.body.error.code).toBe('bank_required')

      const done = await withdraw({ bankCode: '058' })
      expect(done.status).toBe(201)
      expect(done.body.payout).toMatchObject({ viaProvider: true, accountName: 'TEST PERSON', accountLast4: '6789' })
      expect(calls.some((c) => c.url.includes('/bank/resolve?account_number=0123456789&bank_code=058'))).toBe(true)

      const row = await env.DB.prepare('SELECT * FROM payouts WHERE id = ?').bind(done.body.payout.id).first()
      expect(row!.recipient_code).toBe('RCP_new')
      expect(JSON.stringify(row)).not.toContain('0123456789') // the full number is never stored

      vi.restoreAllMocks()
      paystack({ resolve: () => Response.json({ status: false, message: 'Could not resolve account name' }, { status: 422 }) })
      const bad = await withdraw({ bankCode: '058' })
      expect(bad.status).toBe(400)
      expect(bad.body.error.code).toBe('account_not_found')
      expect(await walletOf(user.accessToken)).toBe(40_000 * NAIRA) // nothing was taken for the failed attempt
    } finally {
      env.PAYMENT_PROVIDER = original
    }
  })
})
