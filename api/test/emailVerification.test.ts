import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { call, makeAdmin, signUp, uniqueEmail } from './helpers'

const realFetch = globalThis.fetch
afterEach(() => vi.restoreAllMocks())

interface SentEmail {
  to: string[]
  subject: string
  text: string
}

function captureEmails() {
  const sent: SentEmail[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === 'https://api.resend.com/emails') {
      sent.push(JSON.parse(init!.body as string))
      return Response.json({ id: 'email_1' })
    }
    return realFetch(input, init)
  })
  return sent
}

const verify = (token: string) => call('/api/auth/verify-email', { method: 'POST', body: { token } })
const resend = (token: string) => call('/api/auth/resend-verification', { method: 'POST', token })
const tokenIn = (email: SentEmail) => /token=([A-Za-z0-9_-]+)/.exec(email.text)![1]!
const isVerified = async (token: string) => (await call('/api/me', { token })).body.user.emailVerified as boolean

describe('email verification', () => {
  it('sends a link when someone signs up, and the link confirms the address once', async () => {
    const sent = captureEmails()
    const user = await signUp()
    expect(user.user).toMatchObject({ email: user.email })
    expect(await isVerified(user.accessToken)).toBe(false)

    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]!.to).toEqual([user.email])
    expect(sent[0]!.text).toContain('https://app.example.com/verify-email?token=')

    expect((await verify(tokenIn(sent[0]!))).status).toBe(200)
    expect(await isVerified(user.accessToken)).toBe(true)

    const again = await verify(tokenIn(sent[0]!))
    expect(again.status).toBe(400)
    expect(again.body.error.code).toBe('invalid_verification_token')
  })

  it('refuses unknown and expired links', async () => {
    const sent = captureEmails()
    const user = await signUp()
    await vi.waitFor(() => expect(sent).toHaveLength(1))

    expect((await verify('x'.repeat(43))).status).toBe(400)
    await env.DB.prepare("UPDATE email_verifications SET expires_at = '2000-01-01T00:00:00.000Z' WHERE user_id = ?").bind(user.user.id).run()
    expect((await verify(tokenIn(sent[0]!))).status).toBe(400)
    expect(await isVerified(user.accessToken)).toBe(false)
  })

  it('lets a signed-in person ask for a new link, which replaces the old one', async () => {
    const sent = captureEmails()
    const user = await signUp()
    await vi.waitFor(() => expect(sent).toHaveLength(1))

    expect((await resend(user.accessToken)).status).toBe(200)
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    expect((await verify(tokenIn(sent[0]!))).status).toBe(400) // the first link no longer works
    expect((await verify(tokenIn(sent[1]!))).status).toBe(200)

    const done = await resend(user.accessToken)
    expect(done.body.alreadyVerified).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(sent).toHaveLength(2) // nothing more is sent once verified
  })

  it('needs a signed-in person to ask, and limits how often', async () => {
    const sent = captureEmails()
    expect((await call('/api/auth/resend-verification', { method: 'POST' })).status).toBe(401)
    const user = await signUp() // the sign-up email is the first link of the hour
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect((await resend(user.accessToken)).status).toBe(200)
    expect((await resend(user.accessToken)).status).toBe(200)
    expect((await resend(user.accessToken)).status).toBe(429)
  })

  it('treats accounts an admin creates as already confirmed', async () => {
    const admin = await makeAdmin()
    const email = uniqueEmail()
    const created = await call('/api/admin/users', {
      method: 'POST',
      token: admin.accessToken,
      body: { email, password: 'Sturdy1Password', fullName: 'New Manager', role: 'project_manager' },
    })
    expect(created.status).toBe(201)
    expect(created.body.user.emailVerified).toBe(true)
  })
})

describe('withdrawing needs a confirmed email when REQUIRE_VERIFIED_EMAIL is on', () => {
  it('refuses until the address is confirmed', async () => {
    const original = env.REQUIRE_VERIFIED_EMAIL
    env.REQUIRE_VERIFIED_EMAIL = 'true'
    try {
      const user = await signUp()
      const attempt = () =>
        call('/api/wallet/withdraw', {
          method: 'POST',
          token: user.accessToken,
          body: { amountKobo: 100_000, bankName: 'GTBank', accountNumber: '0123456789', accountName: 'Test Person' },
        })
      const refused = await attempt()
      expect(refused.status).toBe(403)
      expect(refused.body.error.code).toBe('email_not_verified')

      await env.DB.prepare("UPDATE users SET email_verified_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").bind(user.user.id).run()
      expect((await attempt()).body.error.code).not.toBe('email_not_verified') // now it only fails for the empty wallet
    } finally {
      env.REQUIRE_VERIFIED_EMAIL = original
    }
  })
})
