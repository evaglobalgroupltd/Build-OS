/* =============================================================================
 * api/src/procurement.ts
 *
 * Buying materials for a project, from request to payment.
 *
 *   1. A team member (client, contractor, project manager) posts a MATERIAL REQUEST: what is needed, how much, where.
 *   2. Suppliers see open requests and send ONE QUOTE each: a price per item, delivery days.
 *   3. The client compares and ACCEPTS one quote. That is the PURCHASE ORDER, and its amount is set aside in the
 *      project's escrow so milestones cannot spend money already promised to a supplier.
 *   4. The supplier marks the order DELIVERED.
 *   5. The project manager VERIFIES the delivery (or sends it back). Verifying pays the supplier from escrow.
 *
 *   Team                                              Suppliers
 *     POST /api/projects/:id/material-requests          GET    /api/marketplace/requests        (?scope=open|mine)
 *     GET  /api/material-requests                       PUT    /api/material-requests/:id/quote
 *     GET  /api/material-requests/:id                   DELETE /api/material-requests/:id/quote
 *     POST /api/quotes/:id/shortlist                    POST   /api/material-requests/:id/deliver
 *     POST /api/material-requests/:id/accept
 *     POST /api/material-requests/:id/verify
 *     POST /api/material-requests/:id/reject-delivery
 *     POST /api/material-requests/:id/cancel
 * ========================================================================== */

import { Hono } from 'hono'
import { z } from 'zod'

import { access, has, type ProjectRow } from './access'
import { requireAuth, requireRole } from './auth'
import { reservedForOrders, settleMaterialOrder } from './ledger'
import { all, ApiError, auditStmt, badRequest, conflict, escapeLike, fields, first, forbidden, jsonBody, newId, notFound, now, pageQuery, parse, type AppEnv, type Ctx } from './lib'
import { naira, notify } from './notifications'

export const procurement = new Hono<AppEnv>()
for (const path of ['/material-requests', '/material-requests/*', '/marketplace/*', '/quotes/*', '/projects/:id/material-requests']) procurement.use(path, requireAuth)

const todayUtc = () => new Date().toISOString().slice(0, 10)
const dateText = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-31.')

interface Item {
  description: string
  quantity: number
  unit: string
}
const itemSchema = z.object({
  description: z.string().trim().min(2, 'Describe the item.').max(200),
  quantity: z.number().positive('Quantity must be more than zero.').max(1_000_000),
  unit: z.string().trim().min(1, 'Say the unit, for example bags or tonnes.').max(30),
})

interface RequestRow {
  id: string
  project_id: string
  created_by: string
  title: string
  items_json: string
  needed_by: string | null
  delivery_address: string | null
  notes: string | null
  status: 'open' | 'ordered' | 'delivered' | 'verified' | 'cancelled'
  accepted_quote_id: string | null
  supplier_id: string | null
  order_total_kobo: number | null
  order_number: string | null
  ordered_at: string | null
  delivered_at: string | null
  delivery_note: string | null
  verified_at: string | null
  cancelled_at: string | null
  created_at: string
  updated_at: string
}
interface RequestView extends RequestRow {
  project_name: string
  owner_id: string
  contractor_id: string | null
  pm_id: string | null
  creator_name: string
  supplier_name: string | null
  quote_count: number
  my_quote_id?: string | null
  my_quote_status?: string | null
  my_quote_total?: number | null
}
interface QuoteRow {
  id: string
  request_id: string
  supplier_id: string
  lines_json: string
  total_kobo: number
  delivery_days: number
  valid_until: string | null
  notes: string | null
  status: 'submitted' | 'shortlisted' | 'accepted' | 'rejected' | 'withdrawn'
  created_at: string
  updated_at: string
}
interface QuoteView extends QuoteRow {
  supplier_name: string
  supplier_company: string | null
  supplier_trust: number
  supplier_verification: string
}

const REQUEST_SQL = `SELECT r.*, p.name AS project_name, p.owner_id, p.contractor_id, p.pm_id, u.full_name AS creator_name, s.full_name AS supplier_name,
    (SELECT COUNT(*) FROM material_quotes q WHERE q.request_id = r.id AND q.status != 'withdrawn') AS quote_count
  FROM material_requests r JOIN projects p ON p.id = r.project_id JOIN users u ON u.id = r.created_by LEFT JOIN users s ON s.id = r.supplier_id`
const QUOTE_SQL = `SELECT q.*, u.full_name AS supplier_name, u.company AS supplier_company, u.trust_score AS supplier_trust, u.verification_status AS supplier_verification
  FROM material_quotes q JOIN users u ON u.id = q.supplier_id`

const itemsOf = (row: RequestRow) => JSON.parse(row.items_json) as Item[]
const loadRequest = (c: Ctx, id: string) => first<RequestView>(c.env.DB.prepare(`${REQUEST_SQL} WHERE r.id = ?`).bind(id))
const quotesOf = (c: Ctx, requestId: string) =>
  all<QuoteView>(c.env.DB.prepare(`${QUOTE_SQL} WHERE q.request_id = ? AND q.status != 'withdrawn' ORDER BY q.total_kobo ASC, q.created_at ASC`).bind(requestId))

const requestPayload = (row: RequestView) => ({
  id: row.id,
  projectId: row.project_id,
  projectName: row.project_name,
  title: row.title,
  items: itemsOf(row),
  neededBy: row.needed_by,
  deliveryAddress: row.delivery_address,
  notes: row.notes,
  status: row.status,
  quoteCount: row.quote_count,
  createdBy: row.creator_name,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  order: row.accepted_quote_id
    ? {
        number: row.order_number,
        supplier: { id: row.supplier_id, fullName: row.supplier_name },
        totalKobo: row.order_total_kobo,
        orderedAt: row.ordered_at,
        deliveredAt: row.delivered_at,
        deliveryNote: row.delivery_note,
        verifiedAt: row.verified_at,
      }
    : null,
  myQuote: row.my_quote_id ? { id: row.my_quote_id, status: row.my_quote_status, totalKobo: row.my_quote_total } : null,
})

const quotePayload = (row: QuoteView, items: Item[]) => {
  const lines = JSON.parse(row.lines_json) as { unitPriceKobo: number }[]
  return {
    id: row.id,
    requestId: row.request_id,
    supplier: { id: row.supplier_id, fullName: row.supplier_name, company: row.supplier_company, trustScore: row.supplier_trust, verificationStatus: row.supplier_verification },
    lines: lines.map((line, i) => ({ unitPriceKobo: line.unitPriceKobo, lineTotalKobo: Math.round((items[i]?.quantity ?? 0) * line.unitPriceKobo) })),
    totalKobo: row.total_kobo,
    deliveryDays: row.delivery_days,
    validUntil: row.valid_until,
    notes: row.notes,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

const isProjectOpen = (project: ProjectRow) => !['completed', 'cancelled'].includes(project.status)

/** A purchase order number such as PO-2026-048213. */
const poNumber = () => `PO-${new Date().getUTCFullYear()}-${String(crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000).padStart(6, '0')}`

/* ----------------------------------------------------------- the project team */

const createSchema = z.object({
  title: z.string().trim().min(3, 'Give the request a short title.').max(150),
  items: z.array(itemSchema).min(1, 'Add at least one item.').max(50),
  neededBy: dateText.optional(),
  deliveryAddress: z.string().trim().min(5, 'Where should it be delivered?').max(300),
  notes: z.string().trim().max(2000).optional(),
})

procurement.post('/projects/:id/material-requests', async (c) => {
  const user = c.get('user')
  const { project, relations } = await access(c, c.req.param('id'))
  if (!has(relations, 'owner', 'contractor', 'pm', 'admin')) throw forbidden()
  if (!isProjectOpen(project)) throw conflict('project_closed', 'This project is closed.')
  const body = parse(createSchema, await jsonBody(c))

  const id = newId()
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO material_requests (id, project_id, created_by, title, items_json, needed_by, delivery_address, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(
      id,
      project.id,
      user.id,
      body.title,
      JSON.stringify(body.items),
      body.neededBy ?? null,
      body.deliveryAddress,
      body.notes ?? null,
    ),
    auditStmt(c, user.id, 'procurement.request', 'project', project.id, { requestId: id, items: body.items.length }),
  ])
  await notify(c, [project.owner_id, project.pm_id, project.contractor_id], { type: 'project_update', title: `New material request: ${body.title}`, body: project.name, entityType: 'material_request', entityId: id })
  return c.json({ request: requestPayload((await loadRequest(c, id))!) }, 201)
})

const listQuery = pageQuery.extend({
  status: z.enum(['open', 'ordered', 'delivered', 'verified', 'cancelled']).optional(),
  projectId: z.string().max(64).optional(),
})

procurement.get('/material-requests', async (c) => {
  const user = c.get('user')
  const query = parse(listQuery, c.req.query())
  const where: string[] = []
  const binds: unknown[] = []
  if (user.role !== 'admin') {
    where.push('(p.owner_id = ? OR p.contractor_id = ? OR p.pm_id = ?)')
    binds.push(user.id, user.id, user.id)
  }
  if (query.status) {
    where.push('r.status = ?')
    binds.push(query.status)
  }
  if (query.projectId) {
    where.push('r.project_id = ?')
    binds.push(query.projectId)
  }
  const rows = await all<RequestView>(
    c.env.DB.prepare(`${REQUEST_SQL}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY r.updated_at DESC, r.id DESC LIMIT ? OFFSET ?`).bind(...binds, query.limit, query.offset),
  )
  return c.json({ requests: rows.map(requestPayload), limit: query.limit, offset: query.offset })
})

/** One request. The team sees every quote; a supplier sees the request and only their own quote. */
procurement.get('/material-requests/:id', async (c) => {
  const user = c.get('user')
  const request = await loadRequest(c, c.req.param('id'))
  if (!request) throw notFound('That request')
  const items = itemsOf(request)

  const team = [request.owner_id, request.contractor_id, request.pm_id].includes(user.id) || user.role === 'admin'
  if (team) {
    const { relations } = await access(c, request.project_id)
    return c.json({
      request: requestPayload(request),
      quotes: (await quotesOf(c, request.id)).map((q) => quotePayload(q, items)),
      permissions: {
        accept: has(relations, 'owner', 'admin') && request.status === 'open',
        shortlist: has(relations, 'owner', 'pm', 'admin') && request.status === 'open',
        verify: request.status === 'delivered' && (has(relations, 'admin') || has(relations, 'pm') || (has(relations, 'owner') && !request.pm_id)),
        rejectDelivery: request.status === 'delivered' && has(relations, 'owner', 'pm', 'contractor', 'admin'),
        cancel: (request.status === 'open' && (request.created_by === user.id || has(relations, 'owner', 'pm', 'admin'))) || (request.status === 'ordered' && has(relations, 'owner', 'admin')),
      },
    })
  }
  if (user.role !== 'market_place') throw notFound('That request')
  const mine = await first<QuoteView>(c.env.DB.prepare(`${QUOTE_SQL} WHERE q.request_id = ? AND q.supplier_id = ?`).bind(request.id, user.id))
  const theirOrder = request.supplier_id === user.id
  if (request.status !== 'open' && !mine && !theirOrder) throw notFound('That request')
  return c.json({
    request: requestPayload({ ...request, my_quote_id: mine?.id ?? null, my_quote_status: mine?.status ?? null, my_quote_total: mine?.total_kobo ?? null }),
    myQuote: mine ? quotePayload(mine, items) : null,
    permissions: { quote: request.status === 'open', deliver: theirOrder && request.status === 'ordered' },
  })
})

procurement.post('/quotes/:id/shortlist', async (c) => {
  const quote = await first<QuoteView>(c.env.DB.prepare(`${QUOTE_SQL} WHERE q.id = ?`).bind(c.req.param('id')))
  const request = quote ? await loadRequest(c, quote.request_id) : null
  if (!quote || !request) throw notFound('That quote')
  const { relations } = await access(c, request.project_id)
  if (!has(relations, 'owner', 'pm', 'admin')) throw forbidden()
  const { shortlisted } = parse(z.object({ shortlisted: z.boolean() }), await jsonBody(c))
  if (request.status !== 'open') throw conflict('request_closed', 'This request is no longer open.')

  const result = await c.env.DB.prepare('UPDATE material_quotes SET status = ?, updated_at = ? WHERE id = ? AND status = ?')
    .bind(shortlisted ? 'shortlisted' : 'submitted', now(), quote.id, shortlisted ? 'submitted' : 'shortlisted')
    .run()
  if (result.meta.changes !== 1) throw conflict('invalid_state', 'That quote cannot be changed right now.')
  if (shortlisted) await notify(c, [quote.supplier_id], { type: 'project_update', title: `Your quote was shortlisted: ${request.title}`, entityType: 'material_request', entityId: request.id })
  return c.json({ quote: quotePayload((await first<QuoteView>(c.env.DB.prepare(`${QUOTE_SQL} WHERE q.id = ?`).bind(quote.id)))!, itemsOf(request)) })
})

/** Accepting a quote is placing the order. */
procurement.post('/material-requests/:id/accept', async (c) => {
  const actor = c.get('user')
  const request = await loadRequest(c, c.req.param('id'))
  if (!request) throw notFound('That request')
  const { project, relations } = await access(c, request.project_id)
  if (!has(relations, 'owner', 'admin')) throw forbidden('Only the client can place the order.')
  const { quoteId } = parse(z.object({ quoteId: fields.id }), await jsonBody(c))
  if (request.status !== 'open') throw conflict('request_closed', 'This request is no longer open.')

  const quote = await first<QuoteView>(c.env.DB.prepare(`${QUOTE_SQL} WHERE q.id = ? AND q.request_id = ?`).bind(quoteId, request.id))
  if (!quote || !['submitted', 'shortlisted'].includes(quote.status)) throw conflict('invalid_quote', 'Choose one of the active quotes on this request.')
  if (quote.valid_until && quote.valid_until < todayUtc()) throw conflict('quote_expired', 'That quote has expired. Ask the supplier to send a new one.')
  const supplier = await first<{ status: string; role: string }>(c.env.DB.prepare('SELECT status, role FROM users WHERE id = ?').bind(quote.supplier_id))
  if (!supplier || supplier.status !== 'active' || supplier.role !== 'market_place') throw conflict('supplier_unavailable', 'That supplier is no longer available.')

  const number = poNumber()
  const stamp = now()
  const results = await c.env.DB.batch([
    // The order is placed only if the request is still open, the quote is still live, and the escrow really has the
    // money free: what it holds, less what is already promised to other orders.
    c.env.DB.prepare(
      `UPDATE material_requests SET status = 'ordered', accepted_quote_id = ?, supplier_id = ?, order_total_kobo = ?, order_number = ?, ordered_at = ?, updated_at = ?
        WHERE id = ? AND status = 'open'
          AND (SELECT status FROM material_quotes WHERE id = ? AND request_id = ?) IN ('submitted','shortlisted')
          AND COALESCE((SELECT balance_kobo FROM ledger_accounts WHERE kind = 'project_escrow' AND project_id = ?), 0)
              - (SELECT COALESCE(SUM(order_total_kobo), 0) FROM material_requests WHERE project_id = ? AND status IN ('ordered','delivered')) >= ?`,
    ).bind(quote.id, quote.supplier_id, quote.total_kobo, number, stamp, stamp, request.id, quote.id, request.id, project.id, project.id, quote.total_kobo),
    auditStmt(c, actor.id, 'procurement.order', 'project', project.id, { requestId: request.id, quoteId: quote.id, totalKobo: quote.total_kobo, order: number }, true),
    c.env.DB.prepare("UPDATE material_quotes SET status = 'accepted', updated_at = ? WHERE id = ? AND request_id = ? AND changes() > 0").bind(stamp, quote.id, request.id),
    c.env.DB.prepare("UPDATE material_quotes SET status = 'rejected', updated_at = ? WHERE request_id = ? AND id != ? AND status IN ('submitted','shortlisted') AND (SELECT status FROM material_quotes WHERE id = ?) = 'accepted'").bind(stamp, request.id, quote.id, quote.id),
  ])

  if (results[0]!.meta.changes !== 1) {
    const fresh = await loadRequest(c, request.id)
    if (fresh?.status === 'open') {
      const escrow = (await first<{ balance_kobo: number }>(c.env.DB.prepare("SELECT balance_kobo FROM ledger_accounts WHERE kind = 'project_escrow' AND project_id = ?").bind(project.id)))?.balance_kobo ?? 0
      const available = escrow - (await reservedForOrders(c, project.id))
      throw new ApiError(409, 'escrow_underfunded', 'The project escrow does not have enough free money for this order. Add funds first.', {
        availableKobo: available,
        neededKobo: quote.total_kobo,
        shortfallKobo: Math.max(0, quote.total_kobo - available),
      })
    }
    throw conflict('request_closed', 'This request was just changed by someone else. Reload to see the result.')
  }

  const losers = (await quotesOf(c, request.id)).filter((q) => q.status === 'rejected').map((q) => q.supplier_id)
  await notify(c, [quote.supplier_id], { type: 'project_update', title: `You won the order: ${number}`, body: `${request.title}: ${naira(quote.total_kobo)}. Deliver to ${request.delivery_address ?? 'the address on the order'}.`, entityType: 'material_request', entityId: request.id })
  await notify(c, losers, { type: 'project_update', title: `Quote not selected: ${request.title}`, body: 'The client chose another supplier. Thank you for quoting.', entityType: 'material_request', entityId: request.id })
  await notify(c, [project.pm_id, project.contractor_id], { type: 'project_update', title: `Order placed: ${request.title}`, body: `${number} with ${quote.supplier_name} for ${naira(quote.total_kobo)}.`, entityType: 'material_request', entityId: request.id })
  return c.json({ request: requestPayload((await loadRequest(c, request.id))!) })
})

/** The project manager checks the delivery. Approving it pays the supplier. */
procurement.post('/material-requests/:id/verify', async (c) => {
  const request = await loadRequest(c, c.req.param('id'))
  if (!request) throw notFound('That request')
  const { project, relations } = await access(c, request.project_id)
  const allowed = has(relations, 'admin') || has(relations, 'pm') || (has(relations, 'owner') && !project.pm_id)
  if (!allowed) throw forbidden(project.pm_id ? 'Only the project manager can approve a delivery.' : undefined)
  if (request.status !== 'delivered') throw conflict('invalid_state', 'This order has not been delivered yet.')

  const money = await settleMaterialOrder(c, { id: request.id, title: request.title, supplier_id: request.supplier_id!, order_total_kobo: request.order_total_kobo! }, project)
  await notify(c, [request.supplier_id], { type: 'payment', title: `Payment received: ${naira(money.paidKobo)}`, body: `${request.order_number}: the delivery was approved and the money is in your wallet.`, entityType: 'wallet' })
  await notify(c, [project.owner_id, project.contractor_id], { type: 'project_update', title: `Delivery approved: ${request.title}`, body: `${naira(money.totalKobo)} was paid to ${request.supplier_name}.`, entityType: 'material_request', entityId: request.id })
  return c.json({ request: requestPayload((await loadRequest(c, request.id))!), money })
})

procurement.post('/material-requests/:id/reject-delivery', async (c) => {
  const user = c.get('user')
  const request = await loadRequest(c, c.req.param('id'))
  if (!request) throw notFound('That request')
  const { project, relations } = await access(c, request.project_id)
  if (!has(relations, 'owner', 'pm', 'contractor', 'admin')) throw forbidden()
  const { reason } = parse(z.object({ reason: z.string().trim().min(3, 'Say what is wrong.').max(1000) }), await jsonBody(c))

  const results = await c.env.DB.batch([
    c.env.DB.prepare("UPDATE material_requests SET status = 'ordered', delivered_at = NULL, delivery_note = NULL, updated_at = ? WHERE id = ? AND status = 'delivered'").bind(now(), request.id),
    auditStmt(c, user.id, 'procurement.reject_delivery', 'project', project.id, { requestId: request.id, reason }, true),
  ])
  if (results[0]!.meta.changes !== 1) throw conflict('invalid_state', 'This order is not waiting for delivery approval.')
  await notify(c, [request.supplier_id], { type: 'project_update', title: `Delivery sent back: ${request.order_number}`, body: reason, entityType: 'material_request', entityId: request.id })
  return c.json({ request: requestPayload((await loadRequest(c, request.id))!) })
})

procurement.post('/material-requests/:id/cancel', async (c) => {
  const user = c.get('user')
  const request = await loadRequest(c, c.req.param('id'))
  if (!request) throw notFound('That request')
  const { project, relations } = await access(c, request.project_id)
  const { reason } = parse(z.object({ reason: z.string().trim().max(500).optional() }), await jsonBody(c))
  const canCancelOpen = request.created_by === user.id || has(relations, 'owner', 'pm', 'admin')
  const canCancelOrder = has(relations, 'owner', 'admin')
  if (!((request.status === 'open' && canCancelOpen) || (request.status === 'ordered' && canCancelOrder))) {
    if (!['open', 'ordered'].includes(request.status)) throw conflict('invalid_state', 'This request can no longer be cancelled.')
    throw forbidden()
  }

  const stamp = now()
  const quotesBefore = await quotesOf(c, request.id)
  const results = await c.env.DB.batch([
    c.env.DB.prepare("UPDATE material_requests SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ? AND status IN ('open','ordered')").bind(stamp, stamp, request.id),
    auditStmt(c, user.id, 'procurement.cancel', 'project', project.id, { requestId: request.id, reason }, true),
    c.env.DB.prepare("UPDATE material_quotes SET status = 'rejected', updated_at = ? WHERE request_id = ? AND status IN ('submitted','shortlisted','accepted') AND changes() > 0").bind(stamp, request.id),
  ])
  if (results[0]!.meta.changes !== 1) throw conflict('invalid_state', 'This request can no longer be cancelled.')
  await notify(c, quotesBefore.map((q) => q.supplier_id), { type: 'project_update', title: `Request cancelled: ${request.title}`, body: reason ?? 'The client cancelled this request.', entityType: 'material_request', entityId: request.id })
  return c.json({ request: requestPayload((await loadRequest(c, request.id))!) })
})

/* ---------------------------------------------------------------- suppliers */

const marketQuery = pageQuery.extend({ scope: z.enum(['open', 'mine']).default('open'), q: z.string().trim().max(100).optional() })

procurement.get('/marketplace/requests', requireRole('market_place', 'admin'), async (c) => {
  const user = c.get('user')
  const query = parse(marketQuery, c.req.query())
  const where = [query.scope === 'open' ? "r.status = 'open'" : '(r.supplier_id = ? OR mq.id IS NOT NULL)']
  const binds: unknown[] = []
  if (query.scope === 'mine') binds.push(user.id)
  if (query.q) {
    where.push("(r.title LIKE ? ESCAPE '!' OR r.delivery_address LIKE ? ESCAPE '!')")
    const like = `%${escapeLike(query.q)}%`
    binds.push(like, like)
  }
  const rows = await all<RequestView>(
    c.env.DB.prepare(
      `SELECT x.*, mq.id AS my_quote_id, mq.status AS my_quote_status, mq.total_kobo AS my_quote_total FROM (${REQUEST_SQL}) x
         LEFT JOIN material_quotes mq ON mq.request_id = x.id AND mq.supplier_id = ? AND mq.status != 'withdrawn'
        WHERE ${where.map((w) => w.replace(/\br\./g, 'x.').replace('mq.id IS NOT NULL', 'mq.id IS NOT NULL')).join(' AND ')}
        ORDER BY x.updated_at DESC LIMIT ? OFFSET ?`,
    ).bind(user.id, ...binds, query.limit, query.offset),
  )
  return c.json({ requests: rows.map(requestPayload), limit: query.limit, offset: query.offset })
})

const quoteSchema = z.object({
  lines: z.array(z.object({ unitPriceKobo: fields.kobo.refine((v) => v > 0, 'Enter a price above zero.') })).min(1).max(50),
  deliveryDays: z.number().int().min(0).max(365),
  validUntil: dateText.optional(),
  notes: z.string().trim().max(1000).optional(),
})

procurement.put('/material-requests/:id/quote', requireRole('market_place'), async (c) => {
  const user = c.get('user')
  const request = await loadRequest(c, c.req.param('id'))
  if (!request) throw notFound('That request')
  const body = parse(quoteSchema, await jsonBody(c))
  const items = itemsOf(request)
  if (request.status !== 'open') throw conflict('request_closed', 'This request is no longer taking quotes.')
  if (body.lines.length !== items.length) throw badRequest(`Give a price for each of the ${items.length} items.`)
  if (body.validUntil && body.validUntil < todayUtc()) throw badRequest('The quote cannot already be expired.')

  if (c.env.REQUIRE_VERIFIED_TO_BID === 'true') {
    const me = await first<{ verification_status: string }>(c.env.DB.prepare('SELECT verification_status FROM users WHERE id = ?').bind(user.id))
    if (me?.verification_status !== 'verified') throw new ApiError(403, 'verification_required', 'Verify your account before quoting.')
  }

  // The total is worked out here from the prices, never taken from the supplier's own sum.
  const total = body.lines.reduce((sum, line, i) => sum + Math.round(items[i]!.quantity * line.unitPriceKobo), 0)
  if (total <= 0 || !Number.isSafeInteger(total)) throw badRequest('That total is not valid.')

  const existing = await first<QuoteRow>(c.env.DB.prepare('SELECT * FROM material_quotes WHERE request_id = ? AND supplier_id = ?').bind(request.id, user.id))
  if (existing && !['submitted', 'withdrawn'].includes(existing.status)) {
    throw conflict('quote_locked', existing.status === 'shortlisted' ? 'Your quote is shortlisted, so it can no longer be changed.' : 'Your quote on this request is closed.')
  }

  const id = existing?.id ?? newId()
  const stamp = now()
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO material_quotes (id, request_id, supplier_id, lines_json, total_kobo, delivery_days, valid_until, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (request_id, supplier_id) DO UPDATE SET lines_json = excluded.lines_json, total_kobo = excluded.total_kobo, delivery_days = excluded.delivery_days,
                                                          valid_until = excluded.valid_until, notes = excluded.notes, status = 'submitted', updated_at = excluded.updated_at
       WHERE material_quotes.status IN ('submitted','withdrawn')`,
    ).bind(id, request.id, user.id, JSON.stringify(body.lines.map((l) => ({ unitPriceKobo: l.unitPriceKobo }))), total, body.deliveryDays, body.validUntil ?? null, body.notes ?? null, stamp, stamp),
    auditStmt(c, user.id, existing ? 'procurement.quote_update' : 'procurement.quote', 'project', request.project_id, { requestId: request.id, totalKobo: total }),
  ])
  if (!existing || existing.status === 'withdrawn') {
    await notify(c, [request.owner_id, request.created_by, request.pm_id], { type: 'project_update', title: `New quote: ${request.title}`, body: `${user.fullName} quoted ${naira(total)}, delivered in ${body.deliveryDays} days.`, entityType: 'material_request', entityId: request.id })
  }
  const saved = (await first<QuoteView>(c.env.DB.prepare(`${QUOTE_SQL} WHERE q.id = ?`).bind(id)))!
  return c.json({ quote: quotePayload(saved, items) }, existing ? 200 : 201)
})

procurement.delete('/material-requests/:id/quote', requireRole('market_place'), async (c) => {
  const result = await c.env.DB.prepare("UPDATE material_quotes SET status = 'withdrawn', updated_at = ? WHERE request_id = ? AND supplier_id = ? AND status IN ('submitted','shortlisted')")
    .bind(now(), c.req.param('id'), c.get('user').id)
    .run()
  if (result.meta.changes !== 1) throw notFound('An active quote on that request')
  return c.json({ ok: true })
})

procurement.post('/material-requests/:id/deliver', requireRole('market_place'), async (c) => {
  const user = c.get('user')
  const request = await loadRequest(c, c.req.param('id'))
  if (!request || request.supplier_id !== user.id) throw notFound('That order')
  const { note } = parse(z.object({ note: z.string().trim().max(1000).optional() }), await jsonBody(c))

  const results = await c.env.DB.batch([
    c.env.DB.prepare("UPDATE material_requests SET status = 'delivered', delivered_at = ?, delivery_note = ?, updated_at = ? WHERE id = ? AND status = 'ordered' AND supplier_id = ?").bind(now(), note ?? null, now(), request.id, user.id),
    auditStmt(c, user.id, 'procurement.deliver', 'project', request.project_id, { requestId: request.id }, true),
  ])
  if (results[0]!.meta.changes !== 1) throw conflict('invalid_state', 'This order is not waiting for delivery.')
  await notify(c, [request.pm_id ?? request.owner_id, request.contractor_id], { type: 'project_update', title: `Delivered, please check: ${request.title}`, body: `${request.order_number} from ${request.supplier_name}.${note ? ` ${note}` : ''}`, entityType: 'material_request', entityId: request.id })
  return c.json({ request: requestPayload((await loadRequest(c, request.id))!) })
})
