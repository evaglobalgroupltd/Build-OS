/* =============================================================================
 * api/src/lib.ts
 *
 * Everything the route files share: environment types, errors, request
 * validation, password and token crypto, and small database helpers.
 *
 * Conventions used across the API
 *  - Money is ALWAYS an integer number of kobo (1 naira = 100 kobo). Never floats.
 *  - Timestamps are ISO-8601 UTC strings.
 *  - Errors are { error: { code, message, details? } } with a matching HTTP status.
 *  - Anything that changes data writes an audit_log row in the SAME D1 batch, so a
 *    change and its audit record succeed or fail together.
 * ========================================================================== */

import type { Context } from 'hono'
import { z } from 'zod'

/* ------------------------------------------------------------------ types */

export const ROLES = [
  'client',
  'diaspora_client',
  'contractor',
  'market_place',
  'project_manager',
  'professional',
  'admin',
] as const
export type Role = (typeof ROLES)[number]

/** Roles a person may sign themselves up as. Project managers and admins are created by an admin. */
export const SELF_REGISTER_ROLES = ['client', 'diaspora_client', 'contractor', 'market_place', 'professional'] as const

export const CLIENT_ROLES: readonly Role[] = ['client', 'diaspora_client']

export interface Env {
  DB: D1Database
  FILES: R2Bucket
  /** Secret used to sign access tokens. Set with: wrangler secret put JWT_SECRET */
  JWT_SECRET: string
  ENVIRONMENT: string
  /** Comma-separated list of browser origins allowed to call the API. */
  ALLOWED_ORIGINS: string
  /** Platform fee taken from each milestone payment, in basis points (100 = 1%). "0" means no fee. */
  PLATFORM_FEE_BPS: string
  /** Which payment provider handles pay-ins: "mock" for now. */
  PAYMENT_PROVIDER: string
  /** Shared secret that proves a payment webhook really came from the provider. wrangler secret put PAYMENT_WEBHOOK_SECRET */
  PAYMENT_WEBHOOK_SECRET: string
  /** "true" writes emails to the Worker log instead of sending them. Test setups only: ignored in production. */
  EMAIL_LOG_ONLY?: string
  /** Resend API key for sending email. wrangler secret put RESEND_API_KEY */
  RESEND_API_KEY?: string
  /** The sender shown on emails, for example: Build OS <no-reply@yourdomain.com> */
  EMAIL_FROM?: string
  /** The public address of the website, used to build links in emails, for example https://build-os.example.com */
  APP_URL?: string
  /** Paystack secret key (sk_live_... / sk_test_...). wrangler secret put PAYSTACK_SECRET_KEY */
  PAYSTACK_SECRET_KEY?: string
  /** Where Paystack sends the customer after paying, for example https://your-site/wallet. Optional. */
  PAYSTACK_CALLBACK_URL?: string
  /** "true" means a contractor must have a verified account before bidding on a project. */
  REQUIRE_VERIFIED_TO_BID?: string
  /** "true" means a person must confirm their email address (by the link we send) before withdrawing money. */
  REQUIRE_VERIFIED_EMAIL?: string
  /** "true" means only accounts with verification_status = 'verified' can withdraw. Recommended in production. */
  WITHDRAW_REQUIRE_VERIFIED?: string
  /** Most a person can withdraw in any rolling 24 hours, in kobo. Empty or "0" means no limit. */
  WITHDRAW_DAILY_LIMIT_KOBO?: string
}

export interface AuthUser {
  id: string
  role: Role
  email: string
  fullName: string
}

export type AppEnv = {
  Bindings: Env
  Variables: { user: AuthUser; ip: string }
}

export type Ctx = Context<AppEnv>

/* ----------------------------------------------------------------- errors */

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message)
  }
}

export const badRequest = (message: string, details?: unknown) => new ApiError(400, 'bad_request', message, details)
export const unauthorized = (message = 'Please sign in again.') => new ApiError(401, 'unauthorized', message)
export const forbidden = (message = 'You do not have permission to do that.') => new ApiError(403, 'forbidden', message)
export const notFound = (what = 'That') => new ApiError(404, 'not_found', `${what} was not found.`)
export const conflict = (code: string, message: string) => new ApiError(409, code, message)

/* ------------------------------------------------------------- validation */

export function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const result = schema.safeParse(data)
  if (!result.success) {
    throw new ApiError(
      400,
      'validation_error',
      'Some fields are not valid.',
      result.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    )
  }
  return result.data
}

export async function jsonBody(c: Ctx): Promise<unknown> {
  try {
    return await c.req.json()
  } catch {
    throw badRequest('Send a JSON body.')
  }
}

/** Reusable field schemas. */
export const fields = {
  email: z
    .string()
    .trim()
    .toLowerCase()
    .email('Enter a valid email address.')
    .max(254),
  password: z
    .string()
    .min(8, 'Use at least 8 characters.')
    .max(128, 'Use at most 128 characters.')
    .refine((p) => /[A-Za-z]/.test(p) && /[0-9]/.test(p), 'Include letters and numbers.'),
  fullName: z.string().trim().min(2, 'Enter your full name.').max(120),
  phone: z
    .string()
    .trim()
    .regex(/^[0-9+\s-]{10,15}$/, 'Enter a valid phone number.'),
  id: z.string().trim().min(1).max(64),
  /** Kobo. Integer, zero or more, capped so arithmetic can never overflow a JS safe integer. */
  kobo: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER / 1000),
  isoDate: z.string().regex(/^\d{4}-\d{2}-\d{2}/, 'Use a date like 2026-12-31.'),
}

export const pageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
})

/* ------------------------------------------------------------------ misc */

/** Escapes ! % _ so a search term is matched literally. Pair with `LIKE ? ESCAPE '!'`. */
export const escapeLike = (term: string) => term.replace(/[!%_]/g, '!$&')

/**
 * The mock payment provider credits wallets without real money, so it is allowed ONLY in
 * development and test. Any other ENVIRONMENT value (including a missing or misspelt one) fails closed.
 */
export const mockPaymentsAllowed = (env: Env) =>
  env.PAYMENT_PROVIDER === 'mock' && ['development', 'test'].includes(env.ENVIRONMENT)

export const now = () => new Date().toISOString()
export const newId = () => crypto.randomUUID()

/** Stringified, size-limited audit metadata. */
const meta = (value: unknown) => (value === undefined ? null : JSON.stringify(value).slice(0, 4000))

/**
 * Returns a prepared INSERT for audit_log. Add it to the same db.batch([...]) as the change it records.
 */
export function auditStmt(
  c: Ctx,
  actorId: string | null,
  action: string,
  entityType: string,
  entityId: string | null,
  details?: unknown,
  /** When true, the row is written only if the statement just before it in the batch changed a row. */
  onlyIfChanged = false,
): D1PreparedStatement {
  const values = [actorId, action, entityType, entityId, meta(details), c.get('ip') ?? null, now()]
  const columns = 'actor_id, action, entity_type, entity_id, meta, ip, created_at'
  return onlyIfChanged
    ? c.env.DB.prepare(`INSERT INTO audit_log (${columns}) SELECT ?, ?, ?, ?, ?, ?, ? WHERE changes() > 0`).bind(...values)
    : c.env.DB.prepare(`INSERT INTO audit_log (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(...values)
}

/* ------------------------------------------------------------ crypto: base */

const encoder = new TextEncoder()

const toBase64 = (bytes: ArrayBuffer | Uint8Array) => {
  let binary = ''
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte)
  return btoa(binary)
}
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0))

const toBase64Url = (bytes: Uint8Array) => toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/** Constant-time comparison, so response time does not leak how much of a secret matched. */
export function safeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
}

/* ------------------------------------------------------------- passwords */

/** Cloudflare Workers allow at most 100,000 PBKDF2 iterations. */
const PBKDF2_ITERATIONS = 100_000

async function derive(password: string, salt: Uint8Array, iterations: number): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits'])
  return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256)
}

/** Format: pbkdf2-sha256$<iterations>$<salt base64>$<hash base64>. scripts/create-admin.mjs writes the same format. */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const hash = await derive(password, salt, PBKDF2_ITERATIONS)
  return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${toBase64(salt)}$${toBase64(hash)}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, iterations, salt, hash] = stored.split('$')
  if (scheme !== 'pbkdf2-sha256' || !iterations || !salt || !hash) return false
  const rounds = Number(iterations)
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > PBKDF2_ITERATIONS) return false
  const candidate = await derive(password, fromBase64(salt), rounds)
  return safeEqual(new Uint8Array(candidate), fromBase64(hash))
}

/** HMAC-SHA256 as lower-case hex. Used to sign and verify payment webhooks. */
export async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(message))
  return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export const hexEqual = (a: string, b: string) => safeEqual(encoder.encode(a), encoder.encode(b))

/** A real hash of a throwaway password, used so a login for an unknown email costs the same time as a real one. */
export const DUMMY_HASH_PROMISE = hashPassword('not-a-real-password-1')

/* ---------------------------------------------------------------- tokens */

/** Opaque random token (for refresh tokens). */
export const randomToken = (bytes = 32) => toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)))

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/* --------------------------------------------------------------- database */

export async function first<T>(stmt: D1PreparedStatement): Promise<T | null> {
  return (await stmt.first<T>()) ?? null
}

export async function all<T>(stmt: D1PreparedStatement): Promise<T[]> {
  const result = await stmt.all<T>()
  return result.results ?? []
}

/** Clean user shape returned to the app (never includes the password hash). */
export interface UserRow {
  id: string
  email: string
  phone: string | null
  full_name: string
  role: Role
  professional_type: string | null
  country: string
  company: string | null
  status: 'active' | 'suspended'
  verification_status: string
  trust_score: number
  email_verified_at: string | null
  created_at: string
}

export const USER_COLUMNS =
  'id, email, phone, full_name, role, professional_type, country, company, status, verification_status, trust_score, email_verified_at, created_at'

export const userPayload = (row: UserRow) => ({
  id: row.id,
  email: row.email,
  phone: row.phone,
  fullName: row.full_name,
  role: row.role,
  professionalType: row.professional_type,
  country: row.country,
  company: row.company,
  status: row.status,
  verificationStatus: row.verification_status,
  trustScore: row.trust_score,
  emailVerified: Boolean(row.email_verified_at),
  createdAt: row.created_at,
})
