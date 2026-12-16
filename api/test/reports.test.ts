import { exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'

import { lastMonths } from '../src/reports'
import { call, fundEscrow, makeAdmin, makeUserWithRole, signUp } from './helpers'

const NAIRA = 100
const post = (path: string, token: string, body?: unknown) => call(path, { method: 'POST', token, body })
const rawGet = (path: string, token?: string) =>
  (exports as unknown as { default: { fetch: (url: string, init?: RequestInit) => Promise<Response> } }).default.fetch(`http://api.test${path}`, {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'cf-connecting-ip': '10.0.0.1' },
  })

interface Kpi {
  key: string
  value: number
}
interface Dash {
  role: string
  kpis: Kpi[]
  charts: { id: string; points: Record<string, string | number>[] }[]
  tables: { id: string; rows: Record<string, string | number | null>[] }[]
}
const dashOf = async (token: string) => (await call('/api/dashboard', { token })).body as Dash
const kpi = (d: Dash, key: string) => d.kpis.find((k) => k.key === key)!.value

/** A client, contractor and project manager, with one ₦100,000 milestone taken all the way to "approved and paid". */
async function paidProject(amountKobo = 100_000 * NAIRA) {
  const admin = await makeAdmin()
  const client = await signUp({ role: 'client' })
  const contractor = await signUp({ role: 'contractor' })
  const pm = await makeUserWithRole(admin, 'project_manager')
  const projectId = (await post('/api/projects', client.accessToken, { name: 'Dashboard Build', budgetKobo: amountKobo * 3 })).body.project.id as string
  await call(`/api/projects/${projectId}/contractor`, { method: 'PUT', token: client.accessToken, body: { contractorId: contractor.user.id } })
  await call(`/api/projects/${projectId}/pm`, { method: 'PUT', token: admin.accessToken, body: { pmId: pm.id } })
  const milestoneId = (await post(`/api/projects/${projectId}/milestones`, client.accessToken, { title: 'Foundation', amountKobo })).body.milestone.id as string
  await fundEscrow(client.accessToken, projectId, amountKobo)
  await post(`/api/milestones/${milestoneId}/start`, contractor.accessToken)
  const evidence = await post(`/api/milestones/${milestoneId}/evidence`, contractor.accessToken, { kind: 'note', title: 'Poured' })
  await post(`/api/milestones/${milestoneId}/submit`, contractor.accessToken)
  await call(`/api/evidence/${evidence.body.evidence.id}/review`, { method: 'PATCH', token: pm.accessToken, body: { status: 'verified' } })
  await post(`/api/milestones/${milestoneId}/verify`, pm.accessToken)
  const approved = await post(`/api/milestones/${milestoneId}/approve`, client.accessToken)
  return { admin, client, contractor, pm, projectId, amountKobo, release: approved.body.release as { paidKobo: number; feeKobo: number } }
}

describe('the month list', () => {
  it('counts back whole months, oldest first, across a year end', () => {
    expect(lastMonths(3, new Date('2026-01-15T10:00:00Z'))).toEqual(['2025-11', '2025-12', '2026-01'])
    expect(lastMonths(1, new Date('2026-03-31T23:59:00Z'))).toEqual(['2026-03'])
  })
})

describe('the client dashboard', () => {
  it('adds up what was put in, what was paid out, and how far each project has got', async () => {
    const p = await paidProject()
    const d = await dashOf(p.client.accessToken)
    expect(d.role).toBe('client')
    expect(kpi(d, 'deposited')).toBe(p.amountKobo)
    expect(kpi(d, 'released')).toBe(p.amountKobo) // the whole milestone, before the platform fee comes off
    expect(kpi(d, 'escrow')).toBe(0)
    expect(kpi(d, 'projects')).toBe(1)
    expect(kpi(d, 'planned')).toBe(p.amountKobo)
    expect(kpi(d, 'awaiting')).toBe(0)

    const flow = d.charts.find((c) => c.id === 'escrow-flow')!
    expect(flow.points).toHaveLength(6)
    expect(flow.points.at(-1)).toMatchObject({ deposited: p.amountKobo, released: p.amountKobo }) // this month
    expect(flow.points[0]).toMatchObject({ deposited: 0, released: 0 }) // months with nothing still appear

    const row = d.tables[0]!.rows.find((r) => r.projectId === p.projectId)!
    expect(row).toMatchObject({ name: 'Dashboard Build', progress: 100, paid: p.amountKobo })
  })

  it('shows money still held, and only the person\'s own figures', async () => {
    const p = await paidProject()
    const extra = 40_000 * NAIRA
    await fundEscrow(p.client.accessToken, p.projectId, extra)
    expect(kpi(await dashOf(p.client.accessToken), 'escrow')).toBe(extra)

    const stranger = await dashOf((await signUp({ role: 'client' })).accessToken)
    expect(kpi(stranger, 'deposited')).toBe(0)
    expect(kpi(stranger, 'projects')).toBe(0)
    expect(stranger.tables[0]!.rows).toHaveLength(0)
  })
})

describe('the other dashboards', () => {
  it('shows a contractor what they earned after fees, and where it is', async () => {
    const p = await paidProject()
    const d = await dashOf(p.contractor.accessToken)
    expect(d.role).toBe('contractor')
    expect(kpi(d, 'earned')).toBe(p.release.paidKobo)
    expect(kpi(d, 'wallet')).toBe(p.release.paidKobo)
    expect(kpi(d, 'projects')).toBe(1)
    expect(d.charts.find((c) => c.id === 'earnings')!.points.at(-1)).toMatchObject({ earned: p.release.paidKobo })
    expect(d.tables[0]!.rows[0]).toMatchObject({ progress: 100 })
  })

  it('shows a project manager their milestones by stage', async () => {
    const p = await paidProject()
    const d = await dashOf(p.pm.accessToken)
    expect(d.role).toBe('project_manager')
    expect(kpi(d, 'projects')).toBe(1)
    expect(kpi(d, 'approved')).toBe(1)
    expect(d.charts[0]!.points.find((pt) => pt.label === 'Approved')).toMatchObject({ count: 1 })
  })

  it('shows an admin platform-wide figures, including the fees the platform kept', async () => {
    const p = await paidProject()
    const d = await dashOf(p.admin.accessToken)
    expect(d.role).toBe('admin')
    expect(kpi(d, 'users')).toBeGreaterThanOrEqual(3)
    expect(kpi(d, 'projects')).toBeGreaterThanOrEqual(1)
    expect(kpi(d, 'fees')).toBeGreaterThanOrEqual(p.release.feeKobo)
    expect(d.charts.map((c) => c.id)).toEqual(['signups', 'volume', 'projects'])
    expect(d.tables[0]!.rows.length).toBeGreaterThan(0)
    expect((await call('/api/dashboard')).status).toBe(401)
  })

  it('gives suppliers and professionals a simple summary', async () => {
    const supplier = await dashOf((await signUp({ role: 'market_place' })).accessToken)
    expect(supplier.kpis.map((k) => k.key)).toEqual(['wallet', 'unread'])
    const pro = await dashOf((await signUp({ role: 'professional' })).accessToken)
    expect(pro.kpis.map((k) => k.key)).toEqual(['projects', 'wallet', 'unread'])
  })
})

describe('the wallet statement', () => {
  it('lists money in and out as a spreadsheet the person can open', async () => {
    const p = await paidProject()
    const res = await rawGet('/api/reports/statement.csv', p.contractor.accessToken)
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toContain('text/csv')
    expect(res.headers.get('Content-Disposition')).toContain('attachment')
    expect(res.headers.get('Cache-Control')).toContain('no-store')

    const lines = (await res.text()).trim().split('\r\n')
    expect(lines[0]).toBe('Date,What,Project,Details,Money in (NGN),Money out (NGN)')
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('Milestone payment')
    expect(lines[1]).toContain('Dashboard Build')
    expect(lines[1]).toContain((p.release.paidKobo / 100).toFixed(2))
  })

  it('filters by date, rejects bad dates, and needs a login', async () => {
    const p = await paidProject()
    const future = await rawGet('/api/reports/statement.csv?from=2999-01-01', p.contractor.accessToken)
    expect((await future.text()).trim().split('\r\n')).toHaveLength(1) // only the header
    const today = new Date().toISOString().slice(0, 10)
    expect((await (await rawGet(`/api/reports/statement.csv?from=${today}&to=${today}`, p.contractor.accessToken)).text()).trim().split('\r\n')).toHaveLength(2)
    expect((await rawGet('/api/reports/statement.csv?from=yesterday', p.contractor.accessToken)).status).toBe(400)
    expect((await rawGet('/api/reports/statement.csv')).status).toBe(401)
  })

  it('shows a client their own top-ups and escrow deposits only', async () => {
    const p = await paidProject()
    const text = await (await rawGet('/api/reports/statement.csv', p.client.accessToken)).text()
    expect(text).toContain('Top-up')
    expect(text).toContain('Put into project escrow')
    expect(text).not.toContain('Milestone payment') // that went to the contractor's wallet
  })
})
