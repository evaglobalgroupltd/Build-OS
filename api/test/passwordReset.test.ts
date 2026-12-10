import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { call, signUp } from './helpers'

const realFetch = globalThis.fetch
afterEach(() => vi.restoreAllMocks())

interface SentEmail {
  from: string
  to: string[]
  subject: string
  text: string
}

/** Catches the emails the API sends (to Resend) instead of letting them leave the test. */
function captureEmails() {
  const sent: SentEmail[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === 'https://api.resend.com/emails') {
      const email = JSON.parse(init!.body as string) as SentEmail
      if (!email.subject.startsWith('Verify')) sent.push(email) // sign-up's verification email is not what these tests are about
      return Response.json({ id: 'email_1' })
    }
    return realFetch(input, init)
  })
  return sent
}

const forgot = (email: string) => call('/api/auth/forgot-password', { method: 'POST', body: { email } })
const reset = (token: string, password: string) => call('/api/auth/reset-password', { method: 'POST', body: { token, password } })
const tokenIn = (email: SentEmail) => /token=([A-Za-z0-9_-]+)/.exec(email.text)![1]!
const login = (email: string, password: string) => call('/api/auth/login', { method: 'POST', body: { email, password } })

describe('forgot password', () => {
  it('answers the same for known and unknown emails, and only emails real accounts', async () => {
    const sent = captureEmails()
    const user = await signUp()

    const unknown = await forgot('nobody-here@example.com')
    const known = await forgot(user.email)
    expect(known.status).toBe(200)
    expect(unknown.status).toBe(200)
    expect(known.body).toEqual(unknown.body)

    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]!.to).toEqual([user.email])
    expect(sent[0]!.text).toContain('https://app.example.com/reset-password?token=')
  })

  it('sends nothing to a suspended account', async () => {
    const sent = captureEmails()
    const user = await signUp()
    await env.DB.prepare("UPDATE users SET status = 'suspended' WHERE id = ?").bind(user.user.id).run()
    expect((await forgot(user.email)).status).toBe(200)
    const other = await signUp()
    await forgot(other.email)
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]!.to).toEqual([other.email])
  })

  it('sends at most three links an hour for one account', async () => {
    const sent = captureEmails()
    const user = await signUp()
    for (let i = 0; i < 5; i++) expect((await forgot(user.email)).status).toBe(200)
    await vi.waitFor(() => expect(sent).toHaveLength(3))
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(sent).toHaveLength(3)
  })

  it('rejects a malformed email address', async () => {
    expect((await forgot('not-an-email')).status).toBe(400)
  })
})

describe('reset password', () => {
  it('sets the new password, signs every device out, and the link works only once', async () => {
    const sent = captureEmails()
    const user = await signUp()
    await forgot(user.email)
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    const token = tokenIn(sent[0]!)

    const done = await reset(token, 'Brand1NewPassword')
    expect(done.status).toBe(200)

    expect((await login(user.email, user.password)).status).toBe(401) // old password is dead
    expect((await login(user.email, 'Brand1NewPassword')).status).toBe(200)
    expect((await call('/api/me', { token: user.accessToken })).status).toBe(401) // old access token is dead
    expect((await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: user.refreshToken } })).status).toBe(401)

    const again = await reset(token, 'Another1Password')
    expect(again.status).toBe(400)
    expect(again.body.error.code).toBe('invalid_reset_token')

    await vi.waitFor(() => expect(sent.some((m) => m.subject.includes('was changed'))).toBe(true))
  })

  it('refuses wrong, expired and superseded links, and weak passwords', async () => {
    const sent = captureEmails()
    const user = await signUp()

    expect((await reset('x'.repeat(43), 'Brand1NewPassword')).status).toBe(400)

    await forgot(user.email)
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    const first = tokenIn(sent[0]!)
    await forgot(user.email)
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    const second = tokenIn(sent[1]!)

    expect((await reset(first, 'Brand1NewPassword')).status).toBe(400) // the newest link replaces older ones
    expect((await reset(second, 'short')).status).toBe(400) // weak password does not use up the link

    await env.DB.prepare("UPDATE password_resets SET expires_at = '2000-01-01T00:00:00.000Z' WHERE user_id = ?").bind(user.user.id).run()
    expect((await reset(second, 'Brand1NewPassword')).status).toBe(400)
    expect((await login(user.email, user.password)).status).toBe(200) // password never changed
  })

  it('works exactly once when the same link is used twice at the same moment', async () => {
    const sent = captureEmails()
    const user = await signUp()
    await forgot(user.email)
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    const token = tokenIn(sent[0]!)
    const results = await Promise.all([reset(token, 'Brand1NewPassword'), reset(token, 'Other1Password99')])
    expect(results.map((r) => r.status).sort()).toEqual([200, 400])
  })

  it('stores only a hash of the link, never the link itself', async () => {
    const sent = captureEmails()
    const user = await signUp()
    await forgot(user.email)
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    const token = tokenIn(sent[0]!)
    const row = await env.DB.prepare('SELECT token_hash FROM password_resets WHERE user_id = ?').bind(user.user.id).first<{ token_hash: string }>()
    expect(row!.token_hash).not.toBe(token)
    expect(row!.token_hash).toMatch(/^[0-9a-f]{64}$/)
  })
})
