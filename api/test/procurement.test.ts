import { describe, expect, it } from 'vitest'

import { call, fundEscrow, makeAdmin, makeUserWithRole, signUp } from './helpers'

const NAIRA = 100
const post = (path: string, token: string, body?: unknown) => call(path, { method: 'POST', token, body })
const put = (path: string, token: string, body?: unknown) => call(path, { method: 'PUT', token, body })
const walletOf = async (token: string) => (await call('/api/wallet', { token })).body.balanceKobo as number
const noticesOf = async (token: string) => (await call('/api/notifications', { token })).body.notifications as { title: string; entityType: string | null }[]

/** 100 bags of cement. A unit price of N kobo makes the order worth N x 100 kobo, i.e. exactly N naira. */
const ITEMS = [{ description: 'Cement 50kg bags', quantity: 100, unit: 'bags' }]
const requestBody = (title = 'Cement for the slab') => ({ title, items: ITEMS, deliveryAddress: '12 Admiralty Way, Lekki, Lagos', neededBy: '2099-01-31' })
const quoteBody = (totalNaira: number, days = 3) => ({ lines: [{ unitPriceKobo: totalNaira }], deliveryDays: days })

async function setup(options: { pm?: boolean } = {}) {
  const { pm: withPm = true } = options
  const admin = await makeAdmin()
  const client = await signUp({ role: 'client' })
  const contractor = await signUp({ role: 'contractor' })
  const pm = withPm ? await makeUserWithRole(admin, 'project_manager') : null
  const supplierA = await signUp({ role: 'market_place', fullName: 'Ada Supplies' })
  const supplierB = await signUp({ role: 'market_place', fullName: 'Bola Materials' })
  const projectId = (await post('/api/projects', client.accessToken, { name: 'Procurement Build', budgetKobo: 5_000_000 * NAIRA })).body.project.id as string
  await put(`/api/projects/${projectId}/contractor`, client.accessToken, { contractorId: contractor.user.id })
  if (pm) await put(`/api/projects/${projectId}/pm`, admin.accessToken, { pmId: pm.id })
  const request = async (token = contractor.accessToken, title?: string) => (await post(`/api/projects/${projectId}/material-requests`, token, requestBody(title))).body.request.id as string
  const quote = (supplier: { accessToken: string }, requestId: string, totalNaira: number, days?: number) => put(`/api/material-requests/${requestId}/quote`, supplier.accessToken, quoteBody(totalNaira, days))
  const escrow = async () => (await call(`/api/projects/${projectId}/escrow`, { token: client.accessToken })).body.escrow as { balanceKobo: number; reservedKobo: number; availableKobo: number }
  return { admin, client, contractor, pm, supplierA, supplierB, projectId, request, quote, escrow }
}

describe('asking for materials', () => {
  it('lets the project team post a request, and tells the others', async () => {
    const s = await setup()
    const made = await post(`/api/projects/${s.projectId}/material-requests`, s.contractor.accessToken, requestBody())
    expect(made.status).toBe(201)
    expect(made.body.request).toMatchObject({ title: 'Cement for the slab', status: 'open', quoteCount: 0, projectName: 'Procurement Build', createdBy: expect.any(String) })
    expect(made.body.request.items).toEqual(ITEMS)

    expect((await noticesOf(s.client.accessToken)).some((n) => n.title === 'New material request: Cement for the slab' && n.entityType === 'material_request')).toBe(true)
    expect((await noticesOf(s.pm!.accessToken)).some((n) => n.title.startsWith('New material request'))).toBe(true)
    expect((await post(`/api/projects/${s.projectId}/material-requests`, s.client.accessToken, requestBody('Sand'))).status).toBe(201)
    expect((await post(`/api/projects/${s.projectId}/material-requests`, s.pm!.accessToken, requestBody('Blocks'))).status).toBe(201)
  })

  it('refuses outsiders and suppliers, and checks the request', async () => {
    const s = await setup()
    expect((await post(`/api/projects/${s.projectId}/material-requests`, s.supplierA.accessToken, requestBody())).status).toBe(404)
    expect((await post(`/api/projects/${s.projectId}/material-requests`, (await signUp()).accessToken, requestBody())).status).toBe(404)
    const bad = (body: unknown) => post(`/api/projects/${s.projectId}/material-requests`, s.contractor.accessToken, body)
    expect((await bad({ ...requestBody(), items: [] })).status).toBe(400)
    expect((await bad({ ...requestBody(), items: [{ ...ITEMS[0], quantity: 0 }] })).status).toBe(400)
    expect((await bad({ ...requestBody(), deliveryAddress: 'x' })).status).toBe(400)
    expect((await bad({ ...requestBody(), neededBy: 'soon' })).status).toBe(400)
  })

  it('shows requests to the project team only, and to suppliers while they are open', async () => {
    const s = await setup()
    const id = await s.request()
    const idsFor = async (path: string, token: string) => ((await call(path, { token })).body.requests as { id: string }[]).map((r) => r.id)

    for (const who of [s.client, s.contractor, s.pm!, s.admin]) expect(await idsFor('/api/material-requests', who.accessToken)).toContain(id)
    expect(await idsFor('/api/material-requests', (await signUp()).accessToken)).not.toContain(id)
    expect(await idsFor('/api/material-requests', s.supplierA.accessToken)).not.toContain(id) // suppliers use the marketplace

    expect(await idsFor('/api/marketplace/requests', s.supplierA.accessToken)).toContain(id)
    expect(await idsFor('/api/marketplace/requests?q=Cement', s.supplierA.accessToken)).toContain(id)
    expect(await idsFor('/api/marketplace/requests?q=zzz', s.supplierA.accessToken)).not.toContain(id)
    expect((await call('/api/marketplace/requests', { token: s.client.accessToken })).status).toBe(403)
    expect((await call('/api/marketplace/requests')).status).toBe(401)
  })
})

describe('quoting', () => {
  it('works out the total itself, tells the team once, and lets the supplier change it', async () => {
    const s = await setup()
    const id = await s.request()
    const first = await s.quote(s.supplierA, id, 400_000, 5)
    expect(first.status).toBe(201)
    expect(first.body.quote).toMatchObject({ totalKobo: 400_000 * NAIRA, deliveryDays: 5, status: 'submitted', lines: [{ unitPriceKobo: 400_000, lineTotalKobo: 400_000 * NAIRA }] })
    expect((await noticesOf(s.client.accessToken)).filter((n) => n.title === 'New quote: Cement for the slab')).toHaveLength(1)

    const changed = await s.quote(s.supplierA, id, 380_000)
    expect(changed.status).toBe(200)
    expect(changed.body.quote.totalKobo).toBe(380_000 * NAIRA)
    expect((await noticesOf(s.client.accessToken)).filter((n) => n.title === 'New quote: Cement for the slab')).toHaveLength(1)
    expect((await call('/api/marketplace/requests?scope=mine', { token: s.supplierA.accessToken })).body.requests.map((r: { id: string }) => r.id)).toContain(id)
  })

  it('checks the quote, and keeps clients and strangers from quoting', async () => {
    const s = await setup()
    const id = await s.request()
    expect((await put(`/api/material-requests/${id}/quote`, s.supplierA.accessToken, { lines: [{ unitPriceKobo: 1 }, { unitPriceKobo: 2 }], deliveryDays: 2 })).status).toBe(400) // one price per item
    expect((await put(`/api/material-requests/${id}/quote`, s.supplierA.accessToken, { lines: [{ unitPriceKobo: 0 }], deliveryDays: 2 })).status).toBe(400)
    expect((await put(`/api/material-requests/${id}/quote`, s.supplierA.accessToken, { lines: [{ unitPriceKobo: 5 }], deliveryDays: 2, validUntil: '2001-01-01' })).status).toBe(400)
    expect((await s.quote(s.client, id, 100)).status).toBe(403)
    expect((await s.quote(s.contractor, id, 100)).status).toBe(403)
  })

  it('shows the team every quote cheapest first, and each supplier only their own', async () => {
    const s = await setup()
    const id = await s.request()
    await s.quote(s.supplierA, id, 420_000)
    await s.quote(s.supplierB, id, 380_000)

    const team = (await call(`/api/material-requests/${id}`, { token: s.client.accessToken })).body
    expect(team.quotes.map((q: { supplier: { fullName: string } }) => q.supplier.fullName)).toEqual(['Bola Materials', 'Ada Supplies'])
    expect(team.permissions).toMatchObject({ accept: true, shortlist: true, verify: false })

    const theirs = (await call(`/api/material-requests/${id}`, { token: s.supplierA.accessToken })).body
    expect(theirs.quotes).toBeUndefined()
    expect(theirs.myQuote.totalKobo).toBe(420_000 * NAIRA)
    expect(theirs.request.myQuote).toMatchObject({ status: 'submitted' })
    expect((await call(`/api/material-requests/${id}`, { token: (await signUp()).accessToken })).status).toBe(404)
  })

  it('lets the team shortlist, which locks the supplier\'s quote', async () => {
    const s = await setup()
    const id = await s.request()
    const quoteId = (await s.quote(s.supplierA, id, 400_000)).body.quote.id as string
    expect((await post(`/api/quotes/${quoteId}/shortlist`, s.contractor.accessToken, { shortlisted: true })).status).toBe(403)
    expect((await post(`/api/quotes/${quoteId}/shortlist`, s.pm!.accessToken, { shortlisted: true })).body.quote.status).toBe('shortlisted')
    expect((await noticesOf(s.supplierA.accessToken)).some((n) => n.title.startsWith('Your quote was shortlisted'))).toBe(true)
    const locked = await s.quote(s.supplierA, id, 300_000)
    expect(locked.status).toBe(409)
    expect(locked.body.error.code).toBe('quote_locked')
    expect((await post(`/api/quotes/${quoteId}/shortlist`, s.pm!.accessToken, { shortlisted: false })).body.quote.status).toBe('submitted')
  })

  it('lets a supplier withdraw and quote again', async () => {
    const s = await setup()
    const id = await s.request()
    await s.quote(s.supplierA, id, 400_000)
    expect((await call(`/api/material-requests/${id}/quote`, { method: 'DELETE', token: s.supplierA.accessToken })).status).toBe(200)
    expect((await call(`/api/material-requests/${id}`, { token: s.client.accessToken })).body.quotes).toHaveLength(0)
    expect((await call(`/api/material-requests/${id}/quote`, { method: 'DELETE', token: s.supplierA.accessToken })).status).toBe(404)
    expect((await s.quote(s.supplierA, id, 350_000)).status).toBe(200)
  })
})

describe('placing the order', () => {
  it('turns the chosen quote into a numbered purchase order, turns the others down, and sets the money aside', async () => {
    const s = await setup()
    await fundEscrow(s.client.accessToken, s.projectId, 1_000_000 * NAIRA)
    const id = await s.request()
    const winner = (await s.quote(s.supplierA, id, 400_000)).body.quote.id as string
    await s.quote(s.supplierB, id, 450_000)

    expect((await post(`/api/material-requests/${id}/accept`, s.pm!.accessToken, { quoteId: winner })).status).toBe(403) // only the client orders
    const placed = await post(`/api/material-requests/${id}/accept`, s.client.accessToken, { quoteId: winner })
    expect(placed.status).toBe(200)
    expect(placed.body.request.status).toBe('ordered')
    expect(placed.body.request.order).toMatchObject({ totalKobo: 400_000 * NAIRA, supplier: { fullName: 'Ada Supplies' } })
    expect(placed.body.request.order.number).toMatch(/^PO-\d{4}-\d{6}$/)

    expect(await s.escrow()).toMatchObject({ balanceKobo: 1_000_000 * NAIRA, reservedKobo: 400_000 * NAIRA, availableKobo: 600_000 * NAIRA })
    expect((await noticesOf(s.supplierA.accessToken)).some((n) => n.title.startsWith('You won the order: PO-'))).toBe(true)
    expect((await noticesOf(s.supplierB.accessToken)).some((n) => n.title === 'Quote not selected: Cement for the slab')).toBe(true)
    expect((await s.quote(s.supplierB, id, 100_000)).status).toBe(409) // closed

    const again = await post(`/api/material-requests/${id}/accept`, s.client.accessToken, { quoteId: winner })
    expect(again.status).toBe(409)
  })

  it('will not place an order the escrow cannot cover, and tells the client how much to add', async () => {
    const s = await setup()
    await fundEscrow(s.client.accessToken, s.projectId, 100_000 * NAIRA)
    const id = await s.request()
    const quoteId = (await s.quote(s.supplierA, id, 400_000)).body.quote.id as string
    const refused = await post(`/api/material-requests/${id}/accept`, s.client.accessToken, { quoteId })
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('escrow_underfunded')
    expect(refused.body.error.details).toMatchObject({ availableKobo: 100_000 * NAIRA, neededKobo: 400_000 * NAIRA, shortfallKobo: 300_000 * NAIRA })
    expect((await call(`/api/material-requests/${id}`, { token: s.client.accessToken })).body.request.status).toBe('open')
  })

  it('protects a supplier\'s order from milestones: money set aside cannot be spent twice', async () => {
    const s = await setup()
    await fundEscrow(s.client.accessToken, s.projectId, 100_000 * NAIRA)
    const milestoneId = (await post(`/api/projects/${s.projectId}/milestones`, s.client.accessToken, { title: 'Foundation', amountKobo: 100_000 * NAIRA })).body.milestone.id as string
    await post(`/api/milestones/${milestoneId}/start`, s.contractor.accessToken)
    const evidence = await post(`/api/milestones/${milestoneId}/evidence`, s.contractor.accessToken, { kind: 'note', title: 'Done' })
    await post(`/api/milestones/${milestoneId}/submit`, s.contractor.accessToken)
    await call(`/api/evidence/${evidence.body.evidence.id}/review`, { method: 'PATCH', token: s.pm!.accessToken, body: { status: 'verified' } })
    await post(`/api/milestones/${milestoneId}/verify`, s.pm!.accessToken)

    const id = await s.request()
    const quoteId = (await s.quote(s.supplierA, id, 40_000)).body.quote.id as string
    expect((await post(`/api/material-requests/${id}/accept`, s.client.accessToken, { quoteId })).status).toBe(200)

    const blocked = await post(`/api/milestones/${milestoneId}/approve`, s.client.accessToken)
    expect(blocked.status).toBe(409) // only ₦60,000 is free, the milestone needs ₦100,000
    expect(blocked.body.error.code).toBe('escrow_underfunded')

    await fundEscrow(s.client.accessToken, s.projectId, 40_000 * NAIRA)
    expect((await post(`/api/milestones/${milestoneId}/approve`, s.client.accessToken)).status).toBe(200)
  })

  it('lets only one of two simultaneous orders through when the escrow covers just one', async () => {
    const s = await setup()
    await fundEscrow(s.client.accessToken, s.projectId, 100_000 * NAIRA)
    const first = await s.request(s.contractor.accessToken, 'Cement')
    const second = await s.request(s.contractor.accessToken, 'Sand')
    const q1 = (await s.quote(s.supplierA, first, 60_000)).body.quote.id as string
    const q2 = (await s.quote(s.supplierA, second, 60_000)).body.quote.id as string
    const results = await Promise.all([post(`/api/material-requests/${first}/accept`, s.client.accessToken, { quoteId: q1 }), post(`/api/material-requests/${second}/accept`, s.client.accessToken, { quoteId: q2 })])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    expect((await s.escrow()).reservedKobo).toBe(60_000 * NAIRA)
  })
})

describe('delivery and payment', () => {
  async function ordered(options: { pm?: boolean } = {}) {
    const s = await setup(options)
    await fundEscrow(s.client.accessToken, s.projectId, 500_000 * NAIRA)
    const id = await s.request()
    const quoteId = (await s.quote(s.supplierA, id, 200_000)).body.quote.id as string
    await post(`/api/material-requests/${id}/accept`, s.client.accessToken, { quoteId })
    return { ...s, id }
  }

  it('pays the supplier from escrow once the project manager approves the delivery, and only once', async () => {
    const s = await ordered()
    expect((await post(`/api/material-requests/${s.id}/deliver`, s.supplierB.accessToken, {})).status).toBe(404) // not their order
    expect((await post(`/api/material-requests/${s.id}/verify`, s.pm!.accessToken)).status).toBe(409) // not delivered yet

    const delivered = await post(`/api/material-requests/${s.id}/deliver`, s.supplierA.accessToken, { note: 'Left with the site foreman.' })
    expect(delivered.status).toBe(200)
    expect(delivered.body.request.status).toBe('delivered')
    expect((await noticesOf(s.pm!.accessToken)).some((n) => n.title === 'Delivered, please check: Cement for the slab')).toBe(true)

    expect((await post(`/api/material-requests/${s.id}/verify`, s.contractor.accessToken)).status).toBe(403)
    expect((await post(`/api/material-requests/${s.id}/verify`, s.client.accessToken)).status).toBe(403) // there is a manager, so it is theirs to approve
    const paid = await post(`/api/material-requests/${s.id}/verify`, s.pm!.accessToken)
    expect(paid.status).toBe(200)
    expect(paid.body.request.status).toBe('verified')
    expect(paid.body.money.totalKobo).toBe(200_000 * NAIRA)

    expect(await walletOf(s.supplierA.accessToken)).toBe(paid.body.money.paidKobo) // after the platform fee
    expect(await s.escrow()).toMatchObject({ balanceKobo: 300_000 * NAIRA, reservedKobo: 0 })
    expect((await call('/api/admin/ledger/summary', { token: s.admin.accessToken })).body.ok).toBe(true)
    expect((await noticesOf(s.supplierA.accessToken)).some((n) => n.title.startsWith('Payment received'))).toBe(true)

    expect((await post(`/api/material-requests/${s.id}/verify`, s.pm!.accessToken)).status).toBe(409)
    expect(await walletOf(s.supplierA.accessToken)).toBe(paid.body.money.paidKobo)
  })

  it('sends a bad delivery back, and the supplier can deliver again', async () => {
    const s = await ordered()
    await post(`/api/material-requests/${s.id}/deliver`, s.supplierA.accessToken, {})
    expect((await post(`/api/material-requests/${s.id}/reject-delivery`, s.contractor.accessToken, {})).status).toBe(400) // needs a reason
    expect((await post(`/api/material-requests/${s.id}/reject-delivery`, s.contractor.accessToken, { reason: 'Only 80 bags arrived.' })).body.request.status).toBe('ordered')
    expect((await noticesOf(s.supplierA.accessToken)).some((n) => n.title.startsWith('Delivery sent back') && n.title.includes('PO-'))).toBe(true)
    expect(await walletOf(s.supplierA.accessToken)).toBe(0)

    await post(`/api/material-requests/${s.id}/deliver`, s.supplierA.accessToken, {})
    expect((await post(`/api/material-requests/${s.id}/verify`, s.pm!.accessToken)).status).toBe(200)
  })

  it('lets the client approve deliveries on a project with no manager', async () => {
    const s = await ordered({ pm: false })
    await post(`/api/material-requests/${s.id}/deliver`, s.supplierA.accessToken, {})
    expect((await post(`/api/material-requests/${s.id}/verify`, s.contractor.accessToken)).status).toBe(403)
    expect((await post(`/api/material-requests/${s.id}/verify`, s.client.accessToken)).status).toBe(200)
  })
})

describe('cancelling', () => {
  it('lets the person who asked cancel an open request, and tells the suppliers who quoted', async () => {
    const s = await setup()
    const id = await s.request(s.contractor.accessToken)
    await s.quote(s.supplierA, id, 400_000)
    expect((await post(`/api/material-requests/${id}/cancel`, (await signUp()).accessToken, {})).status).toBe(404)
    expect((await post(`/api/material-requests/${id}/cancel`, s.contractor.accessToken, { reason: 'Found it on site' })).body.request.status).toBe('cancelled')
    expect((await noticesOf(s.supplierA.accessToken)).some((n) => n.title === 'Request cancelled: Cement for the slab')).toBe(true)
    expect((await s.quote(s.supplierB, id, 100_000)).status).toBe(409)
    expect((await post(`/api/material-requests/${id}/cancel`, s.contractor.accessToken, {})).status).toBe(409)
  })

  it('lets only the client cancel a placed order, frees the money, and not after delivery', async () => {
    const s = await setup()
    await fundEscrow(s.client.accessToken, s.projectId, 300_000 * NAIRA)
    const id = await s.request()
    const quoteId = (await s.quote(s.supplierA, id, 200_000)).body.quote.id as string
    await post(`/api/material-requests/${id}/accept`, s.client.accessToken, { quoteId })
    expect((await s.escrow()).reservedKobo).toBe(200_000 * NAIRA)

    expect((await post(`/api/material-requests/${id}/cancel`, s.contractor.accessToken, {})).status).toBe(403)
    expect((await post(`/api/material-requests/${id}/cancel`, s.client.accessToken, { reason: 'Changed plans' })).status).toBe(200)
    expect((await s.escrow()).reservedKobo).toBe(0)

    const second = await s.request(s.contractor.accessToken, 'Sand')
    const q2 = (await s.quote(s.supplierA, second, 100_000)).body.quote.id as string
    await post(`/api/material-requests/${second}/accept`, s.client.accessToken, { quoteId: q2 })
    await post(`/api/material-requests/${second}/deliver`, s.supplierA.accessToken, {})
    expect((await post(`/api/material-requests/${second}/cancel`, s.client.accessToken, {})).status).toBe(409)
  })
})
