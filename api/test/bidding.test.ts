import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'

import { call, signUp } from './helpers'

const NAIRA = 100
const post = (path: string, token: string, body?: unknown) => call(path, { method: 'POST', token, body })
const put = (path: string, token: string, body?: unknown) => call(path, { method: 'PUT', token, body })
const PROPOSAL = 'We will pour the foundation first, then block work, using certified materials and a site supervisor.'
const bidBody = (naira = 400_000, days = 90) => ({ amountKobo: naira * NAIRA, durationDays: days, proposal: PROPOSAL })
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10)

const noticesOf = async (token: string) => (await call('/api/notifications', { token })).body.notifications as { title: string; entityType: string | null; entityId: string | null }[]

/** A client with a project, plus two contractors who might bid. */
async function setup(options: { open?: boolean } = {}) {
  const { open = true } = options
  const owner = await signUp({ role: 'client' })
  const a = await signUp({ role: 'contractor', fullName: 'Ada Builders' })
  const b = await signUp({ role: 'contractor', fullName: 'Bola Construction' })
  const projectId = (await post('/api/projects', owner.accessToken, { name: 'Lekki Duplex', location: 'Lekki, Lagos', budgetKobo: 900_000 * NAIRA })).body.project.id as string
  const tender = open ? (await post(`/api/projects/${projectId}/tender`, owner.accessToken, { brief: 'A two-storey duplex', deadline: inDays(14) })).body.tender : null
  return { owner, a, b, projectId, tenderId: tender?.id as string, bid: (token: string, body = bidBody()) => put(`/api/tenders/${tender?.id}/bid`, token, body) }
}

describe('opening a project for bids', () => {
  it('lets the owner open one, once, with a sensible deadline', async () => {
    const s = await setup({ open: false })
    const stranger = await signUp({ role: 'client' })
    expect((await post(`/api/projects/${s.projectId}/tender`, stranger.accessToken, {})).status).toBe(404)
    expect((await post(`/api/projects/${s.projectId}/tender`, s.a.accessToken, {})).status).toBe(404)
    expect((await post(`/api/projects/${s.projectId}/tender`, s.owner.accessToken, { deadline: '2020-01-01' })).status).toBe(400)
    expect((await post(`/api/projects/${s.projectId}/tender`, s.owner.accessToken, { deadline: 'next week' })).status).toBe(400)

    const opened = await post(`/api/projects/${s.projectId}/tender`, s.owner.accessToken, { brief: 'Two floors', deadline: inDays(7), budgetKobo: 800_000 * NAIRA })
    expect(opened.status).toBe(201)
    expect(opened.body.tender).toMatchObject({ status: 'open', projectName: 'Lekki Duplex', bidCount: 0, budgetKobo: 800_000 * NAIRA })

    const again = await post(`/api/projects/${s.projectId}/tender`, s.owner.accessToken, {})
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('tender_open')
    expect(((await call('/api/tenders/mine', { token: s.owner.accessToken })).body.tenders as { id: string }[]).map((t) => t.id)).toContain(opened.body.tender.id)
  })

  it('refuses a project that already has a contractor', async () => {
    const s = await setup({ open: false })
    await put(`/api/projects/${s.projectId}/contractor`, s.owner.accessToken, { contractorId: s.a.user.id })
    const refused = await post(`/api/projects/${s.projectId}/tender`, s.owner.accessToken, {})
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('has_contractor')
  })
})

describe('what contractors can see', () => {
  it('lists open tenders to contractors only, hides expired ones, and filters by search', async () => {
    const s = await setup()
    const idsFor = async (token: string, query = '') => ((await call(`/api/tenders${query}`, { token })).body.tenders as { id: string }[]).map((t) => t.id)

    expect(await idsFor(s.a.accessToken)).toContain(s.tenderId)
    expect(await idsFor(s.a.accessToken, '?q=Lekki')).toContain(s.tenderId)
    expect(await idsFor(s.a.accessToken, '?q=Abuja')).not.toContain(s.tenderId)
    expect(await idsFor(s.a.accessToken, '?q=100%25')).not.toContain(s.tenderId) // a percent sign is just a character
    expect((await call('/api/tenders', { token: s.owner.accessToken })).status).toBe(403) // clients do not browse bids
    expect((await call('/api/tenders')).status).toBe(401)

    await env.DB.prepare("UPDATE tenders SET deadline = '2000-01-01' WHERE id = ?").bind(s.tenderId).run()
    expect(await idsFor(s.a.accessToken)).not.toContain(s.tenderId)
    expect((await call(`/api/tenders/${s.tenderId}`, { token: s.a.accessToken })).status).toBe(404) // closed to those with no bid
  })
})

describe('placing a bid', () => {
  it('lets a contractor bid, tells the owner, and lets them change it without a second alert', async () => {
    const s = await setup()
    const placed = await s.bid(s.a.accessToken)
    expect(placed.status).toBe(201)
    expect(placed.body.bid).toMatchObject({ amountKobo: 400_000 * NAIRA, durationDays: 90, status: 'submitted', contractor: { fullName: 'Ada Builders' } })
    expect((await noticesOf(s.owner.accessToken)).filter((n) => n.title === 'New bid on Lekki Duplex')).toHaveLength(1)

    const changed = await s.bid(s.a.accessToken, bidBody(380_000, 80))
    expect(changed.status).toBe(200)
    expect(changed.body.bid.amountKobo).toBe(380_000 * NAIRA)
    expect((await noticesOf(s.owner.accessToken)).filter((n) => n.title === 'New bid on Lekki Duplex')).toHaveLength(1)

    const mine = (await call('/api/bids/mine', { token: s.a.accessToken })).body.bids as { tenderId: string; projectName: string; amountKobo: number }[]
    expect(mine.find((b) => b.tenderId === s.tenderId)).toMatchObject({ projectName: 'Lekki Duplex', amountKobo: 380_000 * NAIRA })
  })

  it('checks the bid, and keeps owners and clients from bidding', async () => {
    const s = await setup()
    expect((await s.bid(s.a.accessToken, { ...bidBody(), proposal: 'Too short' })).status).toBe(400)
    expect((await s.bid(s.a.accessToken, { ...bidBody(), amountKobo: 0 })).status).toBe(400)
    expect((await s.bid(s.a.accessToken, { ...bidBody(), durationDays: 0 })).status).toBe(400)
    expect((await s.bid(s.owner.accessToken)).status).toBe(403)
    expect((await call(`/api/tenders/${s.tenderId}/bid`, { method: 'PUT', body: bidBody() })).status).toBe(401)
  })

  it('lets a contractor withdraw and bid again', async () => {
    const s = await setup()
    await s.bid(s.a.accessToken)
    expect((await call(`/api/tenders/${s.tenderId}/bid`, { method: 'DELETE', token: s.a.accessToken })).status).toBe(200)
    expect((await call(`/api/tenders/${s.tenderId}`, { token: s.owner.accessToken })).body.bids).toHaveLength(0)
    expect((await call(`/api/tenders/${s.tenderId}/bid`, { method: 'DELETE', token: s.a.accessToken })).status).toBe(404) // nothing left to withdraw
    expect((await s.bid(s.a.accessToken, bidBody(350_000))).status).toBe(200)
    expect(((await call(`/api/tenders/${s.tenderId}`, { token: s.owner.accessToken })).body.bids as unknown[]).length).toBe(1)
  })

  it('asks for a verified account when REQUIRE_VERIFIED_TO_BID is on', async () => {
    const original = env.REQUIRE_VERIFIED_TO_BID
    env.REQUIRE_VERIFIED_TO_BID = 'true'
    try {
      const s = await setup()
      const refused = await s.bid(s.a.accessToken)
      expect(refused.status).toBe(403)
      expect(refused.body.error.code).toBe('verification_required')
      await env.DB.prepare("UPDATE users SET verification_status = 'verified' WHERE id = ?").bind(s.a.user.id).run()
      expect((await s.bid(s.a.accessToken)).status).toBe(201)
    } finally {
      env.REQUIRE_VERIFIED_TO_BID = original
    }
  })
})

describe('comparing and shortlisting', () => {
  it('shows the owner every bid cheapest first, and each contractor only their own', async () => {
    const s = await setup()
    await s.bid(s.a.accessToken, bidBody(420_000))
    await s.bid(s.b.accessToken, bidBody(380_000))

    const view = (await call(`/api/tenders/${s.tenderId}`, { token: s.owner.accessToken })).body
    expect(view.canManage).toBe(true)
    expect(view.bids.map((b: { contractor: { fullName: string } }) => b.contractor.fullName)).toEqual(['Bola Construction', 'Ada Builders'])
    expect(view.tender.bidCount).toBe(2)

    const theirs = (await call(`/api/tenders/${s.tenderId}`, { token: s.a.accessToken })).body
    expect(theirs.canManage).toBe(false)
    expect(theirs.bids).toBeUndefined()
    expect(theirs.myBid.amountKobo).toBe(420_000 * NAIRA)
  })

  it('lets only the owner shortlist, tells the contractor, and locks the bid while shortlisted', async () => {
    const s = await setup()
    const bid = (await s.bid(s.a.accessToken)).body.bid.id as string
    expect((await post(`/api/bids/${bid}/shortlist`, s.b.accessToken, { shortlisted: true })).status).toBe(404)
    expect((await post(`/api/bids/${bid}/shortlist`, s.owner.accessToken, { shortlisted: true })).body.bid.status).toBe('shortlisted')
    expect((await noticesOf(s.a.accessToken)).some((n) => n.title === 'You were shortlisted: Lekki Duplex' && n.entityType === 'tender')).toBe(true)

    const locked = await s.bid(s.a.accessToken, bidBody(300_000))
    expect(locked.status).toBe(409)
    expect(locked.body.error.code).toBe('bid_locked')

    expect((await post(`/api/bids/${bid}/shortlist`, s.owner.accessToken, { shortlisted: false })).body.bid.status).toBe('submitted')
    expect((await s.bid(s.a.accessToken, bidBody(300_000))).status).toBe(200)
  })
})

describe('awarding the contract', () => {
  it('makes the winner the project contractor, turns the others down, and closes the tender', async () => {
    const s = await setup()
    const winning = (await s.bid(s.a.accessToken, bidBody(380_000))).body.bid.id as string
    await s.bid(s.b.accessToken, bidBody(420_000))

    expect((await post(`/api/tenders/${s.tenderId}/award`, s.b.accessToken, { bidId: winning })).status).toBe(404) // not the owner
    const awarded = await post(`/api/tenders/${s.tenderId}/award`, s.owner.accessToken, { bidId: winning })
    expect(awarded.status).toBe(200)
    expect(awarded.body.tender).toMatchObject({ status: 'awarded', awardedBidId: winning })

    expect((await call(`/api/projects/${s.projectId}`, { token: s.owner.accessToken })).body.project.contractorId).toBe(s.a.user.id)
    const bids = (await call(`/api/tenders/${s.tenderId}`, { token: s.owner.accessToken })).body.bids as { status: string; contractor: { fullName: string } }[]
    expect(bids.map((b) => `${b.contractor.fullName}:${b.status}`).sort()).toEqual(['Ada Builders:awarded', 'Bola Construction:rejected'])

    expect((await noticesOf(s.a.accessToken)).some((n) => n.title === 'You won the bid: Lekki Duplex' && n.entityType === 'project')).toBe(true)
    expect((await noticesOf(s.b.accessToken)).some((n) => n.title === 'Bid not selected: Lekki Duplex')).toBe(true)

    expect((await s.bid(s.b.accessToken)).status).toBe(409) // no more bids
    expect((await post(`/api/tenders/${s.tenderId}/award`, s.owner.accessToken, { bidId: winning })).status).toBe(409) // already awarded
  })

  it('only awards an active bid, and not once the project has a contractor', async () => {
    const s = await setup()
    const withdrawn = (await s.bid(s.a.accessToken)).body.bid.id as string
    await call(`/api/tenders/${s.tenderId}/bid`, { method: 'DELETE', token: s.a.accessToken })
    expect((await post(`/api/tenders/${s.tenderId}/award`, s.owner.accessToken, { bidId: withdrawn })).status).toBe(409)

    const live = (await s.bid(s.b.accessToken)).body.bid.id as string
    await put(`/api/projects/${s.projectId}/contractor`, s.owner.accessToken, { contractorId: s.a.user.id }) // assigned some other way meanwhile
    const refused = await post(`/api/tenders/${s.tenderId}/award`, s.owner.accessToken, { bidId: live })
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('has_contractor')
  })

  it('awards exactly one bid when two awards arrive at the same moment', async () => {
    const s = await setup()
    const first = (await s.bid(s.a.accessToken)).body.bid.id as string
    const second = (await s.bid(s.b.accessToken)).body.bid.id as string
    const results = await Promise.all([post(`/api/tenders/${s.tenderId}/award`, s.owner.accessToken, { bidId: first }), post(`/api/tenders/${s.tenderId}/award`, s.owner.accessToken, { bidId: second })])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])

    const winnerBid = results.find((r) => r.status === 200)!.body.tender.awardedBidId as string
    const winner = winnerBid === first ? s.a : s.b
    expect((await call(`/api/projects/${s.projectId}`, { token: s.owner.accessToken })).body.project.contractorId).toBe(winner.user.id)
  })
})

describe('closing without a winner', () => {
  it('turns every bid down, tells the bidders, and takes no more bids', async () => {
    const s = await setup()
    await s.bid(s.a.accessToken)
    await s.bid(s.b.accessToken)
    expect((await post(`/api/tenders/${s.tenderId}/close`, s.a.accessToken)).status).toBe(404)
    expect((await post(`/api/tenders/${s.tenderId}/close`, s.owner.accessToken)).body.tender.status).toBe('closed')
    expect((await noticesOf(s.a.accessToken)).some((n) => n.title === 'Tender closed: Lekki Duplex')).toBe(true)
    expect((await s.bid(s.a.accessToken)).status).toBe(409)
    expect((await post(`/api/tenders/${s.tenderId}/close`, s.owner.accessToken)).status).toBe(409)

    // The project can be opened for bids again.
    expect((await post(`/api/projects/${s.projectId}/tender`, s.owner.accessToken, {})).status).toBe(201)
  })
})

describe('the to-do list', () => {
  it('tells the owner while bids are waiting, until the contract is awarded', async () => {
    const s = await setup()
    const bid = (await s.bid(s.a.accessToken)).body.bid.id as string
    const todo = async () => ((await call('/api/decisions', { token: s.owner.accessToken })).body.decisions as { id: string; kind: string }[])
    expect((await todo()).some((i) => i.id === `bids:${s.tenderId}` && i.kind === 'review_bids')).toBe(true)
    await post(`/api/tenders/${s.tenderId}/award`, s.owner.accessToken, { bidId: bid })
    expect((await todo()).some((i) => i.id === `bids:${s.tenderId}`)).toBe(false)
  })
})
