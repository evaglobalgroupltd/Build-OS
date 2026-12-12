import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'

import { hmacHex } from '../src/lib'
import { naira } from '../src/notifications'
import { call, fundEscrow, makeAdmin, makeUserWithRole, signUp } from './helpers'

const NAIRA = 100
const post = (path: string, token: string, body?: unknown) => call(path, { method: 'POST', token, body })
interface Note {
  id: string
  type: string
  title: string
  body: string | null
  entityType: string | null
  entityId: string | null
  read: boolean
}
const notesOf = async (token: string, query = '') => (await call(`/api/notifications${query}`, { token })).body as { notifications: Note[]; unreadCount: number }

/** A client, contractor and project manager on one project with a funded milestone. */
async function team(amountKobo = 100_000 * NAIRA) {
  const admin = await makeAdmin()
  const client = await signUp({ role: 'client' })
  const contractor = await signUp({ role: 'contractor' })
  const pm = await makeUserWithRole(admin, 'project_manager')
  const projectId = (await post('/api/projects', client.accessToken, { name: 'Bell Test Build', budgetKobo: amountKobo * 2 })).body.project.id as string
  await call(`/api/projects/${projectId}/contractor`, { method: 'PUT', token: client.accessToken, body: { contractorId: contractor.user.id } })
  await call(`/api/projects/${projectId}/pm`, { method: 'PUT', token: admin.accessToken, body: { pmId: pm.id } })
  const milestoneId = (await post(`/api/projects/${projectId}/milestones`, client.accessToken, { title: 'Foundation', amountKobo })).body.milestone.id as string
  return { admin, client, contractor, pm, projectId, milestoneId, amountKobo }
}

describe('who gets told what', () => {
  it('rings the right bell at every step of a milestone, and never tells people about their own clicks', async () => {
    const t = await team()
    await fundEscrow(t.client.accessToken, t.projectId, t.amountKobo)
    expect((await notesOf(t.contractor.accessToken)).notifications.map((n) => n.title)).toEqual(expect.arrayContaining(['You were assigned to Bell Test Build']))
    expect((await notesOf(t.pm.accessToken)).notifications.some((n) => n.title.startsWith('Escrow funded'))).toBe(true)
    expect((await notesOf(t.client.accessToken)).notifications.some((n) => n.title.startsWith('Escrow funded'))).toBe(false) // the client did it

    await post(`/api/milestones/${t.milestoneId}/start`, t.contractor.accessToken)
    const evidence = await post(`/api/milestones/${t.milestoneId}/evidence`, t.contractor.accessToken, { kind: 'note', title: 'Slab poured' })
    await post(`/api/milestones/${t.milestoneId}/submit`, t.contractor.accessToken)
    expect((await notesOf(t.pm.accessToken)).notifications.some((n) => n.title === 'Ready to verify: Foundation')).toBe(true)

    await call(`/api/evidence/${evidence.body.evidence.id}/review`, { method: 'PATCH', token: t.pm.accessToken, body: { status: 'verified' } })
    await post(`/api/milestones/${t.milestoneId}/verify`, t.pm.accessToken)
    const ask = (await notesOf(t.client.accessToken)).notifications.find((n) => n.title === 'Ready for your approval: Foundation')!
    expect(ask).toMatchObject({ type: 'approval', entityType: 'project', entityId: t.projectId, read: false })

    const approved = await post(`/api/milestones/${t.milestoneId}/approve`, t.client.accessToken)
    const paid = (await notesOf(t.contractor.accessToken)).notifications.find((n) => n.type === 'payment')!
    // The contractor is told what actually reached their wallet, after any platform fee.
    expect(paid.title).toBe(`Payment received: ${naira(approved.body.release.paidKobo)}`)
    expect(paid.entityType).toBe('wallet')
    expect((await notesOf(t.client.accessToken)).notifications.some((n) => n.title.startsWith('Payment received'))).toBe(false)
  })

  it('tells the contractor why a milestone was sent back', async () => {
    const t = await team()
    await post(`/api/milestones/${t.milestoneId}/start`, t.contractor.accessToken)
    await post(`/api/milestones/${t.milestoneId}/evidence`, t.contractor.accessToken, { kind: 'note', title: 'Notes' })
    await post(`/api/milestones/${t.milestoneId}/submit`, t.contractor.accessToken)
    await post(`/api/milestones/${t.milestoneId}/reject`, t.pm.accessToken, { reason: 'The slab is cracked' })
    const sentBack = (await notesOf(t.contractor.accessToken)).notifications.find((n) => n.title === 'Sent back: Foundation')!
    expect(sentBack.body).toBe('The slab is cracked')
  })

  it('tells people about money: top-ups and returned withdrawals', async () => {
    const user = await signUp({ role: 'contractor' })
    // A real top-up is confirmed by the payment provider's webhook (nobody clicks anything), so the person is told.
    const started = await post('/api/wallet/fund', user.accessToken, { amountKobo: 50_000 * NAIRA })
    const raw = JSON.stringify({ reference: started.body.payment.reference, status: 'success' })
    await call('/api/webhooks/payments', { method: 'POST', rawBody: raw, headers: { 'X-Signature': await hmacHex(env.PAYMENT_WEBHOOK_SECRET, raw) } })
    expect((await notesOf(user.accessToken)).notifications.some((n) => n.title === 'Wallet topped up: ₦50,000')).toBe(true)

    const admin = await makeAdmin()
    const withdrawal = await post('/api/wallet/withdraw', user.accessToken, { amountKobo: 10_000 * NAIRA, bankName: 'GTBank', accountNumber: '0123456789', accountName: 'Test Person' })
    await post(`/api/payouts/${withdrawal.body.payout.id}/reject`, admin.accessToken, { reason: 'Name mismatch' })
    expect((await notesOf(user.accessToken)).notifications.some((n) => n.title === 'Withdrawal returned: ₦10,000')).toBe(true)
  })
})

describe('reading and tidying notifications', () => {
  it('counts unread ones, marks one or all read, and lets people dismiss them', async () => {
    const t = await team()
    await post(`/api/milestones/${t.milestoneId}/start`, t.contractor.accessToken) // tells the PM and the client
    const before = await notesOf(t.client.accessToken)
    expect(before.unreadCount).toBeGreaterThan(0)
    expect((await call('/api/notifications/unread-count', { token: t.client.accessToken })).body.count).toBe(before.unreadCount)

    const first = before.notifications[0]!
    const read = await call(`/api/notifications/${first.id}/read`, { method: 'PATCH', token: t.client.accessToken })
    expect(read.body.notification.read).toBe(true)
    expect(read.body.unreadCount).toBe(before.unreadCount - 1)
    expect((await call(`/api/notifications/${first.id}/unread`, { method: 'PATCH', token: t.client.accessToken })).body.notification.read).toBe(false)

    expect((await notesOf(t.client.accessToken, '?unread=true')).notifications.every((n) => !n.read)).toBe(true)
    expect((await call('/api/notifications/read-all', { method: 'PATCH', token: t.client.accessToken })).body.ok).toBe(true)
    expect((await notesOf(t.client.accessToken)).unreadCount).toBe(0)

    expect((await call(`/api/notifications/${first.id}`, { method: 'DELETE', token: t.client.accessToken })).status).toBe(200)
    expect((await notesOf(t.client.accessToken)).notifications.some((n) => n.id === first.id)).toBe(false)
  })

  it('keeps everyone out of everyone else\'s notifications', async () => {
    const t = await team()
    await post(`/api/milestones/${t.milestoneId}/start`, t.contractor.accessToken)
    const mine = (await notesOf(t.client.accessToken)).notifications[0]!
    const stranger = await signUp()
    expect((await call(`/api/notifications/${mine.id}/read`, { method: 'PATCH', token: stranger.accessToken })).status).toBe(404)
    expect((await call(`/api/notifications/${mine.id}`, { method: 'DELETE', token: stranger.accessToken })).status).toBe(404)
    expect((await notesOf(stranger.accessToken)).notifications.some((n) => n.id === mine.id)).toBe(false)
    expect((await call('/api/notifications')).status).toBe(401)
  })
})
