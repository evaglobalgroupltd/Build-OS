/* =============================================================================
 * api/src/verification.ts
 *
 * Identity and business verification (KYC). A person uploads their documents, submits them for review, and an
 * admin approves them or asks for changes. A verified account can then withdraw money (WITHDRAW_REQUIRE_VERIFIED).
 *
 *   GET    /api/verification                              my status, what is required, what I have uploaded
 *   PUT    /api/verification/documents/:docType           upload (or replace) one document
 *   DELETE /api/verification/documents/:docType           remove one
 *   GET    /api/verification/documents/:docType/file      view my own document
 *   POST   /api/verification/submit                       send everything for review
 *
 *   GET    /api/admin/verification                        the queue (?status=pending by default)
 *   GET    /api/admin/verification/:userId                one person and their documents
 *   GET    /api/admin/verification/:userId/documents/:docType/file   view a document (logged)
 *   POST   /api/admin/verification/:userId/decision       approve, reject, or ask for changes
 *
 * These files are private: only the owner and admins can open them, they are never cached, and every admin
 * view is written to the audit log.
 * ========================================================================== */

import { Hono } from 'hono'
import { z } from 'zod'

import { requireAuth, requireRole } from './auth'
import { all, ApiError, auditStmt, badRequest, conflict, first, jsonBody, newId, notFound, now, pageQuery, parse, type AppEnv, type Ctx } from './lib'
import { notify } from './notifications'
import { looksLike } from './projects'

export const verification = new Hono<AppEnv>()

const ID_TYPES = ['national_id', 'passport', 'drivers_license', 'voters_card'] as const
const DOC_TYPES = [...ID_TYPES, 'proof_of_address', 'business_registration', 'professional_license'] as const
type DocType = (typeof DOC_TYPES)[number]
const docTypeSchema = z.enum(DOC_TYPES)

const ALLOWED_FILE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
const MAX_DOC_BYTES = 10 * 1024 * 1024

const DOC_LABEL: Record<DocType, string> = {
  national_id: 'National ID card',
  passport: 'International passport',
  drivers_license: "Driver's licence",
  voters_card: "Voter's card",
  proof_of_address: 'Proof of address (a recent utility bill or bank statement)',
  business_registration: 'Business registration (CAC certificate)',
  professional_license: 'Professional licence or membership',
}

interface Requirement {
  key: string
  label: string
  /** Any one of these document types satisfies the requirement. */
  accepts: DocType[]
  required: boolean
}

/** What each kind of account must provide. */
export function requirementsFor(role: string): Requirement[] {
  if (role === 'admin') return []
  const list: Requirement[] = [
    { key: 'identity', label: 'A government-issued ID', accepts: [...ID_TYPES], required: true },
    { key: 'address', label: DOC_LABEL.proof_of_address, accepts: ['proof_of_address'], required: true },
  ]
  if (role === 'contractor' || role === 'market_place') list.push({ key: 'business', label: DOC_LABEL.business_registration, accepts: ['business_registration'], required: true })
  if (role === 'professional') list.push({ key: 'license', label: DOC_LABEL.professional_license, accepts: ['professional_license'], required: false })
  return list
}

type VerificationStatus = 'unverified' | 'pending' | 'verified' | 'rejected' | 'resubmission_required'
const EDITABLE: VerificationStatus[] = ['unverified', 'rejected', 'resubmission_required']

interface PersonRow {
  id: string
  email: string
  full_name: string
  role: string
  verification_status: VerificationStatus
  verification_note: string | null
  verification_submitted_at: string | null
}
interface DocRow {
  id: string
  user_id: string
  doc_type: DocType
  file_key: string
  file_type: string
  file_size: number
  status: 'uploaded' | 'approved' | 'rejected'
  created_at: string
  updated_at: string
}

const PERSON_SQL = 'SELECT id, email, full_name, role, verification_status, verification_note, verification_submitted_at FROM users WHERE id = ?'
const loadPerson = (c: Ctx, id: string) => first<PersonRow>(c.env.DB.prepare(PERSON_SQL).bind(id))
const docsOf = (c: Ctx, userId: string) => all<DocRow>(c.env.DB.prepare('SELECT * FROM verification_documents WHERE user_id = ? ORDER BY created_at').bind(userId))

const docPayload = (row: DocRow) => ({ docType: row.doc_type, label: DOC_LABEL[row.doc_type], fileType: row.file_type, fileSize: row.file_size, status: row.status, updatedAt: row.updated_at })

/** Which required items are still missing. */
function missingFor(role: string, docs: DocRow[]) {
  const have = new Set(docs.map((d) => d.doc_type))
  return requirementsFor(role).filter((r) => r.required && !r.accepts.some((type) => have.has(type)))
}

async function overview(c: Ctx, person: PersonRow) {
  const docs = await docsOf(c, person.id)
  const missing = missingFor(person.role, docs)
  return {
    status: person.verification_status,
    note: person.verification_note,
    submittedAt: person.verification_submitted_at,
    canEdit: EDITABLE.includes(person.verification_status),
    canSubmit: EDITABLE.includes(person.verification_status) && missing.length === 0,
    requirements: requirementsFor(person.role).map((r) => ({ ...r, acceptsLabels: r.accepts.map((type) => ({ docType: type, label: DOC_LABEL[type] })) })),
    missing: missing.map((r) => r.key),
    documents: docs.map(docPayload),
  }
}

function streamFile(object: R2ObjectBody, fileType: string, name: string) {
  return new Response(object.body, {
    headers: {
      'Content-Type': fileType,
      'Content-Length': String(object.size),
      'Content-Disposition': `inline; filename="${name.replace(/[^\w.\- ]/g, '_')}"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

const keyFor = (userId: string, docType: DocType) => `verification/${userId}/${docType}`

/* ------------------------------------------------------------ my own side */

verification.use('/verification', requireAuth)
verification.use('/verification/*', requireAuth)

verification.get('/verification', async (c) => {
  const person = await loadPerson(c, c.get('user').id)
  if (!person) throw notFound('That account')
  return c.json(await overview(c, person))
})

async function editablePerson(c: Ctx) {
  const person = await loadPerson(c, c.get('user').id)
  if (!person) throw notFound('That account')
  if (!EDITABLE.includes(person.verification_status)) {
    throw conflict('not_editable', person.verification_status === 'pending' ? 'Your documents are being reviewed, so they cannot be changed right now.' : 'Your account is already verified.')
  }
  return person
}

verification.put('/verification/documents/:docType', async (c) => {
  const docType = parse(docTypeSchema, c.req.param('docType'))
  const person = await editablePerson(c)
  if (!requirementsFor(person.role).some((r) => r.accepts.includes(docType))) throw badRequest('That document is not needed for your account.')

  const contentType = (c.req.header('Content-Type') ?? '').split(';')[0]!.trim().toLowerCase()
  if (!ALLOWED_FILE_TYPES.includes(contentType)) throw badRequest('Upload a JPG, PNG, WebP or PDF file.')
  const bytes = await c.req.arrayBuffer()
  if (bytes.byteLength === 0) throw badRequest('The file is empty.')
  if (bytes.byteLength > MAX_DOC_BYTES) throw new ApiError(413, 'payload_too_large', 'That file is larger than 10 MB.')
  if (!looksLike(contentType, bytes)) throw badRequest(`That file does not look like a real ${contentType}. Please upload the original file.`)

  const key = keyFor(person.id, docType)
  await c.env.FILES.put(key, bytes, { httpMetadata: { contentType } })
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO verification_documents (id, user_id, doc_type, file_key, file_type, file_size) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, doc_type) DO UPDATE SET file_key = excluded.file_key, file_type = excluded.file_type, file_size = excluded.file_size,
                                                    status = 'uploaded', updated_at = ?`,
    ).bind(newId(), person.id, docType, key, contentType, bytes.byteLength, now()),
    auditStmt(c, person.id, 'verification.upload', 'user', person.id, { docType, size: bytes.byteLength }),
  ])
  return c.json(await overview(c, person))
})

verification.delete('/verification/documents/:docType', async (c) => {
  const docType = parse(docTypeSchema, c.req.param('docType'))
  const person = await editablePerson(c)
  await c.env.FILES.delete(keyFor(person.id, docType))
  const removed = await c.env.DB.prepare('DELETE FROM verification_documents WHERE user_id = ? AND doc_type = ?').bind(person.id, docType).run()
  if (removed.meta.changes === 0) throw notFound('That document')
  return c.json(await overview(c, person))
})

verification.get('/verification/documents/:docType/file', async (c) => {
  const docType = parse(docTypeSchema, c.req.param('docType'))
  const user = c.get('user')
  const doc = await first<DocRow>(c.env.DB.prepare('SELECT * FROM verification_documents WHERE user_id = ? AND doc_type = ?').bind(user.id, docType))
  const object = doc ? await c.env.FILES.get(doc.file_key) : null
  if (!doc || !object) throw notFound('That document')
  return streamFile(object, doc.file_type, DOC_LABEL[docType])
})

verification.post('/verification/submit', async (c) => {
  const person = await editablePerson(c)
  const missing = missingFor(person.role, await docsOf(c, person.id))
  if (missing.length > 0) {
    throw new ApiError(400, 'documents_missing', `Please upload: ${missing.map((r) => r.label).join('; ')}.`, { missing: missing.map((r) => r.key) })
  }

  const result = await c.env.DB.batch([
    c.env.DB.prepare(
      "UPDATE users SET verification_status = 'pending', verification_note = NULL, verification_submitted_at = ?, updated_at = ? WHERE id = ? AND verification_status IN ('unverified','rejected','resubmission_required')",
    ).bind(now(), now(), person.id),
    c.env.DB.prepare("UPDATE verification_documents SET status = 'uploaded' WHERE user_id = ?").bind(person.id),
    auditStmt(c, person.id, 'verification.submit', 'user', person.id),
  ])
  if (result[0]!.meta.changes !== 1) throw conflict('not_editable', 'Your documents were already sent for review.')

  const admins = await all<{ id: string }>(c.env.DB.prepare("SELECT id FROM users WHERE role = 'admin' AND status = 'active'"))
  await notify(c, admins.map((a) => a.id), { type: 'system', title: `Verification to review: ${person.full_name}`, body: 'Documents are waiting in the verification queue.', entityType: 'verification' })
  return c.json(await overview(c, { ...person, verification_status: 'pending' }))
})

/* ------------------------------------------------------------- admin side */

const queueQuery = pageQuery.extend({ status: z.enum(['unverified', 'pending', 'verified', 'rejected', 'resubmission_required']).default('pending') })

verification.get('/admin/verification', requireAuth, requireRole('admin'), async (c) => {
  const query = parse(queueQuery, c.req.query())
  const rows = await all<PersonRow & { documents: number }>(
    c.env.DB.prepare(
      `SELECT u.id, u.email, u.full_name, u.role, u.verification_status, u.verification_note, u.verification_submitted_at,
              (SELECT COUNT(*) FROM verification_documents d WHERE d.user_id = u.id) AS documents
         FROM users u WHERE u.verification_status = ? AND u.role != 'admin'
        ORDER BY u.verification_submitted_at ASC, u.created_at ASC LIMIT ? OFFSET ?`,
    ).bind(query.status, query.limit, query.offset),
  )
  return c.json({
    people: rows.map((r) => ({ id: r.id, fullName: r.full_name, email: r.email, role: r.role, status: r.verification_status, submittedAt: r.verification_submitted_at, documents: r.documents })),
    limit: query.limit,
    offset: query.offset,
  })
})

verification.get('/admin/verification/:userId', requireAuth, requireRole('admin'), async (c) => {
  const person = await loadPerson(c, c.req.param('userId'))
  if (!person) throw notFound('That person')
  return c.json({ person: { id: person.id, fullName: person.full_name, email: person.email, role: person.role }, ...(await overview(c, person)) })
})

verification.get('/admin/verification/:userId/documents/:docType/file', requireAuth, requireRole('admin'), async (c) => {
  const docType = parse(docTypeSchema, c.req.param('docType'))
  const userId = c.req.param('userId')
  const doc = await first<DocRow>(c.env.DB.prepare('SELECT * FROM verification_documents WHERE user_id = ? AND doc_type = ?').bind(userId, docType))
  const object = doc ? await c.env.FILES.get(doc.file_key) : null
  if (!doc || !object) throw notFound('That document')
  // Looking at someone's ID is itself an event worth recording.
  await c.env.DB.batch([auditStmt(c, c.get('user').id, 'verification.view_document', 'user', userId, { docType })])
  return streamFile(object, doc.file_type, DOC_LABEL[docType])
})

const decisionSchema = z
  .object({ decision: z.enum(['approve', 'reject', 'request_changes']), note: z.string().trim().max(1000).optional() })
  .refine((v) => v.decision === 'approve' || (v.note && v.note.length >= 3), { message: 'Tell the person what is wrong.', path: ['note'] })

verification.post('/admin/verification/:userId/decision', requireAuth, requireRole('admin'), async (c) => {
  const actor = c.get('user').id
  const person = await loadPerson(c, c.req.param('userId'))
  if (!person) throw notFound('That person')
  const body = parse(decisionSchema, await jsonBody(c))
  if (person.verification_status !== 'pending') throw conflict('not_pending', 'This person has not sent documents for review, or they were already decided.')

  const next: VerificationStatus = body.decision === 'approve' ? 'verified' : body.decision === 'reject' ? 'rejected' : 'resubmission_required'
  const stamp = now()
  const result = await c.env.DB.batch([
    c.env.DB.prepare("UPDATE users SET verification_status = ?, verification_note = ?, updated_at = ? WHERE id = ? AND verification_status = 'pending'").bind(next, body.note ?? null, stamp, person.id),
    c.env.DB.prepare('UPDATE verification_documents SET status = ?, updated_at = ? WHERE user_id = ? AND changes() > 0').bind(body.decision === 'approve' ? 'approved' : 'rejected', stamp, person.id),
    auditStmt(c, actor, `verification.${body.decision}`, 'user', person.id, { note: body.note }, true),
  ])
  if (result[0]!.meta.changes !== 1) throw conflict('not_pending', 'Someone else just decided this. Reload to see the result.')

  await notify(
    c,
    [person.id],
    body.decision === 'approve'
      ? { type: 'system', title: 'You are verified', body: 'Your documents were approved. Your account now shows as verified.' }
      : { type: 'system', title: body.decision === 'reject' ? 'Verification not approved' : 'Please send your documents again', body: body.note },
  )
  return c.json({ ok: true, status: next })
})
