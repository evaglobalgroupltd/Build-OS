import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { newId, hmacHex } from '../src/lib'
import { createPaystackProvider, hmacSha512Hex, verifyPaystackSignature } from '../src/paystack'
import { call, signUp } from './helpers'

const NAIRA = 100
const realFetch = globalThis.fetch

afterEach(() => vi.restoreAllMocks())

/** Makes Paystack's verify call answer with the given transaction details; every other request passes through. */
function paystackSays(data: { status: string; amount: number; currency?: string }) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.startsWith('https://api.paystack.co/transaction/verify/')) {
      return Response.json({ status: true, message: 'Verification successful', data: { currency: 'NGN', ...data } })
    }
    return realFetch(input, init)
  })
}

/** A pending Paystack payment for a new user, inserted directly (starting one needs Paystack itself). */
async function pendingPayment(amountKobo = 30_000 * NAIRA) {
  const user = await signUp()
  const id = newId()
  const reference = `bos-${id}`
  await env.DB.prepare("INSERT INTO payments (id, user_id, provider, reference, amount_kobo) VALUES (?, ?, 'paystack', ?, ?)").bind(id, user.user.id, reference, amountKobo).run()
  return { user, id, reference, amountKobo }
}

const webhook = async (payload: unknown, signature?: string) => {
  const raw = JSON.stringify(payload)
  return call('/api/webhooks/paystack', {
    method: 'POST',
    rawBody: raw,
    headers: { 'x-paystack-signature': signature ?? (await hmacSha512Hex(env.PAYSTACK_SECRET_KEY!, raw)) },
  })
}
const chargeSuccess = (reference: string) => ({ event: 'charge.success', data: { reference } })
const walletOf = async (token: string) => (await call('/api/wallet', { token })).body.balanceKobo as number

describe('Paystack signatures', () => {
  it('accepts only the HMAC-SHA512 of the exact body', async () => {
    const body = '{"event":"charge.success"}'
    const good = await hmacSha512Hex('sk_test_x', body)
    expect(await verifyPaystackSignature('sk_test_x', body, good)).toBe(true)
    expect(await verifyPaystackSignature('sk_test_x', body, good.toUpperCase())).toBe(true)
    expect(await verifyPaystackSignature('sk_test_x', body + ' ', good)).toBe(false)
    expect(await verifyPaystackSignature('another_key', body, good)).toBe(false)
    expect(await verifyPaystackSignature('sk_test_x', body, undefined)).toBe(false)
    expect(await verifyPaystackSignature(undefined, body, good)).toBe(false)
  })
})

describe('starting a Paystack payment', () => {
  it('asks Paystack for a checkout page in kobo, with a reference Paystack accepts', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ status: true, data: { authorization_url: 'https://checkout.paystack.com/abc123', reference: 'x' } }),
    )
    const charge = await createPaystackProvider('sk_test_x', 'https://example.com/wallet').createCharge({ paymentId: 'f47ac10b-58cc-4372-a567-0e02b2c3d479', amountKobo: 5_000 * NAIRA, email: 'a@b.co' })
    expect(charge).toEqual({ reference: 'bos-f47ac10b-58cc-4372-a567-0e02b2c3d479', checkoutUrl: 'https://checkout.paystack.com/abc123' })
    expect(charge.reference).toMatch(/^[A-Za-z0-9.=-]+$/)

    const [url, init] = spy.mock.calls[0]!
    expect(String(url)).toBe('https://api.paystack.co/transaction/initialize')
    expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer sk_test_x')
    expect(JSON.parse(init!.body as string)).toMatchObject({ amount: 5_000 * NAIRA, currency: 'NGN', email: 'a@b.co', callback_url: 'https://example.com/wallet' })
  })

  it('reports a clear error, not a crash, when Paystack is down or refuses', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'))
    await expect(createPaystackProvider('sk_test_x').createCharge({ paymentId: newId(), amountKobo: 10_000, email: 'a@b.co' })).rejects.toMatchObject({ status: 502 })
    vi.restoreAllMocks()
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ status: false, message: 'Invalid key' }, { status: 401 }))
    await expect(createPaystackProvider('sk_bad').createCharge({ paymentId: newId(), amountKobo: 10_000, email: 'a@b.co' })).rejects.toMatchObject({ status: 502 })
  })
})

describe('the Paystack webhook', () => {
  it('refuses missing or wrong signatures and credits nothing', async () => {
    const p = await pendingPayment()
    const raw = JSON.stringify(chargeSuccess(p.reference))
    expect((await call('/api/webhooks/paystack', { method: 'POST', rawBody: raw })).status).toBe(401)
    expect((await webhook(chargeSuccess(p.reference), 'deadbeef')).status).toBe(401)
    expect((await webhook(chargeSuccess(p.reference), await hmacSha512Hex('some-other-key', raw))).status).toBe(401)
    expect(await walletOf(p.user.accessToken)).toBe(0)
  })

  it('credits the wallet once Paystack itself confirms the right amount, and a retry changes nothing', async () => {
    const p = await pendingPayment()
    paystackSays({ status: 'success', amount: p.amountKobo })
    expect((await webhook(chargeSuccess(p.reference))).status).toBe(200)
    expect(await walletOf(p.user.accessToken)).toBe(p.amountKobo)
    expect((await webhook(chargeSuccess(p.reference))).status).toBe(200) // Paystack retries are normal
    expect(await walletOf(p.user.accessToken)).toBe(p.amountKobo)
  })

  it('does not trust the webhook alone: a different amount at Paystack credits nothing', async () => {
    const p = await pendingPayment()
    paystackSays({ status: 'success', amount: 100 * NAIRA })
    expect((await webhook(chargeSuccess(p.reference))).status).toBe(422)
    expect(await walletOf(p.user.accessToken)).toBe(0)
  })

  it('does not trust the webhook alone: a payment Paystack says did not succeed credits nothing', async () => {
    const p = await pendingPayment()
    paystackSays({ status: 'abandoned', amount: p.amountKobo })
    expect((await webhook(chargeSuccess(p.reference))).status).toBe(200)
    expect(await walletOf(p.user.accessToken)).toBe(0)
  })

  it('asks Paystack to retry later when Paystack cannot be reached', async () => {
    const p = await pendingPayment()
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'))
    expect((await webhook(chargeSuccess(p.reference))).status).toBe(502)
    expect(await walletOf(p.user.accessToken)).toBe(0)
  })

  it('acknowledges other events and unknown references without calling Paystack', async () => {
    const spy = vi.spyOn(globalThis, 'fetch')
    expect((await webhook({ event: 'transfer.success', data: { reference: 'x' } })).status).toBe(200)
    expect((await webhook(chargeSuccess('bos-unknown'))).status).toBe(200)
    expect(spy.mock.calls.filter(([u]) => String(u).includes('api.paystack.co'))).toHaveLength(0)
  })

  it('cannot be bypassed with the shared-secret webhook, even with the right shared secret', async () => {
    const p = await pendingPayment()
    const raw = JSON.stringify({ reference: p.reference, status: 'success' })
    const res = await call('/api/webhooks/payments', { method: 'POST', rawBody: raw, headers: { 'X-Signature': await hmacHex(env.PAYMENT_WEBHOOK_SECRET, raw) } })
    expect(res.status).toBe(200)
    expect(await walletOf(p.user.accessToken)).toBe(0)
  })
})

describe('confirming a payment when the customer returns', () => {
  it('settles the payment for its owner, and nobody else can use it', async () => {
    const p = await pendingPayment()
    const stranger = await signUp()
    paystackSays({ status: 'success', amount: p.amountKobo })

    expect((await call(`/api/payments/${p.id}/verify`, { method: 'POST', token: stranger.accessToken })).status).toBe(404)
    const res = await call(`/api/payments/${p.id}/verify`, { method: 'POST', token: p.user.accessToken })
    expect(res.status).toBe(200)
    expect(res.body.payment.status).toBe('succeeded')
    expect(await walletOf(p.user.accessToken)).toBe(p.amountKobo)
  })

  it('leaves a payment pending while Paystack says it is not done', async () => {
    const p = await pendingPayment()
    paystackSays({ status: 'ongoing', amount: p.amountKobo })
    const res = await call(`/api/payments/${p.id}/verify`, { method: 'POST', token: p.user.accessToken })
    expect(res.body.payment.status).toBe('pending')
    expect(await walletOf(p.user.accessToken)).toBe(0)
  })
})
