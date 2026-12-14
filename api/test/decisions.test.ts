import { describe, expect, it } from 'vitest'

import { call, fundEscrow, makeAdmin, makeUserWithRole, signUp } from './helpers'

const NAIRA = 100
const post = (path: string, token: string, body?: unknown) => call(path, { method: 'POST', token, body })
interface Item {
  id: string
  kind: string
  title: string
  priority: string
  entityType: string
  entityId: string | null
}
const todo = async (token: string) => (await call('/api/decisions', { token })).body.decisions as Item[]

async function project() {
  const admin = await makeAdmin()
  const client = await signUp({ role: 'client' })
  const contractor = await signUp({ role: 'contractor' })
  const pm = await makeUserWithRole(admin, 'project_manager')
  const projectId = (await post('/api/projects', client.accessToken, { name: 'To-do Build', budgetKobo: 400_000 * NAIRA })).body.project.id as string
  await call(`/api/projects/${projectId}/contractor`, { method: 'PUT', token: client.accessToken, body: { contractorId: contractor.user.id } })
  await call(`/api/projects/${projectId}/pm`, { method: 'PUT', token: admin.accessToken, body: { pmId: pm.id } })
  const milestoneId = (await post(`/api/projects/${projectId}/milestones`, client.accessToken, { title: 'Plastering', amountKobo: 50_000 * NAIRA })).body.milestone.id as string
  await fundEscrow(client.accessToken, projectId, 50_000 * NAIRA)
  await post(`/api/milestones/${milestoneId}/start`, contractor.accessToken)
  const evidence = await post(`/api/milestones/${milestoneId}/evidence`, contractor.accessToken, { kind: 'note', title: 'Done' })
  return { admin, client, contractor, pm, projectId, milestoneId, evidenceId: evidence.body.evidence.id as string }
}

describe('what needs my attention', () => {
  it('follows a milestone round: the PM verifies, the client approves, the contractor fixes if it is sent back', async () => {
    const p = await project()
    await post(`/api/milestones/${p.milestoneId}/submit`, p.contractor.accessToken)

    const forPm = (await todo(p.pm.accessToken)).find((i) => i.id === `verify:${p.milestoneId}`)!
    expect(forPm).toMatchObject({ kind: 'verify_milestone', priority: 'high', entityType: 'project', entityId: p.projectId })
    expect((await todo(p.client.accessToken)).some((i) => i.kind === 'approve_milestone')).toBe(false) // not yet

    await call(`/api/evidence/${p.evidenceId}/review`, { method: 'PATCH', token: p.pm.accessToken, body: { status: 'verified' } })
    await post(`/api/milestones/${p.milestoneId}/verify`, p.pm.accessToken)
    expect((await todo(p.pm.accessToken)).some((i) => i.id === `verify:${p.milestoneId}`)).toBe(false) // done
    const forClient = (await todo(p.client.accessToken)).find((i) => i.id === `approve:${p.milestoneId}`)!
    expect(forClient.title).toBe('Approve: Plastering')

    await post(`/api/milestones/${p.milestoneId}/reject`, p.client.accessToken, { reason: 'The corners are uneven.' })
    expect((await todo(p.client.accessToken)).some((i) => i.id === `approve:${p.milestoneId}`)).toBe(false)
    const forContractor = (await todo(p.contractor.accessToken)).find((i) => i.id === `fix:${p.milestoneId}`)!
    expect(forContractor).toMatchObject({ kind: 'fix_milestone', priority: 'high' })
  })

  it('shows open disputes to the people involved and to admins, until they are decided', async () => {
    const p = await project()
    await post(`/api/milestones/${p.milestoneId}/submit`, p.contractor.accessToken)
    const dispute = (await post(`/api/milestones/${p.milestoneId}/disputes`, p.client.accessToken, { reason: 'The work is not what we agreed.' })).body.dispute.id as string

    for (const who of [p.client, p.contractor, p.pm]) expect((await todo(who.accessToken)).some((i) => i.id === `dispute:${dispute}`)).toBe(true)
    const forAdmin = (await todo(p.admin.accessToken)).find((i) => i.id === `dispute:${dispute}`)!
    expect(forAdmin.title).toBe('Decide the dispute: Plastering')
    expect((await todo((await signUp()).accessToken)).some((i) => i.id === `dispute:${dispute}`)).toBe(false)

    await post(`/api/disputes/${dispute}/resolve`, p.admin.accessToken, { outcome: 'dismiss', note: 'No grounds.' })
    expect((await todo(p.admin.accessToken)).some((i) => i.id === `dispute:${dispute}`)).toBe(false)
  })

  it('asks people to verify their account, and tells admins about waiting documents and withdrawals', async () => {
    const person = await signUp({ role: 'client' })
    expect((await todo(person.accessToken)).find((i) => i.kind === 'verification')).toMatchObject({ entityType: 'verification', priority: 'normal' })

    // A person with documents waiting shows up for the admin.
    const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01])
    for (const doc of ['national_id', 'proof_of_address']) {
      await call(`/api/verification/documents/${doc}`, { method: 'PUT', token: person.accessToken, rawBody: JPEG as unknown as string, headers: { 'Content-Type': 'image/jpeg' } })
    }
    await post('/api/verification/submit', person.accessToken)
    const admin = await makeAdmin()
    expect((await todo(admin.accessToken)).some((i) => i.kind === 'verification_queue')).toBe(true)
    expect((await todo(admin.accessToken)).some((i) => i.kind === 'verification')).toBe(false) // admins do not verify themselves
    expect((await call('/api/decisions')).status).toBe(401)
  })
})
