/* =============================================================================
 * api/src/bidding.ts
 *
 * Bidding. A client opens a project for bids (a "tender"). Contractors read it and bid once each, the client
 * compares the bids, shortlists, and awards one. The winner becomes the project's contractor in the same step.
 *
 *   Client (project owner)
 *     POST /api/projects/:id/tender      open a project for bids
 *     GET  /api/tenders/mine             my tenders, with how many bids each has
 *     GET  /api/tenders/:id              one tender with every bid on it
 *     POST /api/bids/:id/shortlist       shortlist (or un-shortlist) a bid
 *     POST /api/tenders/:id/award        choose the winner
 *     POST /api/tenders/:id/close        close without choosing anyone
 *
 *   Contractor
 *     GET    /api/tenders                open tenders I can bid on
 *     GET    /api/tenders/:id            one tender (and my own bid on it)
 *     PUT    /api/tenders/:id/bid        place or change my bid
 *     DELETE /api/tenders/:id/bid        withdraw my bid
 *     GET    /api/bids/mine              my bids
 * ========================================================================== */

import { Hono } from 'hono'
import { z } from 'zod'

import type { ProjectRow } from './access'
import { requireAuth, requireRole } from './auth'
import { all, ApiError, auditStmt, conflict, escapeLike, fields, first, jsonBody, newId, notFound, now, pageQuery, parse, type AppEnv, type Ctx } from './lib'
import { naira, notify } from './notifications'

export const bidding = new Hono<AppEnv>()
bidding.use('/tenders', requireAuth)
bidding.use('/tenders/*', requireAuth)
bidding.use('/bids/*', requireAuth)
bidding.use('/projects/:id/tender', requireAuth)

interface TenderRow {
  id: string
  project_id: string
  status: 'open' | 'awarded' | 'closed'
  brief: string | null
  budget_kobo: number | null
  deadline: string | null
  awarded_bid_id: string | null
  opened_by: string
  created_at: string
  closed_at: string | null
}
interface TenderView extends TenderRow {
  project_name: string
  project_description: string | null
  project_location: string | null
  project_stage: string
  project_budget_kobo: number | null
  owner_id: string
  owner_name: string
  project_contractor_id: string | null
  bid_count: number
  my_bid_id?: string | null
  my_bid_status?: string | null
  my_bid_amount?: number | null
}
interface BidRow {
  id: string
  tender_id: string
  contractor_id: string
  amount_kobo: number
  duration_days: number
  proposal: string
  status: 'submitted' | 'shortlisted' | 'withdrawn' | 'awarded' | 'rejected'
  created_at: string
  updated_at: string
}
interface BidView extends BidRow {
  contractor_name: string
  contractor_company: string | null
  contractor_trust: number
  contractor_verification: string
}

const todayUtc = () => new Date().toISOString().slice(0, 10)

const TENDER_SQL = `SELECT t.*, p.name AS project_name, p.description AS project_description, p.location AS project_location, p.stage AS project_stage,
    p.budget_kobo AS project_budget_kobo, p.owner_id, p.contractor_id AS project_contractor_id, o.full_name AS owner_name,
    (SELECT COUNT(*) FROM bids b WHERE b.tender_id = t.id AND b.status != 'withdrawn') AS bid_count
  FROM tenders t JOIN projects p ON p.id = t.project_id JOIN users o ON o.id = p.owner_id`

const BID_SQL = `SELECT b.*, u.full_name AS contractor_name, u.company AS contractor_company, u.trust_score AS contractor_trust, u.verification_status AS contractor_verification
  FROM bids b JOIN users u ON u.id = b.contractor_id`

const tenderPayload = (row: TenderView) => ({
  id: row.id,
  projectId: row.project_id,
  projectName: row.project_name,
  description: row.project_description,
  location: row.project_location,
  stage: row.project_stage,
  brief: row.brief,
  budgetKobo: row.budget_kobo ?? row.project_budget_kobo,
  deadline: row.deadline,
  status: row.status,
  bidCount: row.bid_count,
  awardedBidId: row.awarded_bid_id,
  owner: { id: row.owner_id, fullName: row.owner_name },
  openedAt: row.created_at,
  closedAt: row.closed_at,
  myBid: row.my_bid_id ? { id: row.my_bid_id, status: row.my_bid_status, amountKobo: row.my_bid_amount } : null,
})

const bidPayload = (row: BidView) => ({
  id: row.id,
  tenderId: row.tender_id,
  contractor: { id: row.contractor_id, fullName: row.contractor_name, company: row.contractor_company, trustScore: row.contractor_trust, verificationStatus: row.contractor_verification },
  amountKobo: row.amount_kobo,
  durationDays: row.duration_days,
  proposal: row.proposal,
  status: row.status,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

const loadTender = (c: Ctx, id: string) => first<TenderView>(c.env.DB.prepare(`${TENDER_SQL} WHERE t.id = ?`).bind(id))
const loadBid = (c: Ctx, id: string) => first<BidView>(c.env.DB.prepare(`${BID_SQL} WHERE b.id = ?`).bind(id))
const bidsOf = (c: Ctx, tenderId: string) =>
  all<BidView>(c.env.DB.prepare(`${BID_SQL} WHERE b.tender_id = ? AND b.status != 'withdrawn' ORDER BY b.amount_kobo ASC, b.created_at ASC`).bind(tenderId))

/** A tender the signed-in person runs (their own project) or, for admins, any tender. */
async function ownedTender(c: Ctx, id: string) {
  const user = c.get('user')
  const tender = await loadTender(c, id)
  if (!tender || (tender.owner_id !== user.id && user.role !== 'admin')) throw notFound('That tender')
  return tender
}

/* ------------------------------------------------------------- the client */

const openSchema = z.object({
  brief: z.string().trim().max(3000).optional(),
  budgetKobo: fields.kobo.optional(),
  deadline: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-31.')
    .refine((d) => d >= todayUtc(), 'The deadline cannot be in the past.')
    .optional(),
})

bidding.post('/projects/:id/tender', async (c) => {
  const user = c.get('user')
  const project = await first<ProjectRow>(c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(c.req.param('id')))
  if (!project || (project.owner_id !== user.id && user.role !== 'admin')) throw notFound('That project')
  const body = parse(openSchema, await jsonBody(c))
  if (project.contractor_id) throw conflict('has_contractor', 'This project already has a contractor.')
  if (['completed', 'cancelled'].includes(project.status)) throw conflict('project_closed', 'This project is closed.')

  const id = newId()
  try {
    await c.env.DB.batch([
      c.env.DB.prepare('INSERT INTO tenders (id, project_id, brief, budget_kobo, deadline, opened_by) VALUES (?, ?, ?, ?, ?, ?)').bind(id, project.id, body.brief ?? null, body.budgetKobo ?? null, body.deadline ?? null, user.id),
      auditStmt(c, user.id, 'tender.open', 'project', project.id, { tenderId: id }),
    ])
  } catch (error) {
    if (String(error).includes('UNIQUE')) throw conflict('tender_open', 'This project is already open for bids.')
    throw error
  }
  return c.json({ tender: tenderPayload((await loadTender(c, id))!) }, 201)
})

bidding.get('/tenders/mine', async (c) => {
  const user = c.get('user')
  const query = parse(pageQuery, c.req.query())
  const rows = await all<TenderView>(
    c.env.DB.prepare(`${TENDER_SQL} WHERE p.owner_id = ? ORDER BY CASE t.status WHEN 'open' THEN 0 ELSE 1 END, t.created_at DESC LIMIT ? OFFSET ?`).bind(user.id, query.limit, query.offset),
  )
  return c.json({ tenders: rows.map(tenderPayload), limit: query.limit, offset: query.offset })
})

bidding.post('/bids/:id/shortlist', async (c) => {
  const user = c.get('user')
  const bid = await loadBid(c, c.req.param('id'))
  const tender = bid ? await loadTender(c, bid.tender_id) : null
  if (!bid || !tender || (tender.owner_id !== user.id && user.role !== 'admin')) throw notFound('That bid')
  const { shortlisted } = parse(z.object({ shortlisted: z.boolean() }), await jsonBody(c))
  if (tender.status !== 'open') throw conflict('tender_closed', 'This tender is closed.')

  const from = shortlisted ? 'submitted' : 'shortlisted'
  const to = shortlisted ? 'shortlisted' : 'submitted'
  const result = await c.env.DB.prepare('UPDATE bids SET status = ?, updated_at = ? WHERE id = ? AND status = ?').bind(to, now(), bid.id, from).run()
  if (result.meta.changes !== 1) throw conflict('invalid_state', 'That bid cannot be changed right now.')
  if (shortlisted) {
    await notify(c, [bid.contractor_id], { type: 'project_update', title: `You were shortlisted: ${tender.project_name}`, body: 'The client is considering your bid.', entityType: 'tender', entityId: tender.id })
  }
  return c.json({ bid: bidPayload((await loadBid(c, bid.id))!) })
})

const awardSchema = z.object({ bidId: fields.id })

bidding.post('/tenders/:id/award', async (c) => {
  const actor = c.get('user')
  const tender = await ownedTender(c, c.req.param('id'))
  const { bidId } = parse(awardSchema, await jsonBody(c))
  if (tender.status !== 'open') throw conflict('tender_closed', 'This tender is already closed.')
  if (tender.project_contractor_id) throw conflict('has_contractor', 'This project already has a contractor.')

  const bid = await first<BidView>(c.env.DB.prepare(`${BID_SQL} WHERE b.id = ? AND b.tender_id = ?`).bind(bidId, tender.id))
  if (!bid || !['submitted', 'shortlisted'].includes(bid.status)) throw conflict('invalid_bid', 'Choose one of the active bids on this tender.')
  const winner = await first<{ status: string; role: string }>(c.env.DB.prepare('SELECT status, role FROM users WHERE id = ?').bind(bid.contractor_id))
  if (!winner || winner.status !== 'active' || winner.role !== 'contractor') throw conflict('contractor_unavailable', 'That contractor is no longer available.')

  const stamp = now()
  const results = await c.env.DB.batch([
    // The tender closes only if it is still open and the project still has no contractor.
    c.env.DB.prepare(
      "UPDATE tenders SET status = 'awarded', awarded_bid_id = ?, closed_at = ?, updated_at = ? WHERE id = ? AND status = 'open' AND (SELECT contractor_id FROM projects WHERE id = ?) IS NULL",
    ).bind(bid.id, stamp, stamp, tender.id, tender.project_id),
    c.env.DB.prepare("UPDATE bids SET status = 'awarded', updated_at = ? WHERE id = ? AND tender_id = ? AND status IN ('submitted','shortlisted') AND changes() > 0").bind(stamp, bid.id, tender.id),
    c.env.DB.prepare("UPDATE bids SET status = 'rejected', updated_at = ? WHERE tender_id = ? AND id != ? AND status IN ('submitted','shortlisted') AND (SELECT status FROM bids WHERE id = ?) = 'awarded'").bind(stamp, tender.id, bid.id, bid.id),
    c.env.DB.prepare("UPDATE projects SET contractor_id = ?, updated_at = ? WHERE id = ? AND contractor_id IS NULL AND (SELECT status FROM bids WHERE id = ?) = 'awarded'").bind(bid.contractor_id, stamp, tender.project_id, bid.id),
    auditStmt(c, actor.id, 'tender.award', 'project', tender.project_id, { tenderId: tender.id, bidId: bid.id, contractorId: bid.contractor_id, amountKobo: bid.amount_kobo }),
  ])
  if (results[0]!.meta.changes !== 1 || results[1]!.meta.changes !== 1) throw conflict('tender_closed', 'This tender was just closed or awarded. Reload to see the result.')

  const losers = (await bidsOf(c, tender.id)).filter((b) => b.status === 'rejected').map((b) => b.contractor_id)
  await notify(c, [bid.contractor_id], { type: 'project_update', title: `You won the bid: ${tender.project_name}`, body: `Your bid of ${naira(bid.amount_kobo)} was accepted. You are now the contractor on this project.`, entityType: 'project', entityId: tender.project_id })
  await notify(c, losers, { type: 'project_update', title: `Bid not selected: ${tender.project_name}`, body: 'The client chose another contractor. Thank you for bidding.', entityType: 'tender', entityId: tender.id })
  return c.json({ tender: tenderPayload((await loadTender(c, tender.id))!) })
})

bidding.post('/tenders/:id/close', async (c) => {
  const actor = c.get('user')
  const tender = await ownedTender(c, c.req.param('id'))
  const stamp = now()
  const results = await c.env.DB.batch([
    c.env.DB.prepare("UPDATE tenders SET status = 'closed', closed_at = ?, updated_at = ? WHERE id = ? AND status = 'open'").bind(stamp, stamp, tender.id),
    c.env.DB.prepare("UPDATE bids SET status = 'rejected', updated_at = ? WHERE tender_id = ? AND status IN ('submitted','shortlisted') AND changes() > 0").bind(stamp, tender.id),
    auditStmt(c, actor.id, 'tender.close', 'project', tender.project_id, { tenderId: tender.id }, false),
  ])
  if (results[0]!.meta.changes !== 1) throw conflict('tender_closed', 'This tender is already closed.')
  const rejected = (await all<{ contractor_id: string }>(c.env.DB.prepare("SELECT contractor_id FROM bids WHERE tender_id = ? AND status = 'rejected'").bind(tender.id))).map((b) => b.contractor_id)
  await notify(c, rejected, { type: 'project_update', title: `Tender closed: ${tender.project_name}`, body: 'The client closed this tender without choosing a contractor.', entityType: 'tender', entityId: tender.id })
  return c.json({ tender: tenderPayload((await loadTender(c, tender.id))!) })
})

/* ---------------------------------------------------------- the contractor */

/** Open tenders other people have posted, newest first. */
const listQuery = pageQuery.extend({ q: z.string().trim().max(100).optional() })

bidding.get('/tenders', requireRole('contractor', 'admin'), async (c) => {
  const user = c.get('user')
  const query = parse(listQuery, c.req.query())
  const where = ["t.status = 'open'", '(t.deadline IS NULL OR t.deadline >= ?)', 'p.owner_id != ?']
  const binds: unknown[] = [todayUtc(), user.id]
  if (query.q) {
    where.push("(p.name LIKE ? ESCAPE '!' OR p.location LIKE ? ESCAPE '!')")
    const like = `%${escapeLike(query.q)}%`
    binds.push(like, like)
  }
  const rows = await all<TenderView>(
    c.env.DB.prepare(
      `SELECT x.*, mb.id AS my_bid_id, mb.status AS my_bid_status, mb.amount_kobo AS my_bid_amount FROM (${TENDER_SQL} WHERE ${where.join(' AND ')}) x
         LEFT JOIN bids mb ON mb.tender_id = x.id AND mb.contractor_id = ? AND mb.status != 'withdrawn'
        ORDER BY x.created_at DESC LIMIT ? OFFSET ?`,
    ).bind(...binds, user.id, query.limit, query.offset),
  )
  return c.json({ tenders: rows.map(tenderPayload), limit: query.limit, offset: query.offset })
})

bidding.get('/bids/mine', requireRole('contractor'), async (c) => {
  const user = c.get('user')
  const query = parse(pageQuery, c.req.query())
  const rows = await all<BidView & { project_name: string; tender_status: string; deadline: string | null; project_id: string }>(
    c.env.DB.prepare(
      `SELECT b.*, u.full_name AS contractor_name, u.company AS contractor_company, u.trust_score AS contractor_trust, u.verification_status AS contractor_verification,
              p.name AS project_name, p.id AS project_id, t.status AS tender_status, t.deadline
         FROM bids b JOIN users u ON u.id = b.contractor_id JOIN tenders t ON t.id = b.tender_id JOIN projects p ON p.id = t.project_id
        WHERE b.contractor_id = ? ORDER BY b.updated_at DESC LIMIT ? OFFSET ?`,
    ).bind(user.id, query.limit, query.offset),
  )
  return c.json({
    bids: rows.map((r) => ({ ...bidPayload(r), projectId: r.project_id, projectName: r.project_name, tenderStatus: r.tender_status, deadline: r.deadline })),
    limit: query.limit,
    offset: query.offset,
  })
})

bidding.get('/tenders/:id', async (c) => {
  const user = c.get('user')
  const tender = await loadTender(c, c.req.param('id'))
  if (!tender) throw notFound('That tender')

  if (tender.owner_id === user.id || user.role === 'admin') {
    return c.json({ tender: tenderPayload(tender), bids: (await bidsOf(c, tender.id)).map(bidPayload), canManage: true })
  }
  const mine = await first<BidView>(c.env.DB.prepare(`${BID_SQL} WHERE b.tender_id = ? AND b.contractor_id = ?`).bind(tender.id, user.id))
  const stillOpen = tender.status === 'open' && (!tender.deadline || tender.deadline >= todayUtc())
  if (user.role !== 'contractor' || (!stillOpen && !mine)) throw notFound('That tender')
  return c.json({ tender: { ...tenderPayload(tender), myBid: mine ? { id: mine.id, status: mine.status, amountKobo: mine.amount_kobo } : null }, myBid: mine ? bidPayload(mine) : null, canManage: false, canBid: stillOpen })
})

const bidSchema = z.object({
  amountKobo: fields.kobo.refine((v) => v > 0, 'Enter an amount above zero.'),
  durationDays: z.number().int().min(1, 'Enter how many days the work will take.').max(3650),
  proposal: z.string().trim().min(20, 'Please explain your approach in a few sentences.').max(3000),
})

bidding.put('/tenders/:id/bid', requireRole('contractor'), async (c) => {
  const user = c.get('user')
  const tender = await loadTender(c, c.req.param('id'))
  if (!tender || tender.owner_id === user.id) throw notFound('That tender')
  const body = parse(bidSchema, await jsonBody(c))
  if (tender.status !== 'open' || (tender.deadline && tender.deadline < todayUtc())) throw conflict('tender_closed', 'This tender is no longer taking bids.')

  if (c.env.REQUIRE_VERIFIED_TO_BID === 'true') {
    const me = await first<{ verification_status: string }>(c.env.DB.prepare('SELECT verification_status FROM users WHERE id = ?').bind(user.id))
    if (me?.verification_status !== 'verified') throw new ApiError(403, 'verification_required', 'Verify your account before bidding on projects.')
  }

  const existing = await first<BidRow>(c.env.DB.prepare('SELECT * FROM bids WHERE tender_id = ? AND contractor_id = ?').bind(tender.id, user.id))
  if (existing && !['submitted', 'withdrawn'].includes(existing.status)) {
    throw conflict('bid_locked', existing.status === 'shortlisted' ? 'Your bid is shortlisted, so it can no longer be changed.' : 'Your bid on this tender is closed.')
  }

  const id = existing?.id ?? newId()
  const stamp = now()
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO bids (id, tender_id, contractor_id, amount_kobo, duration_days, proposal, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (tender_id, contractor_id) DO UPDATE SET amount_kobo = excluded.amount_kobo, duration_days = excluded.duration_days,
                                                            proposal = excluded.proposal, status = 'submitted', updated_at = excluded.updated_at
       WHERE bids.status IN ('submitted','withdrawn')`,
    ).bind(id, tender.id, user.id, body.amountKobo, body.durationDays, body.proposal, stamp, stamp),
    auditStmt(c, user.id, existing ? 'bid.update' : 'bid.place', 'project', tender.project_id, { tenderId: tender.id, amountKobo: body.amountKobo }),
  ])
  if (!existing || existing.status === 'withdrawn') {
    await notify(c, [tender.owner_id], { type: 'project_update', title: `New bid on ${tender.project_name}`, body: `${user.fullName} bid ${naira(body.amountKobo)} for ${body.durationDays} days.`, entityType: 'tender', entityId: tender.id })
  }
  return c.json({ bid: bidPayload((await loadBid(c, id))!) }, existing ? 200 : 201)
})

bidding.delete('/tenders/:id/bid', requireRole('contractor'), async (c) => {
  const user = c.get('user')
  const result = await c.env.DB.prepare("UPDATE bids SET status = 'withdrawn', updated_at = ? WHERE tender_id = ? AND contractor_id = ? AND status IN ('submitted','shortlisted')")
    .bind(now(), c.req.param('id'), user.id)
    .run()
  if (result.meta.changes !== 1) throw notFound('An active bid on that tender')
  return c.json({ ok: true })
})

