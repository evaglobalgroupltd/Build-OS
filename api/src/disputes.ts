/* =============================================================================
 * api/src/disputes.ts
 *
 * Disputes: when the client and the contractor disagree about a milestone, either of them can raise a dispute.
 * The milestone freezes (nobody can approve, reject or pay it), both sides explain themselves in a thread,
 * and an admin decides what happens to the money.
 *
 *   POST /api/milestones/:id/disputes     raise one (the client or the contractor of that project)
 *   GET  /api/disputes                    mine (admins: everyone's). ?status=open|resolved
 *   GET  /api/projects/:id/disputes       the disputes on one project
 *   GET  /api/disputes/:id                one dispute with its whole thread
 *   POST /api/disputes/:id/messages       add to the thread while it is open
 *   POST /api/disputes/:id/resolve        admin only: release, refund, split or dismiss
 *
 * The money itself is moved by settleDispute() in ledger.ts, in one transaction.
 * ========================================================================== */

import { Hono } from 'hono'
import { z } from 'zod'

import { access, has, loadMilestone, need, type MilestoneRow, type ProjectRow } from './access'
import { requireAuth } from './auth'
import { settleDispute } from './ledger'
import { all, auditStmt, badRequest, conflict, first, jsonBody, newId, notFound, now, pageQuery, parse, type AppEnv, type Ctx } from './lib'
import { naira, notify } from './notifications'

export const disputes = new Hono<AppEnv>()
disputes.use('/disputes', requireAuth)
disputes.use('/disputes/*', requireAuth)
disputes.use('/milestones/:id/disputes', requireAuth)
disputes.use('/projects/:id/disputes', requireAuth)

interface DisputeRow {
  id: string
  project_id: string
  milestone_id: string
  raised_by: string
  raised_role: 'owner' | 'contractor'
  reason: string
  status: 'open' | 'resolved'
  milestone_status_before: MilestoneRow['status']
  resolution: 'release' | 'refund' | 'split' | 'dismiss' | null
  resolution_note: string | null
  contractor_bps: number | null
  pay_kobo: number | null
  refund_kobo: number | null
  resolved_by: string | null
  resolved_at: string | null
  created_at: string
  updated_at: string
}

/** A dispute joined with the names the screens need. */
interface DisputeView extends DisputeRow {
  project_name: string
  milestone_title: string
  milestone_amount_kobo: number
  raised_by_name: string
}

const VIEW_SQL = `SELECT d.*, p.name AS project_name, m.title AS milestone_title, m.amount_kobo AS milestone_amount_kobo, u.full_name AS raised_by_name
  FROM disputes d
  JOIN projects p ON p.id = d.project_id
  JOIN milestones m ON m.id = d.milestone_id
  JOIN users u ON u.id = d.raised_by`

const payload = (row: DisputeView) => ({
  id: row.id,
  projectId: row.project_id,
  projectName: row.project_name,
  milestoneId: row.milestone_id,
  milestoneTitle: row.milestone_title,
  amountKobo: row.milestone_amount_kobo,
  raisedBy: { id: row.raised_by, fullName: row.raised_by_name, role: row.raised_role },
  reason: row.reason,
  status: row.status,
  resolution: row.resolution,
  resolutionNote: row.resolution_note,
  contractorBps: row.contractor_bps,
  payKobo: row.pay_kobo,
  refundKobo: row.refund_kobo,
  createdAt: row.created_at,
  resolvedAt: row.resolved_at,
})

const loadView = (c: Ctx, id: string) => first<DisputeView>(c.env.DB.prepare(`${VIEW_SQL} WHERE d.id = ?`).bind(id))

/** Loads a dispute the signed-in person is allowed to see: the client, contractor or project manager, or an admin. */
async function loadDispute(c: Ctx, id: string) {
  const dispute = await loadView(c, id)
  if (!dispute) throw notFound('That dispute')
  const { project, relations } = await access(c, dispute.project_id)
  need(relations, 'owner', 'contractor', 'pm', 'admin')
  return { dispute, project, relations }
}

const activeAdmins = async (c: Ctx) => (await all<{ id: string }>(c.env.DB.prepare("SELECT id FROM users WHERE role = 'admin' AND status = 'active'"))).map((r) => r.id)
const partiesOf = (project: ProjectRow) => [project.owner_id, project.contractor_id, project.pm_id]

/* ----------------------------------------------------------------- raising */

const RAISABLE_FROM: MilestoneRow['status'][] = ['submitted', 'under_review', 'rejected']

disputes.post('/milestones/:id/disputes', async (c) => {
  const user = c.get('user')
  const { milestone, project, relations } = await loadMilestone(c, c.req.param('id'))
  need(relations, 'owner', 'contractor')
  const { reason } = parse(z.object({ reason: z.string().trim().min(10, 'Please explain the problem in a few words.').max(2000) }), await jsonBody(c))
  if (!RAISABLE_FROM.includes(milestone.status)) {
    throw conflict('invalid_state', 'A dispute can be raised once the work has been submitted and before it has been paid.')
  }

  const id = newId()
  const role = has(relations, 'owner') ? 'owner' : 'contractor'
  let results
  try {
    results = await c.env.DB.batch([
      // The milestone freezes first; the dispute is recorded only if that really happened.
      c.env.DB.prepare("UPDATE milestones SET status = 'disputed', updated_at = ? WHERE id = ? AND status IN ('submitted','under_review','rejected')").bind(now(), milestone.id),
      c.env.DB.prepare(
        `INSERT INTO disputes (id, project_id, milestone_id, raised_by, raised_role, reason, milestone_status_before)
         SELECT ?, ?, ?, ?, ?, ?, ? WHERE changes() > 0`,
      ).bind(id, project.id, milestone.id, user.id, role, reason, milestone.status),
      auditStmt(c, user.id, 'dispute.raise', 'dispute', id, { milestoneId: milestone.id, role }, true),
    ])
  } catch (error) {
    if (String(error).includes('UNIQUE')) throw conflict('dispute_open', 'This milestone already has an open dispute.')
    throw error
  }
  if (results[0]!.meta.changes !== 1) throw conflict('invalid_state', 'Someone else just changed this milestone. Reload and try again.')

  const other = role === 'owner' ? project.contractor_id : project.owner_id
  await notify(c, [other, project.pm_id], {
    type: 'dispute',
    title: `Dispute raised: ${milestone.title}`,
    body: `${project.name}. Payment for this milestone is paused until an admin decides.`,
    entityType: 'dispute',
    entityId: id,
  })
  await notify(c, await activeAdmins(c), { type: 'dispute', title: `A dispute needs review: ${milestone.title}`, body: project.name, entityType: 'dispute', entityId: id })
  return c.json({ dispute: payload((await loadView(c, id))!) }, 201)
})

/* ----------------------------------------------------------------- reading */

const listQuery = pageQuery.extend({ status: z.enum(['open', 'resolved']).optional() })

disputes.get('/disputes', async (c) => {
  const user = c.get('user')
  const query = parse(listQuery, c.req.query())
  const where: string[] = []
  const binds: unknown[] = []
  if (user.role !== 'admin') {
    where.push('(p.owner_id = ? OR p.contractor_id = ? OR p.pm_id = ?)')
    binds.push(user.id, user.id, user.id)
  }
  if (query.status) {
    where.push('d.status = ?')
    binds.push(query.status)
  }
  const rows = await all<DisputeView>(
    c.env.DB.prepare(`${VIEW_SQL}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY d.created_at DESC, d.id DESC LIMIT ? OFFSET ?`).bind(...binds, query.limit, query.offset),
  )
  return c.json({ disputes: rows.map(payload), limit: query.limit, offset: query.offset })
})

disputes.get('/projects/:id/disputes', async (c) => {
  const { project, relations } = await access(c, c.req.param('id'))
  need(relations, 'owner', 'contractor', 'pm', 'admin')
  const rows = await all<DisputeView>(c.env.DB.prepare(`${VIEW_SQL} WHERE d.project_id = ? ORDER BY d.created_at DESC`).bind(project.id))
  return c.json({ disputes: rows.map(payload) })
})

interface MessageRow {
  id: string
  author_id: string
  author_name: string
  author_role: string
  body: string
  created_at: string
}

const messagesOf = (c: Ctx, disputeId: string) =>
  all<MessageRow>(
    c.env.DB.prepare(
      `SELECT m.id, m.author_id, u.full_name AS author_name, u.role AS author_role, m.body, m.created_at
         FROM dispute_messages m JOIN users u ON u.id = m.author_id WHERE m.dispute_id = ? ORDER BY m.created_at, m.id`,
    ).bind(disputeId),
  )

const messagePayload = (row: MessageRow) => ({ id: row.id, authorId: row.author_id, authorName: row.author_name, authorRole: row.author_role, body: row.body, createdAt: row.created_at })

disputes.get('/disputes/:id', async (c) => {
  const { dispute } = await loadDispute(c, c.req.param('id'))
  return c.json({ dispute: payload(dispute), messages: (await messagesOf(c, dispute.id)).map(messagePayload) })
})

/* --------------------------------------------------------------- the thread */

disputes.post('/disputes/:id/messages', async (c) => {
  const user = c.get('user')
  const { dispute, project } = await loadDispute(c, c.req.param('id'))
  if (dispute.status !== 'open') throw conflict('dispute_closed', 'This dispute is closed.')
  const { body } = parse(z.object({ body: z.string().trim().min(1, 'Write a message.').max(2000) }), await jsonBody(c))

  const id = newId()
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO dispute_messages (id, dispute_id, author_id, body) VALUES (?, ?, ?, ?)').bind(id, dispute.id, user.id, body),
    auditStmt(c, user.id, 'dispute.message', 'dispute', dispute.id),
  ])
  await notify(c, [...partiesOf(project), ...(user.role === 'admin' ? [] : await activeAdmins(c))], {
    type: 'dispute',
    title: `New message on a dispute: ${dispute.milestone_title}`,
    body: body.slice(0, 140),
    entityType: 'dispute',
    entityId: dispute.id,
  })
  const message = (await messagesOf(c, dispute.id)).find((m) => m.id === id)!
  return c.json({ message: messagePayload(message) }, 201)
})

/* ------------------------------------------------------------- the decision */

const resolveSchema = z
  .object({
    outcome: z.enum(['release', 'refund', 'split', 'dismiss']),
    note: z.string().trim().min(3, 'Explain your decision.').max(2000),
    /** For "split": the contractor's share in basis points (5000 = 50%). */
    contractorBps: z.number().int().min(1).max(9999).optional(),
  })
  .refine((v) => v.outcome !== 'split' || v.contractorBps !== undefined, { message: 'Say how much the contractor receives for a split.' })

disputes.post('/disputes/:id/resolve', async (c) => {
  const { dispute, project, relations } = await loadDispute(c, c.req.param('id'))
  need(relations, 'admin')
  if (dispute.status !== 'open') throw conflict('already_resolved', 'This dispute has already been settled.')
  const body = parse(resolveSchema, await jsonBody(c))
  if (body.contractorBps !== undefined && body.outcome !== 'split') throw badRequest('A share only applies to a split.')

  const milestone = (await first<MilestoneRow>(c.env.DB.prepare('SELECT * FROM milestones WHERE id = ?').bind(dispute.milestone_id)))!
  const money = await settleDispute(c, milestone, project, {
    disputeId: dispute.id,
    outcome: body.outcome,
    note: body.note,
    contractorBps: body.contractorBps ?? null,
    restoreStatus: dispute.milestone_status_before,
  })

  const summary =
    body.outcome === 'release'
      ? `The contractor was paid ${naira(money.paidKobo)}.`
      : body.outcome === 'refund'
        ? `${naira(money.refundKobo)} was returned to the client's wallet.`
        : body.outcome === 'split'
          ? `The contractor was paid ${naira(money.paidKobo)} and ${naira(money.refundKobo)} went back to the client.`
          : 'The dispute was dismissed and the milestone is back where it was.'
  await notify(c, partiesOf(project), {
    type: 'dispute',
    title: `Dispute decided: ${dispute.milestone_title}`,
    body: `${summary} ${body.note}`,
    entityType: 'dispute',
    entityId: dispute.id,
  })
  return c.json({ dispute: payload((await loadView(c, dispute.id))!), money })
})
