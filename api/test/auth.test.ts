import { env } from 'cloudflare:workers'
import { sign } from 'hono/jwt'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import { verifyPassword } from '../src/lib'
import { PASSWORD, call, makeAdmin, makeUserWithRole, signUp, uniqueEmail } from './helpers'

describe('registration', () => {
  it('creates an account, returns tokens, and never returns the password hash', async () => {
    const res = await call('/api/auth/register', {
      method: 'POST',
      body: { email: uniqueEmail(), password: PASSWORD, fullName: 'Amaka Obi', role: 'contractor', company: 'Obi Builders' },
    })
    expect(res.status).toBe(201)
    expect(res.body.user.role).toBe('contractor')
    expect(res.body.user.verificationStatus).toBe('unverified')
    expect(res.body.accessToken).toBeTruthy()
    expect(res.body.refreshToken).toBeTruthy()
    expect(JSON.stringify(res.body)).not.toMatch(/password|pbkdf2/i)
  })

  it('does not let anyone sign up as admin or project manager', async () => {
    for (const role of ['admin', 'project_manager']) {
      const res = await call('/api/auth/register', {
        method: 'POST',
        body: { email: uniqueEmail(), password: PASSWORD, fullName: 'Sneaky Person', role },
      })
      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('validation_error')
    }
  })

  it('rejects weak passwords, bad emails and bad phone numbers with clear field errors', async () => {
    const weak = await call('/api/auth/register', { method: 'POST', body: { email: uniqueEmail(), password: 'short', fullName: 'A B', role: 'client' } })
    expect(weak.status).toBe(400)
    expect(weak.body.error.details.some((d: { path: string }) => d.path === 'password')).toBe(true)

    const noDigits = await call('/api/auth/register', { method: 'POST', body: { email: uniqueEmail(), password: 'onlyletters', fullName: 'A B', role: 'client' } })
    expect(noDigits.status).toBe(400)

    const badEmail = await call('/api/auth/register', { method: 'POST', body: { email: 'not-an-email', password: PASSWORD, fullName: 'A B', role: 'client' } })
    expect(badEmail.status).toBe(400)

    const badPhone = await call('/api/auth/register', { method: 'POST', body: { email: uniqueEmail(), password: PASSWORD, fullName: 'A B', role: 'client', phone: 'abc' } })
    expect(badPhone.status).toBe(400)
  })

  it('treats emails case-insensitively and refuses duplicates', async () => {
    const first = await signUp()
    const again = await call('/api/auth/register', {
      method: 'POST',
      body: { email: first.email.toUpperCase(), password: PASSWORD, fullName: 'Copy Cat', role: 'client' },
    })
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('email_taken')
  })

  it('rejects a body that is not JSON', async () => {
    const res = await call('/api/auth/register', { method: 'POST', rawBody: '{not json' })
    expect(res.status).toBe(400)
  })
})

describe('login', () => {
  it('signs in with the right password', async () => {
    const user = await signUp()
    const res = await call('/api/auth/login', { method: 'POST', body: { email: user.email, password: user.password } })
    expect(res.status).toBe(200)
    expect(res.body.user.id).toBe(user.user.id)
  })

  it('gives the same answer for a wrong password and an unknown email', async () => {
    const user = await signUp()
    const wrong = await call('/api/auth/login', { method: 'POST', body: { email: user.email, password: 'WrongPass123' } })
    const unknown = await call('/api/auth/login', { method: 'POST', body: { email: uniqueEmail('ghost'), password: 'WrongPass123' } })
    expect(wrong.status).toBe(401)
    expect(unknown.status).toBe(401)
    expect(wrong.body.error.message).toBe(unknown.body.error.message)
  })

  it('locks after 5 wrong passwords, even for the right one, but only for that email and device', async () => {
    const user = await signUp()
    for (let i = 0; i < 5; i++) {
      const res = await call('/api/auth/login', { method: 'POST', ip: '10.9.9.9', body: { email: user.email, password: 'WrongPass123' } })
      expect(res.status).toBe(401)
    }
    const locked = await call('/api/auth/login', { method: 'POST', ip: '10.9.9.9', body: { email: user.email, password: user.password } })
    expect(locked.status).toBe(429)
    expect(Number(locked.headers.get('Retry-After'))).toBeGreaterThan(0)

    // The real owner on another network is not locked out by someone else's guessing.
    const elsewhere = await call('/api/auth/login', { method: 'POST', ip: '10.8.8.8', body: { email: user.email, password: user.password } })
    expect(elsewhere.status).toBe(200)
  })
})

describe('current user', () => {
  it('requires a token and returns the profile', async () => {
    expect((await call('/api/me')).status).toBe(401)
    const user = await signUp({ fullName: 'Ngozi Eze' })
    const res = await call('/api/me', { token: user.accessToken })
    expect(res.status).toBe(200)
    expect(res.body.user.fullName).toBe('Ngozi Eze')
  })

  it('updates only the allowed profile fields and validates them', async () => {
    const user = await signUp()
    const ok = await call('/api/me', { method: 'PATCH', token: user.accessToken, body: { fullName: 'New Name', phone: '08012345678', company: 'Eze Ltd' } })
    expect(ok.status).toBe(200)
    expect(ok.body.user.fullName).toBe('New Name')
    expect(ok.body.user.company).toBe('Eze Ltd')

    // Role and verification cannot be changed from here, even if sent.
    const sneaky = await call('/api/me', { method: 'PATCH', token: user.accessToken, body: { role: 'admin', verificationStatus: 'verified', fullName: 'Still Me' } })
    expect(sneaky.status).toBe(200)
    expect(sneaky.body.user.role).toBe('client')
    expect(sneaky.body.user.verificationStatus).toBe('unverified')

    expect((await call('/api/me', { method: 'PATCH', token: user.accessToken, body: { phone: 'nope' } })).status).toBe(400)
    expect((await call('/api/me', { method: 'PATCH', token: user.accessToken, body: {} })).status).toBe(400)
  })
})

describe('tokens', () => {
  it('rotates refresh tokens, and a reused token ends the whole chain', async () => {
    const user = await signUp()
    const first = await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: user.refreshToken } })
    expect(first.status).toBe(200)
    expect(first.body.refreshToken).not.toBe(user.refreshToken)

    // The newest token works once...
    const second = await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: first.body.refreshToken } })
    expect(second.status).toBe(200)

    // ...but replaying the very first one looks like theft: everything in that chain dies.
    const replay = await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: user.refreshToken } })
    expect(replay.status).toBe(401)
    const afterReplay = await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: second.body.refreshToken } })
    expect(afterReplay.status).toBe(401)
  })

  it('rejects made-up, empty and expired refresh tokens', async () => {
    expect((await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: 'x'.repeat(43) } })).status).toBe(401)
    expect((await call('/api/auth/refresh', { method: 'POST', body: {} })).status).toBe(400)

    const user = await signUp()
    await env.DB.prepare("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE user_id = ?").bind(user.user.id).run()
    expect((await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: user.refreshToken } })).status).toBe(401)
  })

  it('logout ends that session; logout-all ends every access token at once', async () => {
    const user = await signUp()
    await call('/api/auth/logout', { method: 'POST', body: { refreshToken: user.refreshToken } })
    expect((await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: user.refreshToken } })).status).toBe(401)

    const other = await signUp()
    expect((await call('/api/me', { token: other.accessToken })).status).toBe(200)
    expect((await call('/api/auth/logout-all', { method: 'POST', token: other.accessToken })).status).toBe(200)
    expect((await call('/api/me', { token: other.accessToken })).status).toBe(401)
  })

  it('rejects garbage, tampered, expired and wrong-secret tokens', async () => {
    const user = await signUp()
    expect((await call('/api/me', { token: 'garbage' })).status).toBe(401)

    const [header, payload, signature] = user.accessToken.split('.')
    const tamperedPayload = btoa(JSON.stringify({ sub: user.user.id, role: 'admin', tv: 0, exp: Math.floor(Date.now() / 1000) + 600 })).replace(/=+$/, '')
    expect((await call('/api/me', { token: `${header}.${tamperedPayload}.${signature}` })).status).toBe(401)
    expect(payload).toBeTruthy()

    const expired = await sign({ sub: user.user.id, role: 'client', tv: 0, exp: Math.floor(Date.now() / 1000) - 60 }, env.JWT_SECRET, 'HS256')
    expect((await call('/api/me', { token: expired })).status).toBe(401)

    const wrongSecret = await sign({ sub: user.user.id, role: 'client', tv: 0, exp: Math.floor(Date.now() / 1000) + 600 }, 'some-other-secret-entirely', 'HS256')
    expect((await call('/api/me', { token: wrongSecret })).status).toBe(401)
  })

  it('ignores the role inside a token: the database is the source of truth', async () => {
    const user = await signUp()
    const forged = await sign({ sub: user.user.id, role: 'admin', tv: 0, exp: Math.floor(Date.now() / 1000) + 600 }, env.JWT_SECRET, 'HS256')
    // Even a correctly signed token claiming admin cannot reach admin routes for a client account.
    expect((await call('/api/admin/users', { token: forged })).status).toBe(403)
  })
})

describe('changing password', () => {
  it('needs the current password, signs other devices out, and issues fresh tokens', async () => {
    const user = await signUp()
    const wrong = await call('/api/me/password', { method: 'POST', token: user.accessToken, body: { currentPassword: 'Nope12345', newPassword: 'BrandNew123' } })
    expect(wrong.status).toBe(400)
    expect(wrong.body.error.code).toBe('wrong_password')

    const same = await call('/api/me/password', { method: 'POST', token: user.accessToken, body: { currentPassword: user.password, newPassword: user.password } })
    expect(same.status).toBe(400)

    const changed = await call('/api/me/password', { method: 'POST', token: user.accessToken, body: { currentPassword: user.password, newPassword: 'BrandNew123' } })
    expect(changed.status).toBe(200)

    // Old password and old tokens are dead; new ones work.
    expect((await call('/api/auth/login', { method: 'POST', body: { email: user.email, password: user.password } })).status).toBe(401)
    expect((await call('/api/me', { token: user.accessToken })).status).toBe(401)
    expect((await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: user.refreshToken } })).status).toBe(401)
    expect((await call('/api/me', { token: changed.body.accessToken })).status).toBe(200)
    expect((await call('/api/auth/login', { method: 'POST', body: { email: user.email, password: 'BrandNew123' } })).status).toBe(200)
  })
})

describe('guessing the current password', () => {
  it('locks password changes after repeated wrong guesses, even with a valid access token', async () => {
    const user = await signUp()
    const attempt = (currentPassword: string) =>
      call('/api/me/password', { method: 'POST', token: user.accessToken, body: { currentPassword, newPassword: 'BrandNew123' } })
    for (let i = 0; i < 5; i++) expect((await attempt(`Wrong${i}Guess99`)).status).toBe(400)
    // Now locked: even the CORRECT password is refused until the lock expires.
    const locked = await attempt(user.password)
    expect(locked.status).toBe(429)
    expect(locked.headers.get('Retry-After')).toBeTruthy()
  })
})

describe('simultaneous refreshes', () => {
  it('lets only one of two requests using the same refresh token succeed', async () => {
    const user = await signUp()
    const refresh = () => call('/api/auth/refresh', { method: 'POST', body: { refreshToken: user.refreshToken } })
    const results = await Promise.all([refresh(), refresh()])
    expect(results.map((r) => r.status).sort()).toEqual([200, 401])
  })
})

describe('admin', () => {
  it('is closed to everyone who is not an admin', async () => {
    expect((await call('/api/admin/users')).status).toBe(401)
    const client = await signUp()
    expect((await call('/api/admin/users', { token: client.accessToken })).status).toBe(403)
    expect((await call('/api/admin/audit', { token: client.accessToken })).status).toBe(403)
  })

  it('lists and filters accounts, and creates project managers', async () => {
    const admin = await makeAdmin()
    const pm = await makeUserWithRole(admin, 'project_manager')
    const res = await call(`/api/admin/users?q=${encodeURIComponent(pm.email)}`, { token: admin.accessToken })
    expect(res.status).toBe(200)
    expect(res.body.total).toBe(1)
    expect(res.body.users[0].role).toBe('project_manager')

    const byRole = await call('/api/admin/users?role=project_manager&limit=5', { token: admin.accessToken })
    expect(byRole.body.users.every((u: { role: string }) => u.role === 'project_manager')).toBe(true)
    expect((await call('/api/admin/users?limit=9999', { token: admin.accessToken })).status).toBe(400)
  })

  it('suspending an account ends its sessions immediately and blocks sign-in', async () => {
    const admin = await makeAdmin()
    const victim = await signUp()
    expect((await call('/api/me', { token: victim.accessToken })).status).toBe(200)

    const suspended = await call(`/api/admin/users/${victim.user.id}`, { method: 'PATCH', token: admin.accessToken, body: { status: 'suspended' } })
    expect(suspended.status).toBe(200)

    expect((await call('/api/me', { token: victim.accessToken })).status).toBe(401)
    expect((await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: victim.refreshToken } })).status).toBe(401)
    const login = await call('/api/auth/login', { method: 'POST', body: { email: victim.email, password: victim.password } })
    expect(login.status).toBe(403)
    expect(login.body.error.code).toBe('account_suspended')

    await call(`/api/admin/users/${victim.user.id}`, { method: 'PATCH', token: admin.accessToken, body: { status: 'active' } })
    expect((await call('/api/auth/login', { method: 'POST', body: { email: victim.email, password: victim.password } })).status).toBe(200)
  })

  it('sets verification status and trust score, and validates them', async () => {
    const admin = await makeAdmin()
    const user = await signUp({ role: 'contractor' })
    const ok = await call(`/api/admin/users/${user.user.id}`, { method: 'PATCH', token: admin.accessToken, body: { verificationStatus: 'verified', trustScore: 82 } })
    expect(ok.body.user.verificationStatus).toBe('verified')
    expect(ok.body.user.trustScore).toBe(82)
    expect((await call(`/api/admin/users/${user.user.id}`, { method: 'PATCH', token: admin.accessToken, body: { trustScore: 150 } })).status).toBe(400)
    expect((await call(`/api/admin/users/${user.user.id}`, { method: 'PATCH', token: admin.accessToken, body: { verificationStatus: 'hacked' } })).status).toBe(400)
    expect((await call('/api/admin/users/does-not-exist', { method: 'PATCH', token: admin.accessToken, body: { trustScore: 10 } })).status).toBe(404)
  })

  it('stops an admin from suspending or demoting themselves', async () => {
    const admin = await makeAdmin()
    expect((await call(`/api/admin/users/${admin.id}`, { method: 'PATCH', token: admin.accessToken, body: { status: 'suspended' } })).status).toBe(403)
    expect((await call(`/api/admin/users/${admin.id}`, { method: 'PATCH', token: admin.accessToken, body: { role: 'client' } })).status).toBe(403)
  })

  it('records who did what in the audit log', async () => {
    const admin = await makeAdmin()
    const user = await signUp()
    await call(`/api/admin/users/${user.user.id}`, { method: 'PATCH', token: admin.accessToken, body: { trustScore: 70 } })
    const audit = await call(`/api/admin/audit?entityType=user&entityId=${user.user.id}`, { token: admin.accessToken })
    const actions = audit.body.entries.map((e: { action: string }) => e.action)
    expect(actions).toContain('admin.update_user')
    expect(actions).toContain('auth.register')
    const update = audit.body.entries.find((e: { action: string }) => e.action === 'admin.update_user')
    expect(update.actorId).toBe(admin.id)
    expect(update.details.before.trustScore).toBe(50)
    expect(update.details.changes.trustScore).toBe(70)
  })
})

describe('platform safety', () => {
  it('sets security headers and never leaks internals in errors', async () => {
    const res = await call('/api/health')
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff')
    const missing = await call('/api/nope')
    expect(missing.status).toBe(404)
    expect(JSON.stringify(missing.body)).not.toMatch(/stack|at \w+\.|node_modules/)
  })

  it('only allows the configured browser origins (CORS)', async () => {
    const allowed = await call('/api/health', { headers: { Origin: 'http://localhost:5173' } })
    expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173')
    const blocked = await call('/api/health', { headers: { Origin: 'https://evil.example' } })
    expect(blocked.headers.get('Access-Control-Allow-Origin')).toBeNull()
  })

  it('answers a browser preflight for every header the app sends, but only for allowed origins', async () => {
    const preflight = (origin: string) =>
      call('/api/projects/anything/escrow/fund', {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'authorization,content-type,idempotency-key',
        },
      })
    const allowed = await preflight('http://localhost:5173')
    expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173')
    const headers = (allowed.headers.get('Access-Control-Allow-Headers') ?? '').toLowerCase()
    for (const name of ['authorization', 'content-type', 'idempotency-key']) expect(headers).toContain(name)
    expect(allowed.headers.get('Access-Control-Allow-Methods') ?? '').toMatch(/PUT/)
    expect((await preflight('https://evil.example')).headers.get('Access-Control-Allow-Origin')).toBeNull()
  })

  it('refuses oversized request bodies', async () => {
    const res = await call('/api/auth/login', { method: 'POST', rawBody: JSON.stringify({ email: 'a@b.co', password: 'x'.repeat(1_200_000) }) })
    expect(res.status).toBe(413)
  })
})

describe('password hashes', () => {
  it('accepts a hash made by Node (what scripts/create-admin.mjs produces)', async () => {
    const salt = randomBytes(16)
    const hash = pbkdf2Sync('Another1Password', salt, 100_000, 32, 'sha256')
    const stored = `pbkdf2-sha256$100000$${salt.toString('base64')}$${hash.toString('base64')}`
    expect(await verifyPassword('Another1Password', stored)).toBe(true)
    expect(await verifyPassword('wrong', stored)).toBe(false)
    expect(await verifyPassword('anything', 'garbage')).toBe(false)
  })
})
