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
