/* =============================================================================
 * api/src/admin.ts
 *
 * Admin-only: manage accounts and read the audit trail.
 *
 *   GET   /api/admin/users           search and filter accounts
 *   POST  /api/admin/users           create any account, including project managers and admins
 *   PATCH /api/admin/users/:id       suspend or reinstate, set verification status, trust score or role
 *   GET   /api/admin/audit           who did what, newest first
 * ========================================================================== */

import { Hono } from 'hono'
import { z } from 'zod'

import { requireAuth, requireRole } from './auth'
import {
  ROLES,
  USER_COLUMNS,
  all,
  auditStmt,
  badRequest,
  conflict,
  escapeLike,
  fields,
  first,
  forbidden,
  hashPassword,
  jsonBody,
  newId,
  notFound,
  now,
  pageQuery,
  parse,
  userPayload,
  type AppEnv,
  type UserRow,
} from './lib'

export const admin = new Hono<AppEnv>()
admin.use('/admin/*', requireAuth, requireRole('admin'))

const VERIFICATION = ['unverified', 'pending', 'verified', 'rejected', 'resubmission_required'] as const

const listQuery = pageQuery.extend({
  q: z.string().trim().max(100).optional(),
  role: z.enum(ROLES).optional(),
  status: z.enum(['active', 'suspended']).optional(),
})

admin.get('/admin/users', async (c) => {
  const query = parse(listQuery, c.req.query())

  const where: string[] = []
  const binds: unknown[] = []
  if (query.q) {
    where.push("(email LIKE ? ESCAPE '!' OR full_name LIKE ? ESCAPE '!')")
    const like = `%${escapeLike(query.q)}%`
    binds.push(like, like)
  }
  if (query.role) (where.push('role = ?'), binds.push(query.role))
  if (query.status) (where.push('status = ?'), binds.push(query.status))
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''

  const [rows, total] = await Promise.all([
    all<UserRow>(
      c.env.DB.prepare(`SELECT ${USER_COLUMNS} FROM users ${clause} ORDER BY created_at DESC LIMIT ? OFFSET ?`).bind(
        ...binds,
        query.limit,
        query.offset,
      ),
    ),
    first<{ n: number }>(c.env.DB.prepare(`SELECT COUNT(*) AS n FROM users ${clause}`).bind(...binds)),
  ])

  return c.json({ users: rows.map(userPayload), total: total?.n ?? 0, limit: query.limit, offset: query.offset })
})

const createSchema = z.object({
  email: fields.email,
  password: fields.password,
  fullName: fields.fullName,
  role: z.enum(ROLES),
  phone: fields.phone.optional(),
  country: z.string().trim().min(2).max(60).optional(),
  company: z.string().trim().max(120).optional(),
})

admin.post('/admin/users', async (c) => {
  const actor = c.get('user')
  const body = parse(createSchema, await jsonBody(c))

  if (await first(c.env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(body.email))) {
    throw conflict('email_taken', 'An account with this email already exists.')
  }

  const id = newId()
  try {
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO users (id, email, phone, password_hash, full_name, role, country, company, email_verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(id, body.email, body.phone ?? null, await hashPassword(body.password), body.fullName, body.role, body.country ?? 'Nigeria', body.company ?? null, now()),
      auditStmt(c, actor.id, 'admin.create_user', 'user', id, { role: body.role }),
    ])
  } catch (error) {
    // Two requests racing on the same email: the UNIQUE index decides.
    if (String(error).includes('UNIQUE')) throw conflict('email_taken', 'An account with this email already exists.')
    throw error
  }

  const row = await first<UserRow>(c.env.DB.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`).bind(id))
  return c.json({ user: userPayload(row!) }, 201)
})

const updateSchema = z
  .object({
    status: z.enum(['active', 'suspended']),
    verificationStatus: z.enum(VERIFICATION),
    trustScore: z.number().int().min(0).max(100),
    role: z.enum(ROLES),
    /** An admin can confirm someone's email by hand, for example while testing without a working email service. */
    emailVerified: z.boolean(),
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0, 'Send at least one field to change.')

admin.patch('/admin/users/:id', async (c) => {
  const actor = c.get('user')
  const id = c.req.param('id')
  const changes = parse(updateSchema, await jsonBody(c))

  // An admin cannot lock themselves out or demote themselves by accident.
  if (id === actor.id && (changes.status === 'suspended' || (changes.role && changes.role !== 'admin'))) {
    throw forbidden('You cannot suspend or demote your own account.')
  }

  const target = await first<UserRow>(c.env.DB.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`).bind(id))
  if (!target) throw notFound('That account')

  const sets: string[] = []
  const binds: unknown[] = []
  const add = (column: string, value: unknown) => (sets.push(`${column} = ?`), binds.push(value))

  if (changes.status) add('status', changes.status)
  if (changes.verificationStatus) add('verification_status', changes.verificationStatus)
  if (changes.trustScore !== undefined) add('trust_score', changes.trustScore)
  if (changes.role) add('role', changes.role)
  if (changes.emailVerified !== undefined) add('email_verified_at', changes.emailVerified ? (target.email_verified_at ?? now()) : null)
  if (sets.length === 0) throw badRequest('Nothing to change.')

  // Suspending or changing a role ends every existing session straight away.
  const endsSessions = changes.status === 'suspended' || (changes.role && changes.role !== target.role)
  if (endsSessions) sets.push('token_version = token_version + 1')

  const statements = [
    c.env.DB.prepare(`UPDATE users SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).bind(...binds, now(), id),
    auditStmt(c, actor.id, 'admin.update_user', 'user', id, { before: { status: target.status, role: target.role, verificationStatus: target.verification_status, trustScore: target.trust_score, emailVerified: Boolean(target.email_verified_at) }, changes }),
  ]
  if (endsSessions) {
    statements.push(c.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').bind(now(), id))
  }
  await c.env.DB.batch(statements)

  const row = await first<UserRow>(c.env.DB.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`).bind(id))
  return c.json({ user: userPayload(row!) })
})

const auditQuery = pageQuery.extend({
  entityType: z.string().trim().max(40).optional(),
  entityId: z.string().trim().max(64).optional(),
  actorId: z.string().trim().max(64).optional(),
  action: z.string().trim().max(60).optional(),
})

admin.get('/admin/audit', async (c) => {
  const query = parse(auditQuery, c.req.query())

  const where: string[] = []
  const binds: unknown[] = []
  if (query.entityType) (where.push('entity_type = ?'), binds.push(query.entityType))
  if (query.entityId) (where.push('entity_id = ?'), binds.push(query.entityId))
  if (query.actorId) (where.push('actor_id = ?'), binds.push(query.actorId))
  if (query.action) (where.push('action = ?'), binds.push(query.action))
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''

  const rows = await all<{
    id: number
    actor_id: string | null
    action: string
    entity_type: string
    entity_id: string | null
    meta: string | null
    ip: string | null
    created_at: string
  }>(
    c.env.DB.prepare(`SELECT * FROM audit_log ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`).bind(...binds, query.limit, query.offset),
  )

  return c.json({
    entries: rows.map((row) => ({
      id: row.id,
      actorId: row.actor_id,
      action: row.action,
      entityType: row.entity_type,
      entityId: row.entity_id,
      details: row.meta ? JSON.parse(row.meta) : null,
      ip: row.ip,
      createdAt: row.created_at,
    })),
    limit: query.limit,
    offset: query.offset,
  })
})
