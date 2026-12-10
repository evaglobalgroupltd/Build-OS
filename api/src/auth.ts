/* =============================================================================
 * api/src/auth.ts
 *
 * Accounts and sessions.
 *
 *   POST /api/auth/register      create an account (client, contractor, supplier, professional)
 *   POST /api/auth/login         email + password -> access token + refresh token
 *   POST /api/auth/refresh       swap a refresh token for a new pair (rotation, reuse detection)
 *   POST /api/auth/logout        end this session
 *   POST /api/auth/logout-all    end every session for this account (needs sign-in)
 *   GET  /api/me                 who am I
 *   PATCH /api/me                update name, phone, country, company
 *   POST /api/me/password        change password (signs every other device out)
 *
 * Also exports the middleware other route files use: requireAuth, requireRole.
 *
 * Token model
 *  - Access token: signed JWT, 15 minutes. Carries the user id and a token_version.
 *    Every request re-checks the account in the database, so suspending a user or
 *    bumping token_version takes effect immediately.
 *  - Refresh token: random, 30 days, stored only as a SHA-256 hash. Each use rotates it.
 *    Presenting a token that was already used revokes the whole chain (theft signal).
 * ========================================================================== */

import { Hono } from 'hono'
import type { MiddlewareHandler } from 'hono'
import { sign, verify } from 'hono/jwt'
import { z } from 'zod'

import { sendEmail } from './email'
import {
  ApiError,
  DUMMY_HASH_PROMISE,
  SELF_REGISTER_ROLES,
  USER_COLUMNS,
  auditStmt,
  conflict,
  fields,
  first,
  forbidden,
  hashPassword,
  jsonBody,
  newId,
  now,
  parse,
  randomToken,
  sha256Hex,
  unauthorized,
  userPayload,
  verifyPassword,
  type AppEnv,
  type Ctx,
  type Role,
  type UserRow,
} from './lib'

const ACCESS_TTL_SECONDS = 15 * 60
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000

/* Login throttling: 5 wrong passwords in 15 minutes locks that email+device for 15 minutes. */
const MAX_FAILURES = 5
const WINDOW_MS = 15 * 60 * 1000
const LOCK_MS = 15 * 60 * 1000

/* ------------------------------------------------------------ middleware */

/** Checks the bearer token, then re-reads the account so suspensions and logouts apply at once. */
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const header = c.req.header('Authorization') ?? ''
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (!token) throw unauthorized('Sign in to continue.')

  let payload: Record<string, unknown>
  try {
    payload = await verify(token, c.env.JWT_SECRET, 'HS256')
  } catch {
    throw unauthorized('Your session has expired. Please sign in again.')
  }

  const row = await first<{ id: string; email: string; full_name: string; role: Role; status: string; token_version: number }>(
    c.env.DB.prepare('SELECT id, email, full_name, role, status, token_version FROM users WHERE id = ?').bind(String(payload.sub)),
  )
  if (!row || row.status !== 'active' || row.token_version !== payload.tv) {
    throw unauthorized('Your session has ended. Please sign in again.')
  }

  c.set('user', { id: row.id, role: row.role, email: row.email, fullName: row.full_name })
  await next()
}

/** Use after requireAuth: only these roles may continue. */
export const requireRole =
  (...roles: Role[]): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    if (!roles.includes(c.get('user').role)) throw forbidden()
    await next()
  }

/* --------------------------------------------------------------- helpers */

interface SessionUser {
  id: string
  role: Role
  token_version: number
}

async function signAccess(c: Ctx, user: SessionUser): Promise<string> {
  return sign(
    { sub: user.id, role: user.role, tv: user.token_version, exp: Math.floor(Date.now() / 1000) + ACCESS_TTL_SECONDS },
    c.env.JWT_SECRET,
    'HS256',
  )
}

/** Creates a session row and returns the token pair. `familyId`/`replace` are used when rotating. */
async function startSession(c: Ctx, user: SessionUser, opts: { familyId?: string; replaceSessionId?: string } = {}) {
  const refreshToken = randomToken()
  const sessionId = newId()
  const familyId = opts.familyId ?? newId()
  const columns = 'id, user_id, family_id, refresh_hash, user_agent, ip, created_at, expires_at'
  const values = [
    sessionId,
    user.id,
    familyId,
    await sha256Hex(refreshToken),
    (c.req.header('User-Agent') ?? '').slice(0, 200),
    c.get('ip'),
    now(),
    new Date(Date.now() + REFRESH_TTL_MS).toISOString(),
  ]

  if (opts.replaceSessionId) {
    // Rotation is one atomic step: retire the old token, and create the new one ONLY if the old one was still
    // unused. Two requests racing with the same refresh token can therefore never both get a new session.
    const [retired] = await c.env.DB.batch([
      c.env.DB.prepare('UPDATE sessions SET revoked_at = ?, replaced_by = ? WHERE id = ? AND revoked_at IS NULL').bind(now(), sessionId, opts.replaceSessionId),
      c.env.DB.prepare(`INSERT INTO sessions (${columns}) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() > 0`).bind(...values),
    ])
    if (retired!.meta.changes !== 1) {
      // Someone else already used this token: treat it like reuse and end the chain.
      await c.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL').bind(now(), familyId).run()
      throw unauthorized('Please sign in again.')
    }
  } else {
    await c.env.DB.prepare(`INSERT INTO sessions (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(...values).run()
  }

  return { accessToken: await signAccess(c, user), refreshToken, expiresIn: ACCESS_TTL_SECONDS }
}

const loadUser = (c: Ctx, id: string) =>
  first<UserRow & { token_version: number }>(
    c.env.DB.prepare(`SELECT ${USER_COLUMNS}, token_version FROM users WHERE id = ?`).bind(id),
  )

/* Throttling ------------------------------------------------------------ */

async function assertNotLocked(c: Ctx, key: string) {
  const row = await first<{ locked_until: string | null }>(
    c.env.DB.prepare('SELECT locked_until FROM login_attempts WHERE key = ?').bind(key),
  )
  if (row?.locked_until && row.locked_until > now()) {
    const retryAfterSeconds = Math.max(1, Math.ceil((Date.parse(row.locked_until) - Date.now()) / 1000))
    throw new ApiError(429, 'too_many_attempts', 'Too many failed attempts. Try again later.', { retryAfterSeconds })
  }
}

/** One atomic upsert: counts the failure, resets the window when it has expired, locks at the limit. */
async function recordFailure(c: Ctx, key: string) {
  const cutoff = new Date(Date.now() - WINDOW_MS).toISOString()
  await c.env.DB.prepare(
    `INSERT INTO login_attempts (key, failures, window_start, locked_until) VALUES (?1, 1, ?2, NULL)
     ON CONFLICT(key) DO UPDATE SET
       failures = CASE WHEN window_start < ?3 THEN 1 ELSE failures + 1 END,
       window_start = CASE WHEN window_start < ?3 THEN ?2 ELSE window_start END,
       locked_until = CASE WHEN (CASE WHEN window_start < ?3 THEN 1 ELSE failures + 1 END) >= ?4 THEN ?5 ELSE locked_until END`,
  )
    .bind(key, now(), cutoff, MAX_FAILURES, new Date(Date.now() + LOCK_MS).toISOString())
    .run()
}

const clearFailures = (c: Ctx, key: string) => c.env.DB.prepare('DELETE FROM login_attempts WHERE key = ?').bind(key).run()

/* --------------------------------------------------------------- schemas */

const registerSchema = z.object({
  email: fields.email,
  password: fields.password,
  fullName: fields.fullName,
  role: z.enum(SELF_REGISTER_ROLES),
  professionalType: z.string().trim().max(40).optional(),
  phone: fields.phone.optional(),
  country: z.string().trim().min(2).max(60).optional(),
  company: z.string().trim().max(120).optional(),
})

const loginSchema = z.object({ email: fields.email, password: z.string().min(1).max(128) })
const refreshSchema = z.object({ refreshToken: z.string().min(20).max(200) })

const profileSchema = z
  .object({
    fullName: fields.fullName,
    phone: fields.phone.nullable(),
    country: z.string().trim().min(2).max(60),
    company: z.string().trim().max(120).nullable(),
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0, 'Send at least one field to change.')

const forgotPasswordSchema = z.object({ email: fields.email })
const resetPasswordSchema = z.object({ token: z.string().min(20).max(200), password: fields.password })

const VERIFY_TTL_MS = 24 * 60 * 60 * 1000
const VERIFY_MAX_PER_HOUR = 3
const verifyEmailSchema = z.object({ token: z.string().min(20).max(200) })

const RESET_TTL_MS = 30 * 60 * 1000
const RESET_MAX_PER_HOUR = 3

const passwordChangeSchema = z.object({ currentPassword: z.string().min(1).max(128), newPassword: fields.password })

/* ---------------------------------------------------------------- routes */

export const auth = new Hono<AppEnv>()

/** Makes a fresh verification link for a person (older unused ones stop working) and returns its token. */
async function createEmailVerification(c: Ctx, userId: string): Promise<string> {
  const token = randomToken()
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE email_verifications SET used_at = ? WHERE user_id = ? AND used_at IS NULL').bind(now(), userId),
    c.env.DB.prepare('INSERT INTO email_verifications (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)').bind(
      newId(),
      userId,
      await sha256Hex(token),
      new Date(Date.now() + VERIFY_TTL_MS).toISOString(),
    ),
  ])
  return token
}

async function sendVerificationEmail(c: Ctx, person: { email: string; full_name: string }, token: string) {
  if (!c.env.APP_URL) {
    console.error('APP_URL is not set, so the verification link cannot be built.')
    return
  }
  const link = `${c.env.APP_URL.replace(/\/+$/, '')}/verify-email?token=${token}`
  await sendEmail(c.env, {
    to: person.email,
    subject: 'Verify your Build OS email',
    text: [
      `Welcome to Build OS, ${person.full_name}!`,
      '',
      'Please confirm this is your email address by opening the link below:',
      link,
      '',
      'The link works once and expires in 24 hours. If you did not create a Build OS account, you can ignore this email.',
    ].join('\n'),
  })
}

auth.post('/auth/register', async (c) => {
  const body = parse(registerSchema, await jsonBody(c))

  const existing = await first(c.env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(body.email))
  if (existing) throw conflict('email_taken', 'An account with this email already exists.')

  const id = newId()
  try {
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO users (id, email, phone, password_hash, full_name, role, professional_type, country, company)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        id,
        body.email,
        body.phone ?? null,
        await hashPassword(body.password),
        body.fullName,
        body.role,
        body.professionalType ?? null,
        body.country ?? 'Nigeria',
        body.company ?? null,
      ),
      auditStmt(c, id, 'auth.register', 'user', id, { role: body.role }),
    ])
  } catch (error) {
    // Two sign-ups racing on the same email: the UNIQUE index decides.
    if (String(error).includes('UNIQUE')) throw conflict('email_taken', 'An account with this email already exists.')
    throw error
  }

  const user = (await loadUser(c, id))!
  const tokens = await startSession(c, { id, role: user.role, token_version: user.token_version })

  // The link is made now; the email itself goes out after the reply, so a mail problem never breaks signing up.
  try {
    const token = await createEmailVerification(c, id)
    c.executionCtx.waitUntil(sendVerificationEmail(c, { email: user.email, full_name: user.full_name }, token))
  } catch (error) {
    console.error('Could not prepare the verification email', String(error))
  }
  return c.json({ user: userPayload(user), ...tokens }, 201)
})

/** The link from the verification email. One use only. */
auth.post('/auth/verify-email', async (c) => {
  const { token } = parse(verifyEmailSchema, await jsonBody(c))
  const invalid = () => new ApiError(400, 'invalid_verification_token', 'This verification link is invalid or has expired. Please request a new one.')

  const row = await first<{ id: string; user_id: string }>(
    c.env.DB.prepare(
      `SELECT v.id, v.user_id FROM email_verifications v JOIN users u ON u.id = v.user_id
        WHERE v.token_hash = ? AND v.used_at IS NULL AND v.expires_at > ? AND u.status = 'active'`,
    ).bind(await sha256Hex(token), now()),
  )
  if (!row) throw invalid()

  const results = await c.env.DB.batch([
    c.env.DB.prepare('UPDATE email_verifications SET used_at = ? WHERE id = ? AND used_at IS NULL').bind(now(), row.id),
    c.env.DB.prepare('UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?), updated_at = ? WHERE id = ? AND changes() > 0').bind(now(), now(), row.user_id),
    auditStmt(c, row.user_id, 'auth.verify_email', 'user', row.user_id, undefined, true),
  ])
  if (results[1]!.meta.changes !== 1) throw invalid()
  return c.json({ ok: true, message: 'Your email address is confirmed.' })
})

/** For a signed-in person who lost the email or let the link expire. */
auth.post('/auth/resend-verification', requireAuth, async (c) => {
  const user = c.get('user')
  const row = await first<{ email: string; full_name: string; email_verified_at: string | null }>(
    c.env.DB.prepare('SELECT email, full_name, email_verified_at FROM users WHERE id = ?').bind(user.id),
  )
  if (!row) throw unauthorized('Please sign in again.')
  if (row.email_verified_at) return c.json({ ok: true, alreadyVerified: true })

  const recent = await first<{ n: number }>(
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM email_verifications WHERE user_id = ? AND created_at > ?').bind(user.id, new Date(Date.now() - 60 * 60 * 1000).toISOString()),
  )
  if ((recent?.n ?? 0) >= VERIFY_MAX_PER_HOUR) {
    throw new ApiError(429, 'too_many_requests', 'You have asked for several emails already. Please check your inbox and spam folder, or try again in an hour.')
  }
  const token = await createEmailVerification(c, user.id)
  c.executionCtx.waitUntil(sendVerificationEmail(c, row, token))
  return c.json({ ok: true })
})

auth.post('/auth/login', async (c) => {
  const body = parse(loginSchema, await jsonBody(c))
  const throttleKey = `${body.email}|${c.get('ip')}`
  await assertNotLocked(c, throttleKey)

  const row = await first<UserRow & { password_hash: string; token_version: number }>(
    c.env.DB.prepare(`SELECT ${USER_COLUMNS}, password_hash, token_version FROM users WHERE email = ?`).bind(body.email),
  )

  // Always do one password check, even for unknown emails, so timing does not reveal which emails exist.
  const valid = await verifyPassword(body.password, row?.password_hash ?? (await DUMMY_HASH_PROMISE))

  if (!row || !valid) {
    await recordFailure(c, throttleKey)
    throw unauthorized('Email or password is incorrect.')
  }
  if (row.status !== 'active') {
    throw new ApiError(403, 'account_suspended', 'This account has been suspended. Contact support.')
  }

  await clearFailures(c, throttleKey)
  await auditStmt(c, row.id, 'auth.login', 'user', row.id).run()

  const tokens = await startSession(c, { id: row.id, role: row.role, token_version: row.token_version })
  return c.json({ user: userPayload(row), ...tokens })
})

auth.post('/auth/refresh', async (c) => {
  const { refreshToken } = parse(refreshSchema, await jsonBody(c))
  const hash = await sha256Hex(refreshToken)

  const session = await first<{ id: string; user_id: string; family_id: string; expires_at: string; revoked_at: string | null }>(
    c.env.DB.prepare('SELECT id, user_id, family_id, expires_at, revoked_at FROM sessions WHERE refresh_hash = ?').bind(hash),
  )
  if (!session) throw unauthorized('Please sign in again.')

  // An already-used token coming back means it may have been stolen: end the whole chain.
  if (session.revoked_at) {
    await c.env.DB.batch([
      c.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL').bind(now(), session.family_id),
      auditStmt(c, session.user_id, 'auth.refresh_reuse_detected', 'session', session.id, { familyId: session.family_id }),
    ])
    throw unauthorized('Please sign in again.')
  }
  if (session.expires_at < now()) throw unauthorized('Please sign in again.')

  const user = await loadUser(c, session.user_id)
  if (!user || user.status !== 'active') throw unauthorized('Please sign in again.')

  const tokens = await startSession(
    c,
    { id: user.id, role: user.role, token_version: user.token_version },
    { familyId: session.family_id, replaceSessionId: session.id },
  )
  return c.json({ user: userPayload(user), ...tokens })
})

auth.post('/auth/logout', async (c) => {
  const body = refreshSchema.safeParse(await c.req.json().catch(() => ({})))
  if (body.success) {
    await c.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE refresh_hash = ? AND revoked_at IS NULL')
      .bind(now(), await sha256Hex(body.data.refreshToken))
      .run()
  }
  return c.json({ ok: true }) // Always succeeds: nothing to learn from the answer.
})

auth.post('/auth/logout-all', requireAuth, async (c) => {
  const user = c.get('user')
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE users SET token_version = token_version + 1, updated_at = ? WHERE id = ?').bind(now(), user.id),
    c.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').bind(now(), user.id),
    auditStmt(c, user.id, 'auth.logout_all', 'user', user.id),
  ])
  return c.json({ ok: true })
})

auth.get('/me', requireAuth, async (c) => {
  const row = await loadUser(c, c.get('user').id)
  return c.json({ user: userPayload(row!) })
})

auth.patch('/me', requireAuth, async (c) => {
  const user = c.get('user')
  const changes = parse(profileSchema, await jsonBody(c))

  const columns: Record<keyof typeof changes, string> = {
    fullName: 'full_name',
    phone: 'phone',
    country: 'country',
    company: 'company',
  }
  const entries = Object.entries(changes) as [keyof typeof changes, unknown][]
  const setClause = entries.map(([key]) => `${columns[key]} = ?`).join(', ')

  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE users SET ${setClause}, updated_at = ? WHERE id = ?`).bind(...entries.map(([, v]) => v), now(), user.id),
    auditStmt(c, user.id, 'user.update_profile', 'user', user.id, { fields: entries.map(([key]) => key) }),
  ])
  return c.json({ user: userPayload((await loadUser(c, user.id))!) })
})

/**
 * Step 1 of "I forgot my password". The answer is always the same, whether or not the email has an account,
 * so this cannot be used to find out who is registered.
 */
auth.post('/auth/forgot-password', async (c) => {
  const { email } = parse(forgotPasswordSchema, await jsonBody(c))
  const reply = { ok: true, message: 'If an account exists for that email, a reset link is on its way.' }

  const user = await first<{ id: string; email: string; full_name: string; status: string }>(
    c.env.DB.prepare('SELECT id, email, full_name, status FROM users WHERE email = ?').bind(email),
  )
  if (!user || user.status !== 'active') return c.json(reply)

  // At most three links an hour per account, so nobody can flood an inbox. Extra requests are quietly ignored.
  const recent = await first<{ n: number }>(
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM password_resets WHERE user_id = ? AND created_at > ?').bind(user.id, new Date(Date.now() - 60 * 60 * 1000).toISOString()),
  )
  if ((recent?.n ?? 0) >= RESET_MAX_PER_HOUR) return c.json(reply)

  const token = randomToken()
  await c.env.DB.batch([
    // Only the newest link works.
    c.env.DB.prepare('UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL').bind(now(), user.id),
    c.env.DB.prepare('INSERT INTO password_resets (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)').bind(
      newId(),
      user.id,
      await sha256Hex(token),
      new Date(Date.now() + RESET_TTL_MS).toISOString(),
    ),
    auditStmt(c, user.id, 'auth.forgot_password', 'user', user.id),
  ])

  if (!c.env.APP_URL) {
    console.error('APP_URL is not set, so the password reset link cannot be built.')
    return c.json(reply)
  }
  const link = `${c.env.APP_URL.replace(/\/+$/, '')}/reset-password?token=${token}`
  // Sent after the reply goes out, so the response takes the same time for every email address.
  c.executionCtx.waitUntil(
    sendEmail(c.env, {
      to: user.email,
      subject: 'Reset your Build OS password',
      text: [
        `Hello ${user.full_name},`,
        '',
        'We received a request to reset your Build OS password. Open this link to choose a new one:',
        link,
        '',
        'The link works once and expires in 30 minutes. If you did not ask for this, ignore this email: your password has not changed.',
      ].join('\n'),
    }),
  )
  return c.json(reply)
})

/** Step 2: the link from the email. One use only; signs the account out everywhere. */
auth.post('/auth/reset-password', async (c) => {
  const body = parse(resetPasswordSchema, await jsonBody(c))
  const invalid = () => new ApiError(400, 'invalid_reset_token', 'This reset link is invalid or has expired. Please request a new one.')

  const row = await first<{ id: string; user_id: string; email: string; full_name: string }>(
    c.env.DB.prepare(
      `SELECT r.id, r.user_id, u.email, u.full_name FROM password_resets r JOIN users u ON u.id = r.user_id
        WHERE r.token_hash = ? AND r.used_at IS NULL AND r.expires_at > ? AND u.status = 'active'`,
    ).bind(await sha256Hex(body.token), now()),
  )
  if (!row) throw invalid()

  // Each statement runs only if the one before it changed a row, so a link used twice at once works exactly once.
  const results = await c.env.DB.batch([
    c.env.DB.prepare('UPDATE password_resets SET used_at = ? WHERE id = ? AND used_at IS NULL').bind(now(), row.id),
    c.env.DB.prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1, updated_at = ? WHERE id = ? AND changes() > 0').bind(
      await hashPassword(body.password),
      now(),
      row.user_id,
    ),
    auditStmt(c, row.user_id, 'auth.reset_password', 'user', row.user_id, undefined, true),
    c.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND changes() > 0').bind(now(), row.user_id),
    c.env.DB.prepare('UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL').bind(now(), row.user_id),
  ])
  if (results[1]!.meta.changes !== 1) throw invalid()

  c.executionCtx.waitUntil(
    sendEmail(c.env, {
      to: row.email,
      subject: 'Your Build OS password was changed',
      text: `Hello ${row.full_name},\n\nYour Build OS password was just changed and you were signed out of all devices. If this was not you, reset your password again straight away and contact support.`,
    }),
  )
  return c.json({ ok: true, message: 'Your password has been changed. You can now log in.' })
})

auth.post('/me/password', requireAuth, async (c) => {
  const user = c.get('user')
  const body = parse(passwordChangeSchema, await jsonBody(c))

  // A stolen access token must not be able to guess the current password without limit.
  const throttleKey = `pw|${user.id}`
  await assertNotLocked(c, throttleKey)

  const row = await first<{ password_hash: string }>(c.env.DB.prepare('SELECT password_hash FROM users WHERE id = ?').bind(user.id))
  if (!row || !(await verifyPassword(body.currentPassword, row.password_hash))) {
    await recordFailure(c, throttleKey)
    throw new ApiError(400, 'wrong_password', 'Your current password is not correct.')
  }
  await clearFailures(c, throttleKey)
  if (body.currentPassword === body.newPassword) {
    throw new ApiError(400, 'password_unchanged', 'Choose a password you have not used here.')
  }

  // New password: every other device is signed out; this one gets a fresh pair.
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1, updated_at = ? WHERE id = ?').bind(
      await hashPassword(body.newPassword),
      now(),
      user.id,
    ),
    c.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').bind(now(), user.id),
    auditStmt(c, user.id, 'auth.change_password', 'user', user.id),
  ])

  const fresh = (await loadUser(c, user.id))!
  const tokens = await startSession(c, { id: fresh.id, role: fresh.role, token_version: fresh.token_version })
  return c.json({ ok: true, ...tokens })
})

