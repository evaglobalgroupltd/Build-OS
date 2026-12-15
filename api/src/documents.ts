/* =============================================================================
 * api/src/documents.ts
 *
 * The project document vault: contracts, designs, permits, invoices and reports, each with a version history.
 *
 *   GET    /api/documents                     documents on my projects (?projectId= ?category= ?q=)
 *   POST   /api/projects/:id/documents        upload a new document      (file as the request body)
 *   GET    /api/documents/:id                 one document with every version
 *   POST   /api/documents/:id/versions        upload a new version       (file as the request body)
 *   GET    /api/documents/:id/file            download (?version= for an older one)
 *   PATCH  /api/documents/:id                 rename, recategorise, change who can see it
 *   DELETE /api/documents/:id                 remove it (older files are kept for audit)
 *
 * The file is the request body and its details travel in the web address (?title=...&fileName=...), which keeps
 * uploads simple and works from the browser without extra permissions.
 * ========================================================================== */

import { Hono } from 'hono'
import { z } from 'zod'

import { access, has, type Relation } from './access'
import { requireAuth } from './auth'
import { all, ApiError, auditStmt, badRequest, conflict, escapeLike, first, forbidden, jsonBody, newId, notFound, now, pageQuery, parse, type AppEnv, type Ctx } from './lib'
import { notify } from './notifications'
import { looksLike, MAX_FILE_BYTES } from './projects'

export const documents = new Hono<AppEnv>()
documents.use('/documents', requireAuth)
documents.use('/documents/*', requireAuth)
documents.use('/projects/:id/documents', requireAuth)

const CATEGORIES = ['land_ownership', 'contracts', 'design', 'approvals', 'procurement', 'inspection', 'reports', 'payments', 'insurance', 'warranties', 'handover', 'compliance', 'other'] as const
const categorySchema = z.enum(CATEGORIES)
const visibilitySchema = z.enum(['team', 'management'])

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
const ALLOWED = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp', DOCX, XLSX, PPTX]

/** Word, Excel and PowerPoint files are zip archives, which start with "PK" and a version marker. */
const looksLikeOffice = (buffer: ArrayBuffer) => {
  const head = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 4))
  return head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04
}

interface DocRow {
  id: string
  project_id: string
  title: string
  category: (typeof CATEGORIES)[number]
  visibility: 'team' | 'management'
  uploaded_by: string
  current_version: number
  deleted_at: string | null
  created_at: string
  updated_at: string
}
interface DocView extends DocRow {
  project_name: string
  uploader_name: string
  file_name: string
  file_type: string
  file_size: number
}
interface VersionRow {
  version: number
  file_key: string
  file_name: string
  file_type: string
  file_size: number
  note: string | null
  uploader_name: string
  created_at: string
}

const VIEW_SQL = `SELECT d.*, p.name AS project_name, u.full_name AS uploader_name, v.file_name, v.file_type, v.file_size
  FROM documents d
  JOIN projects p ON p.id = d.project_id
  JOIN users u ON u.id = d.uploaded_by
  JOIN document_versions v ON v.document_id = d.id AND v.version = d.current_version`

const payload = (row: DocView) => ({
  id: row.id,
  projectId: row.project_id,
  projectName: row.project_name,
  title: row.title,
  category: row.category,
  visibility: row.visibility,
  version: row.current_version,
  fileName: row.file_name,
  fileType: row.file_type,
  fileSize: row.file_size,
  uploadedBy: { id: row.uploaded_by, fullName: row.uploader_name },
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

const canSee = (relations: Set<Relation>, visibility: 'team' | 'management') => has(relations, ...(visibility === 'team' ? (['owner', 'contractor', 'pm', 'member', 'admin'] as Relation[]) : (['owner', 'pm', 'admin'] as Relation[])))
const canUpload = (relations: Set<Relation>) => has(relations, 'owner', 'contractor', 'pm', 'member', 'admin')

/** Loads a document the signed-in person may see. Anything else looks like it does not exist. */
async function loadDoc(c: Ctx, id: string) {
  const doc = await first<DocView>(c.env.DB.prepare(`${VIEW_SQL} WHERE d.id = ? AND d.deleted_at IS NULL`).bind(id))
  if (!doc) throw notFound('That document')
  const { project, relations } = await access(c, doc.project_id)
  if (!canSee(relations, doc.visibility)) throw notFound('That document')
  return { doc, project, relations }
}

/** Reads, checks and stores an uploaded file. Returns what to record about it. */
async function storeFile(c: Ctx, key: string) {
  const contentType = (c.req.header('Content-Type') ?? '').split(';')[0]!.trim().toLowerCase()
  if (!ALLOWED.includes(contentType)) throw badRequest('Upload a PDF, image (JPG, PNG, WebP), Word, Excel or PowerPoint file.')
  const bytes = await c.req.arrayBuffer()
  if (bytes.byteLength === 0) throw badRequest('The file is empty.')
  if (bytes.byteLength > MAX_FILE_BYTES) throw new ApiError(413, 'payload_too_large', 'That file is larger than 15 MB.')
  const genuine = [DOCX, XLSX, PPTX].includes(contentType) ? looksLikeOffice(bytes) : looksLike(contentType, bytes)
  if (!genuine) throw badRequest('That file does not look like a real document of that type. Please upload the original file.')
  await c.env.FILES.put(key, bytes, { httpMetadata: { contentType } })
  return { contentType, size: bytes.byteLength }
}

const fileNameSchema = z.string().trim().min(1).max(200)
const uploadQuery = z.object({
  title: z.string().trim().min(2, 'Give the document a title.').max(200),
  category: categorySchema.default('other'),
  visibility: visibilitySchema.default('team'),
  fileName: fileNameSchema.optional(),
})

const othersOnProject = (project: { owner_id: string; contractor_id: string | null; pm_id: string | null }, visibility: 'team' | 'management') => [
  project.owner_id,
  project.pm_id,
  ...(visibility === 'team' ? [project.contractor_id] : []),
]

/* ----------------------------------------------------------------- upload */

documents.post('/projects/:id/documents', async (c) => {
  const user = c.get('user')
  const { project, relations } = await access(c, c.req.param('id'))
  if (!canUpload(relations)) throw forbidden()
  const query = parse(uploadQuery, c.req.query())
  // Only the client, project manager and admins choose who can see a document; everyone else's uploads go to the team.
  const visibility = has(relations, 'owner', 'pm', 'admin') ? query.visibility : 'team'

  const id = newId()
  const file = await storeFile(c, `documents/${project.id}/${id}/v1`)
  const fileName = query.fileName ?? query.title
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO documents (id, project_id, title, category, visibility, uploaded_by) VALUES (?, ?, ?, ?, ?, ?)').bind(id, project.id, query.title, query.category, visibility, user.id),
    c.env.DB.prepare('INSERT INTO document_versions (id, document_id, version, file_key, file_name, file_type, file_size, uploaded_by) VALUES (?, ?, 1, ?, ?, ?, ?, ?)').bind(
      newId(),
      id,
      `documents/${project.id}/${id}/v1`,
      fileName,
      file.contentType,
      file.size,
      user.id,
    ),
    auditStmt(c, user.id, 'document.upload', 'project', project.id, { documentId: id, category: query.category, size: file.size }),
  ])
  await notify(c, othersOnProject(project, visibility), { type: 'project_update', title: `New document: ${query.title}`, body: project.name, entityType: 'project', entityId: project.id })
  return c.json({ document: payload((await first<DocView>(c.env.DB.prepare(`${VIEW_SQL} WHERE d.id = ?`).bind(id)))!) }, 201)
})

documents.post('/documents/:id/versions', async (c) => {
  const user = c.get('user')
  const { doc, project, relations } = await loadDoc(c, c.req.param('id'))
  if (!canUpload(relations)) throw forbidden()
  const note = parse(z.string().trim().max(500).optional(), c.req.query('note'))
  const fileName = parse(fileNameSchema.optional(), c.req.query('fileName'))

  const version = doc.current_version + 1
  // A fresh random suffix, so two uploads at the same moment can never overwrite each other's file.
  const key = `documents/${project.id}/${doc.id}/v${version}-${newId().slice(0, 8)}`
  const file = await storeFile(c, key)
  try {
    await c.env.DB.batch([
      c.env.DB.prepare('INSERT INTO document_versions (id, document_id, version, file_key, file_name, file_type, file_size, note, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(
        newId(),
        doc.id,
        version,
        key,
        fileName ?? doc.file_name,
        file.contentType,
        file.size,
        note ?? null,
        user.id,
      ),
      // Two people uploading at the same moment cannot both become the same version number.
      c.env.DB.prepare('UPDATE documents SET current_version = ?, updated_at = ? WHERE id = ? AND current_version = ? AND changes() > 0').bind(version, now(), doc.id, doc.current_version),
      auditStmt(c, user.id, 'document.version', 'project', project.id, { documentId: doc.id, version }),
    ])
  } catch (error) {
    if (String(error).includes('UNIQUE')) throw conflict('version_conflict', 'Someone else just uploaded a new version. Reload and try again.')
    throw error
  }
  await notify(c, othersOnProject(project, doc.visibility), { type: 'project_update', title: `New version of ${doc.title}`, body: `Version ${version}${note ? `: ${note}` : ''}`, entityType: 'project', entityId: project.id })
  return c.json({ document: payload((await first<DocView>(c.env.DB.prepare(`${VIEW_SQL} WHERE d.id = ?`).bind(doc.id)))!) }, 201)
})

/* ---------------------------------------------------------------- reading */

const listQuery = pageQuery.extend({ projectId: z.string().max(64).optional(), category: categorySchema.optional(), q: z.string().trim().max(100).optional() })

documents.get('/documents', async (c) => {
  const user = c.get('user')
  const query = parse(listQuery, c.req.query())
  const where = ['d.deleted_at IS NULL']
  const binds: unknown[] = []
  if (user.role !== 'admin') {
    // Management-only documents are for the client and project manager; team documents are for everyone on the project.
    where.push(
      `(p.owner_id = ? OR p.pm_id = ? OR (d.visibility = 'team' AND (p.contractor_id = ? OR EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.user_id = ?))))`,
    )
    binds.push(user.id, user.id, user.id, user.id)
  }
  if (query.projectId) {
    where.push('d.project_id = ?')
    binds.push(query.projectId)
  }
  if (query.category) {
    where.push('d.category = ?')
    binds.push(query.category)
  }
  if (query.q) {
    where.push("(d.title LIKE ? ESCAPE '!' OR v.file_name LIKE ? ESCAPE '!')")
    const like = `%${escapeLike(query.q)}%`
    binds.push(like, like)
  }
  const rows = await all<DocView>(c.env.DB.prepare(`${VIEW_SQL} WHERE ${where.join(' AND ')} ORDER BY d.updated_at DESC, d.id DESC LIMIT ? OFFSET ?`).bind(...binds, query.limit, query.offset))
  return c.json({ documents: rows.map(payload), limit: query.limit, offset: query.offset })
})

documents.get('/documents/:id', async (c) => {
  const { doc, relations } = await loadDoc(c, c.req.param('id'))
  const versions = await all<VersionRow>(
    c.env.DB.prepare(
      `SELECT v.version, v.file_key, v.file_name, v.file_type, v.file_size, v.note, u.full_name AS uploader_name, v.created_at
         FROM document_versions v JOIN users u ON u.id = v.uploaded_by WHERE v.document_id = ? ORDER BY v.version DESC`,
    ).bind(doc.id),
  )
  const user = c.get('user')
  return c.json({
    document: payload(doc),
    canEdit: has(relations, 'owner', 'pm', 'admin') || doc.uploaded_by === user.id,
    canUpload: canUpload(relations),
    versions: versions.map((v) => ({ version: v.version, fileName: v.file_name, fileType: v.file_type, fileSize: v.file_size, note: v.note, uploadedBy: v.uploader_name, createdAt: v.created_at })),
  })
})

documents.get('/documents/:id/file', async (c) => {
  const { doc } = await loadDoc(c, c.req.param('id'))
  const wanted = c.req.query('version') ? Number(c.req.query('version')) : doc.current_version
  if (!Number.isInteger(wanted) || wanted < 1) throw badRequest('Choose a valid version.')
  const version = await first<{ file_key: string; file_name: string; file_type: string }>(
    c.env.DB.prepare('SELECT file_key, file_name, file_type FROM document_versions WHERE document_id = ? AND version = ?').bind(doc.id, wanted),
  )
  const object = version ? await c.env.FILES.get(version.file_key) : null
  if (!version || !object) throw notFound('That file')
  return new Response(object.body, {
    headers: {
      'Content-Type': version.file_type,
      'Content-Length': String(object.size),
      'Content-Disposition': `inline; filename="${version.file_name.replace(/[^\w.\- ]/g, '_')}"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
})

/* ------------------------------------------------------- changing and removing */

const patchSchema = z.object({ title: z.string().trim().min(2).max(200).optional(), category: categorySchema.optional(), visibility: visibilitySchema.optional() }).refine((v) => Object.keys(v).length > 0, { message: 'Nothing to change.' })

documents.patch('/documents/:id', async (c) => {
  const user = c.get('user')
  const { doc, relations } = await loadDoc(c, c.req.param('id'))
  if (!has(relations, 'owner', 'pm', 'admin') && doc.uploaded_by !== user.id) throw forbidden()
  const changes = parse(patchSchema, await jsonBody(c))
  if (changes.visibility && !has(relations, 'owner', 'pm', 'admin')) throw forbidden('Only the client or project manager can change who sees a document.')

  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE documents SET title = ?, category = ?, visibility = ?, updated_at = ? WHERE id = ?').bind(changes.title ?? doc.title, changes.category ?? doc.category, changes.visibility ?? doc.visibility, now(), doc.id),
    auditStmt(c, user.id, 'document.update', 'project', doc.project_id, { documentId: doc.id, ...changes }),
  ])
  return c.json({ document: payload((await first<DocView>(c.env.DB.prepare(`${VIEW_SQL} WHERE d.id = ?`).bind(doc.id)))!) })
})

documents.delete('/documents/:id', async (c) => {
  const user = c.get('user')
  const { doc, relations } = await loadDoc(c, c.req.param('id'))
  if (!has(relations, 'owner', 'pm', 'admin') && doc.uploaded_by !== user.id) throw forbidden()
  // The record is hidden, not erased: the files and history stay for audit and disputes.
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE documents SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL').bind(now(), now(), doc.id),
    auditStmt(c, user.id, 'document.delete', 'project', doc.project_id, { documentId: doc.id, title: doc.title }),
  ])
  return c.json({ ok: true })
})

