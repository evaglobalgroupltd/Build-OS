import { afterEach, describe, expect, it, vi } from 'vitest'

import { sendEmailDetailed } from '../src/email'
import { call, makeAdmin, signUp } from './helpers'

const realFetch = globalThis.fetch
afterEach(() => vi.restoreAllMocks())

interface Check {
  key: string
  status: 'ok' | 'warn' | 'fail'
  detail: string
}

/** Plays Resend with the reply you give it, and records what was sent. */
function resendSays(reply: () => Response | Promise<Response>) {
  const sent: { to: string[]; from: string; subject: string }[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url !== 'https://api.resend.com/emails') return realFetch(input, init)
    sent.push(JSON.parse(init!.body as string))
    return reply()
  })
  return sent
}

describe('the system check', () => {
  it('shows an admin whether the platform is set up, without revealing any secret', async () => {
    const admin = await makeAdmin()
    const res = await call('/api/admin/system-check', { token: admin.accessToken })
    expect(res.status).toBe(200)
    const checks = res.body.checks as Check[]
    expect(checks.map((c) => c.key)).toEqual(expect.arrayContaining(['environment', 'secrets', 'database', 'storage', 'email', 'app_url', 'cors', 'payments', 'rules']))

    const by = (key: string) => checks.find((c) => c.key === key)!
    expect(by('database').status).toBe('ok')
    expect(by('storage').status).toBe('ok')
    expect(by('email').status).toBe('ok') // the test setup uses an address on its own domain
    expect(by('environment').status).toBe('warn') // tests run in development mode

    const text = JSON.stringify(res.body)
    for (const secret of ['re_test_unit_tests_only', 'sk_test_unit_tests_only', 'test-secret-only-for-tests', 'test-webhook-secret']) expect(text).not.toContain(secret)
  })

  it('is for admins only', async () => {
    expect((await call('/api/admin/system-check', { token: (await signUp()).accessToken })).status).toBe(403)
    expect((await call('/api/admin/system-check')).status).toBe(401)
  })
})

describe('the test email', () => {
  it('sends to the admin by default and reports success', async () => {
    const admin = await makeAdmin()
    const sent = resendSays(() => Response.json({ id: 'email_1' }))
    const res = await call('/api/admin/email-test', { method: 'POST', token: admin.accessToken, body: {} })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: true, to: admin.email })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.to).toEqual([admin.email])
    expect(sent[0]!.subject).toBe('Build OS test email')
  })

  it('explains the test-sender limit in plain words when Resend refuses', async () => {
    const admin = await makeAdmin()
    resendSays(() => Response.json({ message: 'You can only send testing emails to your own email address (owner@example.com). To send to others, verify a domain.' }, { status: 403 }))
    const res = await call('/api/admin/email-test', { method: 'POST', token: admin.accessToken, body: { to: 'someone@example.com' } })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: false, status: 403, to: 'someone@example.com' })
    expect(res.body.error).toContain('own email address')
    expect(res.body.hint).toContain('domain')
  })

  it('tells the admin when the key is wrong, and rejects a bad address', async () => {
    const admin = await makeAdmin()
    resendSays(() => Response.json({ message: 'API key is invalid' }, { status: 401 }))
    const wrongKey = await call('/api/admin/email-test', { method: 'POST', token: admin.accessToken, body: {} })
    expect(wrongKey.body.ok).toBe(false)
    expect(wrongKey.body.hint).toContain('API key')
    expect((await call('/api/admin/email-test', { method: 'POST', token: admin.accessToken, body: { to: 'not-an-email' } })).status).toBe(400)
    expect((await call('/api/admin/email-test', { method: 'POST', token: (await signUp()).accessToken, body: {} })).status).toBe(403)
  })

  it('reports a network failure without throwing, and never includes the key', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'))
    const result = await sendEmailDetailed({ RESEND_API_KEY: 're_secret_key', EMAIL_FROM: 'Build OS <a@b.co>' } as never, { to: 'x@y.co', subject: 's', text: 't' })
    expect(result).toEqual({ ok: false, error: 'Resend could not be reached.' })
    expect(JSON.stringify(result)).not.toContain('re_secret_key')
    expect(await sendEmailDetailed({} as never, { to: 'x@y.co', subject: 's', text: 't' })).toMatchObject({ ok: false })
  })
})

describe('easy settings for testing', () => {
  it('lists every relaxed setting, and says whether the platform is ready for real users', async () => {
    const admin = await makeAdmin()
    const res = await call('/api/admin/system-check', { token: admin.accessToken })
    expect(res.body.readyForRealUsers).toBe(false) // tests run in development mode with test payments
    const keys = (res.body.lenient as { key: string; fix: string }[]).map((l) => l.key)
    expect(keys).toEqual(expect.arrayContaining(['environment', 'mock_payments', 'withdraw_verified', 'withdraw_email', 'bid_verified']))
    expect((res.body.lenient as { fix: string }[]).every((l) => l.fix.includes('='))).toBe(true) // each one says what to change
  })

  it('reports nothing relaxed when every setting is strict', async () => {
    const { lenientSettings } = await import('../src/system')
    const strict = {
      ENVIRONMENT: 'production',
      PAYMENT_PROVIDER: 'paystack',
      WITHDRAW_REQUIRE_VERIFIED: 'true',
      REQUIRE_VERIFIED_EMAIL: 'true',
      REQUIRE_VERIFIED_TO_BID: 'true',
      WITHDRAW_DAILY_LIMIT_KOBO: '500000000',
    }
    expect(lenientSettings(strict as never)).toEqual([])
    expect(lenientSettings({ ...strict, WITHDRAW_DAILY_LIMIT_KOBO: '0' } as never).map((l) => l.key)).toEqual(['daily_limit'])
  })

  it('writes emails to the log instead of sending them, but never in production', async () => {
    const message = { to: 'x@y.co', subject: 'Reset', text: 'link' }
    const base = { RESEND_API_KEY: 're_key', EMAIL_FROM: 'Build OS <a@b.co>', EMAIL_LOG_ONLY: 'true' }
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ id: 'x' }))
    expect(await sendEmailDetailed({ ...base, ENVIRONMENT: 'development' } as never, message)).toEqual({ ok: true, status: 200, simulated: true })
    expect(spy).not.toHaveBeenCalled()

    expect((await sendEmailDetailed({ ...base, ENVIRONMENT: 'production' } as never, message)).simulated).toBeUndefined() // really sent
    expect(spy).toHaveBeenCalledTimes(1)
  })
})

describe('confirming an email by hand', () => {
  it('lets an admin confirm (or unconfirm) someone\'s email, and records it', async () => {
    const admin = await makeAdmin()
    const person = await signUp()
    expect((await call('/api/me', { token: person.accessToken })).body.user.emailVerified).toBe(false)

    const done = await call(`/api/admin/users/${person.user.id}`, { method: 'PATCH', token: admin.accessToken, body: { emailVerified: true } })
    expect(done.status).toBe(200)
    expect(done.body.user.emailVerified).toBe(true)
    expect((await call('/api/me', { token: person.accessToken })).body.user.emailVerified).toBe(true)

    expect((await call(`/api/admin/users/${person.user.id}`, { method: 'PATCH', token: admin.accessToken, body: { emailVerified: false } })).body.user.emailVerified).toBe(false)
    expect((await call(`/api/admin/users/${person.user.id}`, { method: 'PATCH', token: person.accessToken, body: { emailVerified: true } })).status).toBe(403)
    const trail = (await call('/api/admin/audit?action=admin.update_user', { token: admin.accessToken })).body.entries as { entityId: string }[]
    expect(trail.some((e) => e.entityId === person.user.id)).toBe(true)
  })
})
