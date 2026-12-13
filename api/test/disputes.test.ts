import { describe, expect, it } from 'vitest'

import { call, fundEscrow, makeAdmin, makeUserWithRole, signUp } from './helpers'

const NAIRA = 100
const post = (path: string, token: string, body?: unknown) => call(path, { method: 'POST', token, body })
const walletOf = async (token: string) => (await call('/api/wallet', { token })).body.balanceKobo as number
const notesOf = async (token: string) => ((await call('/api/notifications', { token })).body.notifications as { title: string; entityType: string | null }[])

/**
 * A client, contractor and project manager on one project, with a ₦100,000 milestone the contractor has submitted.
 * `fund` puts the money in escrow; `verified` moves the milestone on to "awaiting client approval".
 */
async function dispute(options: { fund?: boolean; verified?: boolean } = {}) {
  const { fund = true, verified = false } = options
  const amountKobo = 100_000 * NAIRA
  const admin = await makeAdmin()
  const client = await signUp({ role: 'client' })
  const contractor = await signUp({ role: 'contractor' })
  const pm = await makeUserWithRole(admin, 'project_manager')
  const projectId = (await post('/api/projects', client.accessToken, { name: 'Dispute Test Build', budgetKobo: amountKobo * 2 })).body.project.id as string
  await call(`/api/projects/${projectId}/contractor`, { method: 'PUT', token: client.accessToken, body: { contractorId: contractor.user.id } })
  await call(`/api/projects/${projectId}/pm`, { method: 'PUT', token: admin.accessToken, body: { pmId: pm.id } })
  const milestoneId = (await post(`/api/projects/${projectId}/milestones`, client.accessToken, { title: 'Roofing', amountKobo })).body.milestone.id as string
  if (fund) await fundEscrow(client.accessToken, projectId, amountKobo)

  await post(`/api/milestones/${milestoneId}/start`, contractor.accessToken)
  const evidence = await post(`/api/milestones/${milestoneId}/evidence`, contractor.accessToken, { kind: 'note', title: 'Roof done' })
  await post(`/api/milestones/${milestoneId}/submit`, contractor.accessToken)
  if (verified) {
    await call(`/api/evidence/${evidence.body.evidence.id}/review`, { method: 'PATCH', token: pm.accessToken, body: { status: 'verified' } })
    await post(`/api/milestones/${milestoneId}/verify`, pm.accessToken)
  }
  const raise = (token: string, reason = 'The work does not match what we agreed.') => post(`/api/milestones/${milestoneId}/disputes`, token, { reason })
  const milestoneStatus = async () => ((await call(`/api/projects/${projectId}/milestones`, { token: client.accessToken })).body.milestones as { id: string; status: string }[]).find((m) => m.id === milestoneId)!.status
  const resolve = (id: string, body: unknown, token = admin.accessToken) => post(`/api/disputes/${id}/resolve`, token, body)
  return { admin, client, contractor, pm, projectId, milestoneId, amountKobo, raise, milestoneStatus, resolve }
}

describe('raising a dispute', () => {
  it('freezes the milestone, and tells the other side, the project manager and the admins', async () => {
    const d = await dispute()
    const raised = await d.raise(d.contractor.accessToken)
    expect(raised.status).toBe(201)
    expect(raised.body.dispute).toMatchObject({ status: 'open', milestoneTitle: 'Roofing', amountKobo: d.amountKobo, raisedBy: { role: 'contractor' } })
    expect(await d.milestoneStatus()).toBe('disputed')

    expect((await notesOf(d.client.accessToken)).some((n) => n.title === 'Dispute raised: Roofing' && n.entityType === 'dispute')).toBe(true)
    expect((await notesOf(d.pm.accessToken)).some((n) => n.title === 'Dispute raised: Roofing')).toBe(true)
    expect((await notesOf(d.admin.accessToken)).some((n) => n.title === 'A dispute needs review: Roofing')).toBe(true)
    expect((await notesOf(d.contractor.accessToken)).some((n) => n.title === 'Dispute raised: Roofing')).toBe(false) // they raised it
  })

  it('pauses everything on that milestone: nobody can approve, reject or verify it', async () => {
    const d = await dispute({ verified: true })
    await d.raise(d.client.accessToken)
    expect((await post(`/api/milestones/${d.milestoneId}/approve`, d.client.accessToken)).status).toBe(409)
    // Blocked either way: the client may only send work back while it awaits their approval, and it no longer does.
    expect([403, 409]).toContain((await post(`/api/milestones/${d.milestoneId}/reject`, d.client.accessToken, { reason: 'No thanks' })).status)
    expect((await post(`/api/milestones/${d.milestoneId}/verify`, d.pm.accessToken)).status).toBe(409)
    expect((await post(`/api/milestones/${d.milestoneId}/submit`, d.contractor.accessToken)).status).toBe(409)
  })

  it('only the client or contractor can raise one, only for submitted work, and only once', async () => {
    const d = await dispute()
    expect((await d.raise(d.pm.accessToken)).status).toBe(403)
    expect((await d.raise((await signUp()).accessToken)).status).toBe(404)
    expect((await d.raise(d.client.accessToken, 'too short')).status).toBe(400)
    expect((await d.raise(d.client.accessToken)).status).toBe(201)
    expect((await d.raise(d.contractor.accessToken)).status).toBe(409) // already disputed

    // A milestone that has not been submitted has nothing to dispute yet.
    const other = await dispute()
    await post(`/api/projects/${other.projectId}/milestones`, other.client.accessToken, { title: 'Walls', amountKobo: 10_000 * NAIRA })
    const pending = ((await call(`/api/projects/${other.projectId}/milestones`, { token: other.client.accessToken })).body.milestones as { id: string; title: string }[]).find((m) => m.title === 'Walls')!
    expect((await post(`/api/milestones/${pending.id}/disputes`, other.client.accessToken, { reason: 'Nothing has happened here.' })).status).toBe(409)
  })
})

describe('reading disputes and the thread', () => {
  it('shows a dispute to its project and to admins, and to no one else', async () => {
    const d = await dispute()
    const id = (await d.raise(d.client.accessToken)).body.dispute.id as string
    const stranger = await signUp()
    const ids = async (token: string) => ((await call('/api/disputes', { token })).body.disputes as { id: string }[]).map((x) => x.id)

    for (const who of [d.client, d.contractor, d.pm, d.admin]) expect(await ids(who.accessToken)).toContain(id)
    expect(await ids(stranger.accessToken)).not.toContain(id)
    expect((await call(`/api/disputes/${id}`, { token: stranger.accessToken })).status).toBe(404)
    expect((await call(`/api/projects/${d.projectId}/disputes`, { token: d.contractor.accessToken })).body.disputes).toHaveLength(1)
    expect((await call('/api/disputes')).status).toBe(401)
  })

  it('lets everyone involved talk while it is open, and tells the others', async () => {
    const d = await dispute()
    const id = (await d.raise(d.client.accessToken)).body.dispute.id as string
    expect((await post(`/api/disputes/${id}/messages`, d.contractor.accessToken, { body: 'The roof was finished on the agreed date.' })).status).toBe(201)
    expect((await post(`/api/disputes/${id}/messages`, d.client.accessToken, { body: 'There are leaks in two places.' })).status).toBe(201)
    expect((await post(`/api/disputes/${id}/messages`, d.client.accessToken, { body: '' })).status).toBe(400)
    expect((await post(`/api/disputes/${id}/messages`, (await signUp()).accessToken, { body: 'Let me in' })).status).toBe(404)

    const thread = (await call(`/api/disputes/${id}`, { token: d.pm.accessToken })).body.messages as { body: string; authorName: string }[]
    expect(thread.map((m) => m.body)).toEqual(['The roof was finished on the agreed date.', 'There are leaks in two places.'])
    expect((await notesOf(d.client.accessToken)).some((n) => n.title === 'New message on a dispute: Roofing')).toBe(true)
  })
})

describe('the decision and the money', () => {
  it('release: pays the contractor the whole milestone, the books stay balanced, and it cannot be paid twice', async () => {
    const d = await dispute()
    const id = (await d.raise(d.client.accessToken)).body.dispute.id as string
    const done = await d.resolve(id, { outcome: 'release', note: 'The photos show the work was done properly.' })
    expect(done.status).toBe(200)
    expect(done.body.money.payKobo).toBe(d.amountKobo)
    expect(done.body.money.refundKobo).toBe(0)
    expect(done.body.dispute).toMatchObject({ status: 'resolved', resolution: 'release' })
    expect(await walletOf(d.contractor.accessToken)).toBe(done.body.money.paidKobo)
    expect(await d.milestoneStatus()).toBe('approved')

    expect((await d.resolve(id, { outcome: 'release', note: 'Again please' })).status).toBe(409)
    expect(await walletOf(d.contractor.accessToken)).toBe(done.body.money.paidKobo)
    expect((await call('/api/admin/ledger/summary', { token: d.admin.accessToken })).body.ok).toBe(true)
    expect((await notesOf(d.client.accessToken)).some((n) => n.title === 'Dispute decided: Roofing')).toBe(true)
  })

  it('refund: returns the whole amount to the client and keeps the milestone closed', async () => {
    const d = await dispute()
    const id = (await d.raise(d.contractor.accessToken)).body.dispute.id as string
    const done = await d.resolve(id, { outcome: 'refund', note: 'The work was not delivered.' })
    expect(done.status).toBe(200)
    expect(done.body.money).toMatchObject({ payKobo: 0, refundKobo: d.amountKobo })
    expect(await walletOf(d.client.accessToken)).toBe(d.amountKobo) // funded exactly the amount, so it is all back
    expect(await walletOf(d.contractor.accessToken)).toBe(0)
    expect(await d.milestoneStatus()).toBe('disputed')
    expect((await post(`/api/milestones/${d.milestoneId}/approve`, d.client.accessToken)).status).toBe(409) // cannot be paid later
    expect((await call('/api/admin/ledger/summary', { token: d.admin.accessToken })).body.ok).toBe(true)
  })

  it('split: pays the agreed share to the contractor and returns the rest to the client', async () => {
    const d = await dispute()
    const id = (await d.raise(d.client.accessToken)).body.dispute.id as string
    const done = await d.resolve(id, { outcome: 'split', contractorBps: 6000, note: 'Most of the work was done.' })
    expect(done.status).toBe(200)
    expect(done.body.money.payKobo).toBe(60_000 * NAIRA)
    expect(done.body.money.refundKobo).toBe(40_000 * NAIRA)
    expect(done.body.money.payKobo + done.body.money.refundKobo).toBe(d.amountKobo)
    expect(await walletOf(d.contractor.accessToken)).toBe(done.body.money.paidKobo) // after any platform fee
    expect(await walletOf(d.client.accessToken)).toBe(40_000 * NAIRA)
    expect(await d.milestoneStatus()).toBe('approved')
    expect((await call('/api/admin/ledger/summary', { token: d.admin.accessToken })).body.ok).toBe(true)
  })

  it('dismiss: moves no money and puts the milestone back so the client can decide as normal', async () => {
    const d = await dispute({ verified: true })
    const id = (await d.raise(d.client.accessToken)).body.dispute.id as string
    const done = await d.resolve(id, { outcome: 'dismiss', note: 'No grounds for a dispute.' })
    expect(done.status).toBe(200)
    expect(await d.milestoneStatus()).toBe('under_review')
    expect(await walletOf(d.contractor.accessToken)).toBe(0)
    expect((await post(`/api/milestones/${d.milestoneId}/approve`, d.client.accessToken)).status).toBe(200)
    expect(await walletOf(d.contractor.accessToken)).toBeGreaterThan(0)
  })

  it('refuses to move money the escrow does not hold, and leaves the dispute open', async () => {
    const d = await dispute({ fund: false })
    const id = (await d.raise(d.client.accessToken)).body.dispute.id as string
    const refused = await d.resolve(id, { outcome: 'release', note: 'Pay them.' })
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('escrow_underfunded')
    expect((await call(`/api/disputes/${id}`, { token: d.admin.accessToken })).body.dispute.status).toBe('open')
    expect((await d.resolve(id, { outcome: 'dismiss', note: 'Back to the client then.' })).status).toBe(200) // no money involved
  })

  it('is for admins only, and needs a note and a valid share', async () => {
    const d = await dispute()
    const id = (await d.raise(d.client.accessToken)).body.dispute.id as string
    expect((await d.resolve(id, { outcome: 'release', note: 'Pay them.' }, d.client.accessToken)).status).toBe(403)
    expect((await d.resolve(id, { outcome: 'release', note: 'Pay them.' }, d.pm.accessToken)).status).toBe(403)
    expect((await d.resolve(id, { outcome: 'release' })).status).toBe(400)
    expect((await d.resolve(id, { outcome: 'split', note: 'Half and half.' })).status).toBe(400)
    expect((await d.resolve(id, { outcome: 'split', contractorBps: 10000, note: 'All of it.' })).status).toBe(400)
    expect((await d.resolve(id, { outcome: 'refund', contractorBps: 5000, note: 'Share on a refund?' })).status).toBe(400)
    expect((await call(`/api/disputes/${id}`, { token: d.admin.accessToken })).body.dispute.status).toBe('open')
  })

  it('pays out exactly once when two admins decide at the same moment', async () => {
    const d = await dispute()
    const other = await makeAdmin()
    const id = (await d.raise(d.client.accessToken)).body.dispute.id as string
    const results = await Promise.all([d.resolve(id, { outcome: 'release', note: 'Pay them.' }), d.resolve(id, { outcome: 'refund', note: 'Return it.' }, other.accessToken)])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    const winner = results.find((r) => r.status === 200)!
    expect(await walletOf(d.contractor.accessToken)).toBe(winner.body.money.paidKobo)
    expect(await walletOf(d.client.accessToken)).toBe(winner.body.money.refundKobo)
    expect((await call('/api/admin/ledger/summary', { token: d.admin.accessToken })).body.ok).toBe(true)
  })

  it('closes the thread once the dispute is decided', async () => {
    const d = await dispute()
    const id = (await d.raise(d.client.accessToken)).body.dispute.id as string
    await d.resolve(id, { outcome: 'dismiss', note: 'Not a dispute.' })
    expect((await post(`/api/disputes/${id}/messages`, d.client.accessToken, { body: 'One more thing' })).status).toBe(409)
  })
})
