/* =============================================================================
 * api/src/projects.ts
 *
 * Projects, milestones and evidence.
 *
 * WHO CAN SEE A PROJECT
 *   owner (the client) · assigned contractor · assigned project manager ·
 *   professionals added as members · admins. Anyone else gets a 404, so the
 *   existence of a project is never revealed.
 *
 * MILESTONE WORKFLOW (enforced here, not in the app)
 *
 *   pending ──start──▶ in_progress ──submit──▶ submitted ──verify──▶ under_review ──approve──▶ approved
 *      (contractor)       (contractor, needs        (project manager,          (client)
 *                          at least one evidence)    needs verified evidence)
 *                              ▲                          │ reject (reason)
 *                              └────────── rejected ◀─────┘  (also: client may reject under_review)
 *
 *   A rejected milestone goes back to the contractor, who adds evidence and submits again.
 *   Approval is the point where escrow will release payment (built in the next slice).
 *
 * ENDPOINTS
 *   GET    /api/directory                        find contractors, professionals and suppliers to work with
 *   POST   /api/projects                         client creates a project
 *   GET    /api/projects                         projects I can see
 *   GET    /api/projects/:id                     one project with its milestones
 *   PATCH  /api/projects/:id                     owner/admin edits
 *   PUT    /api/projects/:id/contractor          owner/admin assigns or clears the contractor
 *   PUT    /api/projects/:id/pm                  admin assigns or clears the project manager
 *   POST   /api/projects/:id/members             owner/admin adds a professional
 *   DELETE /api/projects/:id/members/:userId     owner/admin removes one
 *   POST   /api/projects/:id/milestones          owner/admin adds a milestone
 *   GET    /api/projects/:id/milestones          list
 *   PATCH  /api/milestones/:id                   edit while still pending
 *   POST   /api/milestones/:id/{start,submit,verify,reject,approve}
 *   POST   /api/milestones/:id/evidence          contractor records evidence
 *   GET    /api/milestones/:id/evidence          list evidence
 *   PUT    /api/evidence/:id/file                upload the file (photo, video, pdf)
 *   GET    /api/evidence/:id/file                download it
 *   PATCH  /api/evidence/:id/review              project manager verifies or rejects
 * ========================================================================== */

import { Hono } from 'hono'
import { z } from 'zod'

import { access, has, loadMilestone, need, type MilestoneRow, type MilestoneStatus, type ProjectRow } from './access'
import { requireAuth, requireRole } from './auth'
import { approveAndRelease } from './ledger'
import { naira, notify } from './notifications'
import {
  ApiError,
  CLIENT_ROLES,
  all,
  auditStmt,
  badRequest,
  conflict,
  escapeLike,
  fields,
  first,
  forbidden,
  jsonBody,
  newId,
  notFound,
  now,
  pageQuery,
  parse,
  type AppEnv,
  type Ctx,
  type Role,
} from './lib'

export const projects = new Hono<AppEnv>()
projects.use('/directory', requireAuth)
projects.use('/projects/*', requireAuth)
projects.use('/projects', requireAuth)
projects.use('/milestones/*', requireAuth)
projects.use('/evidence/*', requireAuth)

/* ------------------------------------------------------------------ rows */

interface EvidenceRow {
  id: string
  milestone_id: string
  project_id: string
  submitted_by: string
  kind: string
  title: string
  note: string | null
  file_key: string | null
  file_name: string | null
  file_type: string | null
  file_size: number | null
  status: 'submitted' | 'verified' | 'rejected'
  reviewed_by: string | null
  reviewed_at: string | null
  review_note: string | null
  created_at: string
}

const projectPayload = (row: ProjectRow, extra: Record<string, unknown> = {}) => ({
  id: row.id,
  ownerId: row.owner_id,
  name: row.name,
  description: row.description,
  location: row.location,
  stage: row.stage,
  status: row.status,
  budgetKobo: row.budget_kobo,
  contractorId: row.contractor_id,
  pmId: row.pm_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  ...extra,
})

const milestonePayload = (row: MilestoneRow) => ({
  id: row.id,
  projectId: row.project_id,
  position: row.position,
  title: row.title,
  description: row.description,
  amountKobo: row.amount_kobo,
  dueDate: row.due_date,
  status: row.status,
  submittedAt: row.submitted_at,
  verifiedBy: row.verified_by,
  verifiedAt: row.verified_at,
  approvedAt: row.approved_at,
  rejectedReason: row.rejected_reason,
  createdAt: row.created_at,
})

const evidencePayload = (row: EvidenceRow) => ({
  id: row.id,
  milestoneId: row.milestone_id,
  projectId: row.project_id,
  submittedBy: row.submitted_by,
  kind: row.kind,
  title: row.title,
  note: row.note,
  fileName: row.file_name,
  fileType: row.file_type,
  fileSize: row.file_size,
  fileUrl: row.file_key ? `/api/evidence/${row.id}/file` : null,
  status: row.status,
  reviewedBy: row.reviewed_by,
  reviewedAt: row.reviewed_at,
  reviewNote: row.review_note,
  createdAt: row.created_at,
})

/* ---------------------------------------------------------------- access */

/** Rejects early, with the accurate reason, when a milestone is not in a state that allows the move. */
function assertCanMove(milestone: MilestoneRow, from: MilestoneStatus[], to: MilestoneStatus) {
  if (!from.includes(milestone.status)) {
    throw conflict('invalid_state', `This milestone is "${milestone.status}", so it cannot be moved to "${to}".`)
  }
}

/** Moves a milestone between states. The WHERE clause makes this safe under concurrent requests. */
async function moveMilestone(
  c: Ctx,
  milestone: MilestoneRow,
  from: MilestoneStatus[],
  to: MilestoneStatus,
  action: string,
  extra: { sets?: string[]; binds?: unknown[]; details?: unknown } = {},
) {
  assertCanMove(milestone, from, to)
  const sets = ['status = ?', 'updated_at = ?', ...(extra.sets ?? [])]
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE milestones SET ${sets.join(', ')} WHERE id = ? AND status IN (${from.map(() => '?').join(',')})`).bind(
      to,
      now(),
      ...(extra.binds ?? []),
      milestone.id,
      ...from,
    ),
    auditStmt(c, c.get('user').id, action, 'milestone', milestone.id, { from: milestone.status, to, ...(extra.details as object) }, true),
  ])
  const fresh = await first<MilestoneRow>(c.env.DB.prepare('SELECT * FROM milestones WHERE id = ?').bind(milestone.id))
  if (fresh?.status !== to) throw conflict('invalid_state', 'Someone else just changed this milestone. Reload and try again.')
  return fresh
}

/* -------------------------------------------------------------- directory */

const directoryQuery = pageQuery.extend({
  role: z.enum(['contractor', 'professional', 'market_place']).optional(),
  q: z.string().trim().max(100).optional(),
})

/**
 * People you can work with. Shows only active contractors, professionals and suppliers, and only
 * public details: never an email address, phone number, clients or admins.
 */
projects.get('/directory', async (c) => {
  const query = parse(directoryQuery, c.req.query())
  const where = ["status = 'active'", query.role ? 'role = ?' : "role IN ('contractor','professional','market_place')"]
  const binds: unknown[] = query.role ? [query.role] : []
  if (query.q) {
    where.push("(full_name LIKE ? ESCAPE '!' OR company LIKE ? ESCAPE '!')")
    const like = `%${escapeLike(query.q)}%`
    binds.push(like, like)
  }
  const rows = await all<{
    id: string
    full_name: string
    company: string | null
    role: string
    professional_type: string | null
    verification_status: string
    trust_score: number
    country: string
  }>(
    c.env.DB.prepare(
      `SELECT id, full_name, company, role, professional_type, verification_status, trust_score, country
         FROM users WHERE ${where.join(' AND ')}
        ORDER BY (verification_status = 'verified') DESC, trust_score DESC, full_name LIMIT ? OFFSET ?`,
    ).bind(...binds, query.limit, query.offset),
  )
  return c.json({
    people: rows.map((row) => ({
      id: row.id,
      fullName: row.full_name,
      company: row.company,
      role: row.role,
      professionalType: row.professional_type,
      verificationStatus: row.verification_status,
      trustScore: row.trust_score,
      country: row.country,
    })),
    limit: query.limit,
    offset: query.offset,
  })
})

/* --------------------------------------------------------------- projects */

const createProjectSchema = z.object({
  name: z.string().trim().min(2).max(140),
  description: z.string().trim().max(2000).optional(),
  location: z.string().trim().max(200).optional(),
  stage: z.enum(['idea', 'design', 'construction', 'finishing', 'completed']).optional(),
  budgetKobo: fields.kobo.optional(),
  /** Admins may create a project on behalf of a client. */
  ownerId: fields.id.optional(),
})

projects.post('/projects', requireRole('client', 'diaspora_client', 'admin'), async (c) => {
  const user = c.get('user')
  const body = parse(createProjectSchema, await jsonBody(c))

  let ownerId = user.id
  if (user.role === 'admin') {
    if (!body.ownerId) throw badRequest('Say which client this project is for (ownerId).')
    const owner = await first<{ role: Role }>(c.env.DB.prepare("SELECT role FROM users WHERE id = ? AND status = 'active'").bind(body.ownerId))
    if (!owner || !CLIENT_ROLES.includes(owner.role)) throw badRequest('ownerId must be an active client account.')
    ownerId = body.ownerId
  } else if (body.ownerId && body.ownerId !== user.id) {
    throw forbidden('You can only create projects for yourself.')
  }

  const id = newId()
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO projects (id, owner_id, name, description, location, stage, budget_kobo) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, ownerId, body.name, body.description ?? null, body.location ?? null, body.stage ?? 'idea', body.budgetKobo ?? null),
    auditStmt(c, user.id, 'project.create', 'project', id, { name: body.name, ownerId }),
  ])
  const row = await first<ProjectRow>(c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(id))
  return c.json({ project: projectPayload(row!) }, 201)
})

const listSchema = pageQuery.extend({
  status: z.enum(['draft', 'active', 'on_hold', 'completed', 'cancelled']).optional(),
})

projects.get('/projects', async (c) => {
  const user = c.get('user')
  const query = parse(listSchema, c.req.query())

  // Each role only ever sees its own slice.
  let scope = ''
  const binds: unknown[] = []
  switch (user.role) {
    case 'admin':
      scope = '1 = 1'
      break
    case 'client':
    case 'diaspora_client':
      scope = 'p.owner_id = ?'
      binds.push(user.id)
      break
    case 'contractor':
      scope = 'p.contractor_id = ?'
      binds.push(user.id)
      break
    case 'project_manager':
      scope = 'p.pm_id = ?'
      binds.push(user.id)
      break
    case 'professional':
      scope = 'p.id IN (SELECT project_id FROM project_members WHERE user_id = ?)'
      binds.push(user.id)
      break
    default:
      scope = '0 = 1' // suppliers have no projects of their own
  }
  if (query.status) {
    scope += ' AND p.status = ?'
    binds.push(query.status)
  }

  const rows = await all<ProjectRow & { milestone_count: number; total_kobo: number; approved_kobo: number }>(
    c.env.DB.prepare(
      `SELECT p.*,
              (SELECT COUNT(*) FROM milestones m WHERE m.project_id = p.id) AS milestone_count,
              (SELECT COALESCE(SUM(amount_kobo), 0) FROM milestones m WHERE m.project_id = p.id) AS total_kobo,
              (SELECT COALESCE(SUM(amount_kobo), 0) FROM milestones m WHERE m.project_id = p.id AND m.status = 'approved') AS approved_kobo
         FROM projects p WHERE ${scope} ORDER BY p.created_at DESC LIMIT ? OFFSET ?`,
    ).bind(...binds, query.limit, query.offset),
  )

  return c.json({
    projects: rows.map((row) =>
      projectPayload(row, { milestoneCount: row.milestone_count, totalKobo: row.total_kobo, approvedKobo: row.approved_kobo }),
    ),
    limit: query.limit,
    offset: query.offset,
  })
})

projects.get('/projects/:id', async (c) => {
  const { project, relations } = await access(c, c.req.param('id'))
  const [milestones, named] = await Promise.all([
    all<MilestoneRow>(c.env.DB.prepare('SELECT * FROM milestones WHERE project_id = ? ORDER BY position').bind(project.id)),
    all<{ id: string; full_name: string; company: string | null }>(
      c.env.DB.prepare('SELECT id, full_name, company FROM users WHERE id IN (?, ?, ?)').bind(project.owner_id, project.contractor_id ?? '', project.pm_id ?? ''),
    ),
  ])
  // Names only (never contact details), so screens can say who is on the project.
  const person = (id: string | null) => {
    const row = id ? named.find((p) => p.id === id) : undefined
    return row ? { id: row.id, fullName: row.full_name, company: row.company } : null
  }
  return c.json({
    project: projectPayload(project, { relations: [...relations] }),
    people: { owner: person(project.owner_id), contractor: person(project.contractor_id), pm: person(project.pm_id) },
    milestones: milestones.map(milestonePayload),
  })
})

const updateProjectSchema = z
  .object({
    name: z.string().trim().min(2).max(140),
    description: z.string().trim().max(2000).nullable(),
    location: z.string().trim().max(200).nullable(),
    stage: z.enum(['idea', 'design', 'construction', 'finishing', 'completed']),
    status: z.enum(['draft', 'active', 'on_hold', 'completed', 'cancelled']),
    budgetKobo: fields.kobo.nullable(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Send at least one field to change.')

projects.patch('/projects/:id', async (c) => {
  const { project, relations } = await access(c, c.req.param('id'))
  need(relations, 'owner', 'admin')
  const changes = parse(updateProjectSchema, await jsonBody(c))

  // Cancelling while escrow still holds money would strand it. The money must be refunded first (an admin can do both).
  if (changes.status === 'cancelled' && project.status !== 'cancelled' && !has(relations, 'admin')) {
    const held = await first<{ balance_kobo: number }>(
      c.env.DB.prepare("SELECT balance_kobo FROM ledger_accounts WHERE kind = 'project_escrow' AND project_id = ?").bind(project.id),
    )
    if ((held?.balance_kobo ?? 0) > 0) {
      throw conflict('escrow_not_empty', 'This project still has money in escrow. Ask support to refund it before cancelling.')
    }
  }

  if (changes.budgetKobo !== undefined && changes.budgetKobo !== null) {
    const committed = await first<{ s: number }>(
      c.env.DB.prepare('SELECT COALESCE(SUM(amount_kobo), 0) AS s FROM milestones WHERE project_id = ?').bind(project.id),
    )
    if ((committed?.s ?? 0) > changes.budgetKobo) {
      throw badRequest('The budget cannot be lower than the milestones already planned.')
    }
  }

  const columns: Record<string, string> = {
    name: 'name',
    description: 'description',
    location: 'location',
    stage: 'stage',
    status: 'status',
    budgetKobo: 'budget_kobo',
  }
  const entries = Object.entries(changes)
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE projects SET ${entries.map(([k]) => `${columns[k]} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).bind(
      ...entries.map(([, v]) => v),
      now(),
      project.id,
    ),
    auditStmt(c, c.get('user').id, 'project.update', 'project', project.id, { changes }),
  ])
  const row = await first<ProjectRow>(c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(project.id))
  return c.json({ project: projectPayload(row!) })
})

/** Assign someone to a project role. Checks the person exists, is active, and has the right account type. */
async function assignable(c: Ctx, userId: string, role: Role) {
  const row = await first<{ id: string }>(
    c.env.DB.prepare("SELECT id FROM users WHERE id = ? AND role = ? AND status = 'active'").bind(userId, role),
  )
  if (!row) throw badRequest(`That person is not an active ${role.replace('_', ' ')}.`)
}

projects.put('/projects/:id/contractor', async (c) => {
  const { project, relations } = await access(c, c.req.param('id'))
  need(relations, 'owner', 'admin')
  const { contractorId } = parse(z.object({ contractorId: fields.id.nullable() }), await jsonBody(c))
  if (contractorId) await assignable(c, contractorId, 'contractor')

  // Once work has started, swapping in a different contractor would redirect the payments they earned.
  // First-time assignment and clearing the contractor stay open; an admin can still step in.
  if (contractorId && project.contractor_id && contractorId !== project.contractor_id && !has(relations, 'admin')) {
    const started = await first<{ n: number }>(
      c.env.DB.prepare("SELECT COUNT(*) AS n FROM milestones WHERE project_id = ? AND status != 'pending'").bind(project.id),
    )
    if (started?.n) throw conflict('work_started', 'Work has already started on this project, so the contractor cannot be changed. Contact support if you need to.')
  }

  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE projects SET contractor_id = ?, updated_at = ? WHERE id = ?').bind(contractorId, now(), project.id),
    auditStmt(c, c.get('user').id, 'project.assign_contractor', 'project', project.id, { from: project.contractor_id, to: contractorId }),
  ])
  if (contractorId && contractorId !== project.contractor_id) {
    await notify(c, [contractorId], { type: 'project_update', title: `You were assigned to ${project.name}`, body: 'Open the project to see its milestones.', entityType: 'project', entityId: project.id })
  }
  const row = await first<ProjectRow>(c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(project.id))
  return c.json({ project: projectPayload(row!) })
})

projects.put('/projects/:id/pm', async (c) => {
  const { project, relations } = await access(c, c.req.param('id'))
  need(relations, 'admin')
  const { pmId } = parse(z.object({ pmId: fields.id.nullable() }), await jsonBody(c))
  if (pmId) await assignable(c, pmId, 'project_manager')

  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE projects SET pm_id = ?, updated_at = ? WHERE id = ?').bind(pmId, now(), project.id),
    auditStmt(c, c.get('user').id, 'project.assign_pm', 'project', project.id, { from: project.pm_id, to: pmId }),
  ])
  if (pmId && pmId !== project.pm_id) {
    await notify(c, [pmId], { type: 'project_update', title: `You are the project manager for ${project.name}`, entityType: 'project', entityId: project.id })
  }
  const row = await first<ProjectRow>(c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(project.id))
  return c.json({ project: projectPayload(row!) })
})

projects.post('/projects/:id/members', async (c) => {
  const { project, relations } = await access(c, c.req.param('id'))
  need(relations, 'owner', 'admin')
  const { userId } = parse(z.object({ userId: fields.id }), await jsonBody(c))
  await assignable(c, userId, 'professional')

  await c.env.DB.batch([
    c.env.DB.prepare('INSERT OR IGNORE INTO project_members (project_id, user_id, added_by) VALUES (?, ?, ?)').bind(project.id, userId, c.get('user').id),
    auditStmt(c, c.get('user').id, 'project.add_member', 'project', project.id, { userId }),
  ])
  await notify(c, [userId], { type: 'project_update', title: `You were added to ${project.name}`, entityType: 'project', entityId: project.id })
  return c.json({ ok: true }, 201)
})

projects.delete('/projects/:id/members/:userId', async (c) => {
  const { project, relations } = await access(c, c.req.param('id'))
  need(relations, 'owner', 'admin')
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM project_members WHERE project_id = ? AND user_id = ?').bind(project.id, c.req.param('userId')),
    auditStmt(c, c.get('user').id, 'project.remove_member', 'project', project.id, { userId: c.req.param('userId') }),
  ])
  return c.json({ ok: true })
})

/* ------------------------------------------------------------ milestones */

const milestoneSchema = z.object({
  title: z.string().trim().min(2).max(140),
  description: z.string().trim().max(2000).optional(),
  amountKobo: fields.kobo,
  dueDate: fields.isoDate.optional(),
})

projects.post('/projects/:id/milestones', async (c) => {
  const { project, relations } = await access(c, c.req.param('id'))
  need(relations, 'owner', 'admin')
  const body = parse(milestoneSchema, await jsonBody(c))

  const totals = await first<{ planned: number; next: number }>(
    c.env.DB.prepare(
      'SELECT COALESCE(SUM(amount_kobo), 0) AS planned, COALESCE(MAX(position), 0) + 1 AS next FROM milestones WHERE project_id = ?',
    ).bind(project.id),
  )
  if (project.budget_kobo !== null && (totals?.planned ?? 0) + body.amountKobo > project.budget_kobo) {
    throw new ApiError(400, 'exceeds_budget', 'Planned milestones would go over the project budget.')
  }

  const id = newId()
  try {
    await c.env.DB.batch([
      c.env.DB.prepare(
        'INSERT INTO milestones (id, project_id, position, title, description, amount_kobo, due_date) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).bind(id, project.id, totals?.next ?? 1, body.title, body.description ?? null, body.amountKobo, body.dueDate ?? null),
      auditStmt(c, c.get('user').id, 'milestone.create', 'milestone', id, { projectId: project.id, amountKobo: body.amountKobo }),
    ])
  } catch (error) {
    if (String(error).includes('UNIQUE')) throw conflict('position_taken', 'Another milestone was added at the same time. Try again.')
    throw error
  }
  const row = await first<MilestoneRow>(c.env.DB.prepare('SELECT * FROM milestones WHERE id = ?').bind(id))
  return c.json({ milestone: milestonePayload(row!) }, 201)
})

projects.get('/projects/:id/milestones', async (c) => {
  const { project } = await access(c, c.req.param('id'))
  const rows = await all<MilestoneRow>(c.env.DB.prepare('SELECT * FROM milestones WHERE project_id = ? ORDER BY position').bind(project.id))
  return c.json({ milestones: rows.map(milestonePayload) })
})

projects.patch('/milestones/:id', async (c) => {
  const { milestone, project, relations } = await loadMilestone(c, c.req.param('id'))
  need(relations, 'owner', 'admin')
  if (milestone.status !== 'pending') throw conflict('invalid_state', 'Only a milestone that has not started can be edited.')
  const changes = parse(milestoneSchema.partial().refine((v) => Object.keys(v).length > 0, 'Send at least one field to change.'), await jsonBody(c))

  if (changes.amountKobo !== undefined && project.budget_kobo !== null) {
    const others = await first<{ s: number }>(
      c.env.DB.prepare('SELECT COALESCE(SUM(amount_kobo), 0) AS s FROM milestones WHERE project_id = ? AND id != ?').bind(project.id, milestone.id),
    )
    if ((others?.s ?? 0) + changes.amountKobo > project.budget_kobo) {
      throw new ApiError(400, 'exceeds_budget', 'Planned milestones would go over the project budget.')
    }
  }

  const columns: Record<string, string> = { title: 'title', description: 'description', amountKobo: 'amount_kobo', dueDate: 'due_date' }
  const entries = Object.entries(changes)
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE milestones SET ${entries.map(([k]) => `${columns[k]} = ?`).join(', ')}, updated_at = ? WHERE id = ? AND status = 'pending'`).bind(
      ...entries.map(([, v]) => v),
      now(),
      milestone.id,
    ),
    auditStmt(c, c.get('user').id, 'milestone.update', 'milestone', milestone.id, { changes }, true),
  ])
  const row = await first<MilestoneRow>(c.env.DB.prepare('SELECT * FROM milestones WHERE id = ?').bind(milestone.id))
  return c.json({ milestone: milestonePayload(row!) })
})

projects.post('/milestones/:id/start', async (c) => {
  const { milestone, project, relations } = await loadMilestone(c, c.req.param('id'))
  need(relations, 'contractor', 'admin')
  const updated = await moveMilestone(c, milestone, ['pending'], 'in_progress', 'milestone.start')
  await notify(c, [project.pm_id, project.owner_id], { type: 'milestone', title: `Work started: ${milestone.title}`, body: project.name, entityType: 'project', entityId: project.id })
  return c.json({ milestone: milestonePayload(updated) })
})

projects.post('/milestones/:id/submit', async (c) => {
  const { milestone, project, relations } = await loadMilestone(c, c.req.param('id'))
  need(relations, 'contractor', 'admin')
  assertCanMove(milestone, ['in_progress', 'rejected'], 'submitted')

  const evidence = await first<{ n: number }>(
    // Photos, videos and documents only count once their file is uploaded; a title alone is not evidence.
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM evidence WHERE milestone_id = ? AND status != 'rejected' AND (kind = 'note' OR file_key IS NOT NULL)").bind(milestone.id),
  )
  if (!evidence?.n) throw badRequest('Add at least one piece of evidence (with its file uploaded) before submitting.')

  const updated = await moveMilestone(c, milestone, ['in_progress', 'rejected'], 'submitted', 'milestone.submit', {
    sets: ['submitted_at = ?', 'rejected_reason = NULL'],
    binds: [now()],
  })
  await notify(c, [project.pm_id ?? project.owner_id], { type: 'milestone', title: `Ready to verify: ${milestone.title}`, body: `${project.name}. The contractor has submitted evidence.`, entityType: 'project', entityId: project.id })
  return c.json({ milestone: milestonePayload(updated) })
})

projects.post('/milestones/:id/verify', async (c) => {
  const { milestone, project, relations } = await loadMilestone(c, c.req.param('id'))
  need(relations, 'pm', 'admin')
  assertCanMove(milestone, ['submitted'], 'under_review')

  const verified = await first<{ n: number }>(
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM evidence WHERE milestone_id = ? AND status = 'verified'").bind(milestone.id),
  )
  if (!verified?.n) throw badRequest('Verify at least one piece of evidence first.')

  const updated = await moveMilestone(c, milestone, ['submitted'], 'under_review', 'milestone.verify', {
    sets: ['verified_by = ?', 'verified_at = ?'],
    binds: [c.get('user').id, now()],
  })
  await notify(c, [project.owner_id], { type: 'approval', title: `Ready for your approval: ${milestone.title}`, body: `${project.name}. The project manager has checked the evidence. Approving pays ${naira(milestone.amount_kobo)} from escrow.`, entityType: 'project', entityId: project.id })
  return c.json({ milestone: milestonePayload(updated) })
})

projects.post('/milestones/:id/reject', async (c) => {
  const { milestone, project, relations } = await loadMilestone(c, c.req.param('id'))
  const { reason } = parse(z.object({ reason: z.string().trim().min(3, 'Say why.').max(1000) }), await jsonBody(c))

  // The project manager can reject at either review step; the client only once the PM has verified.
  const isReviewer = has(relations, 'pm', 'admin')
  const isOwner = has(relations, 'owner')
  if (!isReviewer && !(isOwner && milestone.status === 'under_review')) throw forbidden()

  const updated = await moveMilestone(c, milestone, ['submitted', 'under_review'], 'rejected', 'milestone.reject', {
    sets: ['rejected_reason = ?'],
    binds: [reason],
    details: { reason },
  })
  await notify(c, [project.contractor_id, ...(isOwner ? [project.pm_id] : [])], { type: 'milestone', title: `Sent back: ${milestone.title}`, body: reason, entityType: 'project', entityId: project.id })
  return c.json({ milestone: milestonePayload(updated) })
})

projects.post('/milestones/:id/approve', async (c) => {
  const { milestone, project, relations } = await loadMilestone(c, c.req.param('id'))
  need(relations, 'owner', 'admin')
  assertCanMove(milestone, ['under_review'], 'approved')

  // A free milestone has nothing to pay. Everything else is approved AND paid from escrow in one transaction.
  if (milestone.amount_kobo === 0) {
    const updated = await moveMilestone(c, milestone, ['under_review'], 'approved', 'milestone.approve', { sets: ['approved_at = ?'], binds: [now()] })
    await notify(c, [project.contractor_id, project.pm_id], { type: 'milestone', title: `Approved: ${milestone.title}`, body: project.name, entityType: 'project', entityId: project.id })
    return c.json({ milestone: milestonePayload(updated), release: { amountKobo: 0, feeKobo: 0, paidKobo: 0 } })
  }

  const release = await approveAndRelease(c, milestone, project)
  await notify(c, [project.contractor_id], { type: 'payment', title: `Payment received: ${naira(release.paidKobo)}`, body: `${milestone.title} on ${project.name} was approved. The money is in your wallet.`, entityType: 'wallet' })
  await notify(c, [project.pm_id], { type: 'milestone', title: `Approved and paid: ${milestone.title}`, body: project.name, entityType: 'project', entityId: project.id })
  const fresh = await first<MilestoneRow>(c.env.DB.prepare('SELECT * FROM milestones WHERE id = ?').bind(milestone.id))
  return c.json({ milestone: milestonePayload(fresh!), release })
})

/* -------------------------------------------------------------- evidence */

const evidenceSchema = z.object({
  kind: z.enum(['photo', 'video', 'document', 'note']),
  title: z.string().trim().min(2).max(140),
  note: z.string().trim().max(2000).optional(),
  fileName: z.string().trim().max(200).optional(),
})

projects.post('/milestones/:id/evidence', async (c) => {
  const { milestone, relations } = await loadMilestone(c, c.req.param('id'))
  need(relations, 'contractor', 'admin')
  if (!['in_progress', 'rejected'].includes(milestone.status)) {
    throw conflict('invalid_state', 'Evidence can only be added while the milestone is in progress or has been sent back.')
  }
  const body = parse(evidenceSchema, await jsonBody(c))

  const id = newId()
  await c.env.DB.batch([
    c.env.DB.prepare(
      'INSERT INTO evidence (id, milestone_id, project_id, submitted_by, kind, title, note, file_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(id, milestone.id, milestone.project_id, c.get('user').id, body.kind, body.title, body.note ?? null, body.fileName ?? null),
    auditStmt(c, c.get('user').id, 'evidence.create', 'evidence', id, { milestoneId: milestone.id, kind: body.kind }),
  ])
  const row = await first<EvidenceRow>(c.env.DB.prepare('SELECT * FROM evidence WHERE id = ?').bind(id))
  return c.json({ evidence: evidencePayload(row!), uploadUrl: body.kind === 'note' ? null : `/api/evidence/${id}/file` }, 201)
})

projects.get('/milestones/:id/evidence', async (c) => {
  const { milestone } = await loadMilestone(c, c.req.param('id'))
  const rows = await all<EvidenceRow>(c.env.DB.prepare('SELECT * FROM evidence WHERE milestone_id = ? ORDER BY created_at').bind(milestone.id))
  return c.json({ evidence: rows.map(evidencePayload) })
})

const FILE_TYPES: Record<string, string[]> = {
  photo: ['image/jpeg', 'image/png', 'image/webp'],
  video: ['video/mp4', 'video/quicktime'],
  document: ['application/pdf'],
}
export const MAX_FILE_BYTES = 15 * 1024 * 1024

/** True when the first bytes match what the declared file type should start with, so a renamed .exe or .html is refused. */
export function looksLike(contentType: string, buffer: ArrayBuffer): boolean {
  const head = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 16))
  const bytesAt = (at: number, sig: number[]) => sig.every((value, i) => head[at + i] === value)
  const textAt = (at: number, text: string) => bytesAt(at, [...text].map((ch) => ch.charCodeAt(0)))
  switch (contentType) {
    case 'image/jpeg':
      return bytesAt(0, [0xff, 0xd8, 0xff])
    case 'image/png':
      return bytesAt(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    case 'image/webp':
      return textAt(0, 'RIFF') && textAt(8, 'WEBP')
    case 'application/pdf':
      return textAt(0, '%PDF-')
    case 'video/mp4':
      return textAt(4, 'ftyp')
    case 'video/quicktime':
      return ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].some((atom) => textAt(4, atom))
    default:
      return false
  }
}

async function loadEvidence(c: Ctx, id: string) {
  const evidence = await first<EvidenceRow>(c.env.DB.prepare('SELECT * FROM evidence WHERE id = ?').bind(id))
  if (!evidence) throw notFound('That evidence')
  const { milestone, project, relations } = await loadMilestone(c, evidence.milestone_id)
  return { evidence, milestone, project, relations }
}

projects.put('/evidence/:id/file', async (c) => {
  const { evidence, milestone, relations } = await loadEvidence(c, c.req.param('id'))
  const user = c.get('user')
  if (!(evidence.submitted_by === user.id || has(relations, 'admin'))) throw forbidden()
  if (evidence.file_key) throw conflict('file_exists', 'A file was already uploaded for this evidence.')
  if (!['in_progress', 'rejected'].includes(milestone.status)) throw conflict('invalid_state', 'This milestone is not accepting evidence.')

  const allowed = FILE_TYPES[evidence.kind]
  const contentType = (c.req.header('Content-Type') ?? '').split(';')[0]!.trim().toLowerCase()
  if (!allowed) throw badRequest('Notes do not have a file.')
  if (!allowed.includes(contentType)) throw badRequest(`A ${evidence.kind} must be one of: ${allowed.join(', ')}.`)

  const bytes = await c.req.arrayBuffer()
  if (bytes.byteLength === 0) throw badRequest('The file is empty.')
  if (bytes.byteLength > MAX_FILE_BYTES) throw new ApiError(413, 'payload_too_large', 'That file is larger than 15 MB.')

  if (!looksLike(contentType, bytes)) throw badRequest(`That file does not look like a real ${contentType}. Please upload the original file.`)

  const key = `evidence/${evidence.project_id}/${evidence.id}`
  await c.env.FILES.put(key, bytes, { httpMetadata: { contentType } })
  const saved = await c.env.DB.batch([
    c.env.DB.prepare('UPDATE evidence SET file_key = ?, file_type = ?, file_size = ? WHERE id = ? AND file_key IS NULL').bind(key, contentType, bytes.byteLength, evidence.id),
    auditStmt(c, user.id, 'evidence.upload_file', 'evidence', evidence.id, { size: bytes.byteLength, contentType }, true),
  ])
  if (saved[0]!.meta.changes !== 1) throw conflict('file_exists', 'A file was already uploaded for this evidence.')
  const row = await first<EvidenceRow>(c.env.DB.prepare('SELECT * FROM evidence WHERE id = ?').bind(evidence.id))
  return c.json({ evidence: evidencePayload(row!) })
})

projects.get('/evidence/:id/file', async (c) => {
  const { evidence } = await loadEvidence(c, c.req.param('id'))
  if (!evidence.file_key) throw notFound('That file')
  const object = await c.env.FILES.get(evidence.file_key)
  if (!object) throw notFound('That file')
  return new Response(object.body, {
    headers: {
      'Content-Type': evidence.file_type ?? 'application/octet-stream',
      'Content-Length': String(object.size),
      'Content-Disposition': `inline; filename="${(evidence.file_name ?? 'evidence').replace(/[^\w.\- ]/g, '_')}"`,
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    },
  })
})

projects.patch('/evidence/:id/review', async (c) => {
  const { evidence, milestone, project, relations } = await loadEvidence(c, c.req.param('id'))
  need(relations, 'pm', 'admin')
  if (milestone.status !== 'submitted') throw conflict('invalid_state', 'Evidence can be reviewed once the milestone has been submitted.')
  const body = parse(
    z.object({ status: z.enum(['verified', 'rejected']), note: z.string().trim().max(1000).optional() }).refine(
      (v) => v.status === 'verified' || (v.note && v.note.length >= 3),
      'Say why you are rejecting it.',
    ),
    await jsonBody(c),
  )

  if (body.status === 'verified' && evidence.kind !== 'note' && !evidence.file_key) {
    throw conflict('file_missing', 'This evidence has no file yet, so it cannot be verified.')
  }

  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE evidence SET status = ?, reviewed_by = ?, reviewed_at = ?, review_note = ? WHERE id = ?').bind(
      body.status,
      c.get('user').id,
      now(),
      body.note ?? null,
      evidence.id,
    ),
    auditStmt(c, c.get('user').id, `evidence.${body.status}`, 'evidence', evidence.id, { note: body.note }),
  ])
  if (body.status === 'rejected') {
    await notify(c, [project.contractor_id], { type: 'milestone', title: `Evidence rejected: ${evidence.title}`, body: body.note, entityType: 'project', entityId: project.id })
  }
  const row = await first<EvidenceRow>(c.env.DB.prepare('SELECT * FROM evidence WHERE id = ?').bind(evidence.id))
  return c.json({ evidence: evidencePayload(row!) })
})
