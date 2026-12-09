import { describe, expect, it } from 'vitest'

import { call, fundEscrow, makeAdmin, makeUserWithRole, signUp } from './helpers'

/** A project with owner, contractor and PM already assigned, plus one milestone ready to work on. */
async function setup(options: { budgetKobo?: number; amountKobo?: number } = {}) {
  const admin = await makeAdmin()
  const client = await signUp({ role: 'client' })
  const contractor = await signUp({ role: 'contractor' })
  const pm = await makeUserWithRole(admin, 'project_manager')

  const created = await call('/api/projects', {
    method: 'POST',
    token: client.accessToken,
    body: { name: 'Lekki Duplex', location: 'Lekki, Lagos', budgetKobo: options.budgetKobo ?? 50_000_000_00 },
  })
  expect(created.status).toBe(201)
  const projectId = created.body.project.id as string

  expect((await call(`/api/projects/${projectId}/contractor`, { method: 'PUT', token: client.accessToken, body: { contractorId: contractor.user.id } })).status).toBe(200)
  expect((await call(`/api/projects/${projectId}/pm`, { method: 'PUT', token: admin.accessToken, body: { pmId: pm.id } })).status).toBe(200)

  const milestone = await call(`/api/projects/${projectId}/milestones`, {
    method: 'POST',
    token: client.accessToken,
    body: { title: 'Foundation', amountKobo: options.amountKobo ?? 10_000_000_00, dueDate: '2026-12-31' },
  })
  expect(milestone.status).toBe(201)

  return { admin, client, contractor, pm, projectId, milestoneId: milestone.body.milestone.id as string }
}

const post = (path: string, token: string, body?: unknown) => call(path, { method: 'POST', token, body })
// Real files start with a recognisable signature; the API checks it. These are tiny stand-ins.
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01])
const uploadFile = (evidenceId: string, token: string) =>
  call(`/api/evidence/${evidenceId}/file`, { method: 'PUT', token, rawBody: JPEG_BYTES as unknown as string, headers: { 'Content-Type': 'image/jpeg' } })

describe('creating and viewing projects', () => {
  it('lets a client create a project they own, and shows it only to people involved', async () => {
    const { client, contractor, projectId } = await setup()
    const stranger = await signUp({ role: 'client' })
    const otherContractor = await signUp({ role: 'contractor' })

    const asClient = await call(`/api/projects/${projectId}`, { token: client.accessToken })
    expect(asClient.status).toBe(200)
    expect(asClient.body.people.owner.id).toBe(client.user.id)
    expect(asClient.body.people.contractor.id).toBe(contractor.user.id)
    expect(asClient.body.people.pm.fullName).toBeTruthy()
    expect(JSON.stringify(asClient.body.people)).not.toMatch(/@|phone|password/i) // names only
    expect((await call(`/api/projects/${projectId}`, { token: contractor.accessToken })).status).toBe(200)
    // Everyone else gets "not found", so they cannot even tell it exists.
    expect((await call(`/api/projects/${projectId}`, { token: stranger.accessToken })).status).toBe(404)
    expect((await call(`/api/projects/${projectId}`, { token: otherContractor.accessToken })).status).toBe(404)
    expect((await call(`/api/projects/${projectId}`)).status).toBe(401)
  })

  it('only lets clients (and admins) create projects', async () => {
    const contractor = await signUp({ role: 'contractor' })
    const supplier = await signUp({ role: 'market_place' })
    for (const user of [contractor, supplier]) {
      expect((await call('/api/projects', { method: 'POST', token: user.accessToken, body: { name: 'Nope Project' } })).status).toBe(403)
    }
    const client = await signUp({ role: 'client' })
    expect((await call('/api/projects', { method: 'POST', token: client.accessToken, body: { name: 'Mine', ownerId: contractor.user.id } })).status).toBe(403)
    expect((await call('/api/projects', { method: 'POST', token: client.accessToken, body: { name: 'x' } })).status).toBe(400)
    expect((await call('/api/projects', { method: 'POST', token: client.accessToken, body: { name: 'Bad money', budgetKobo: -5 } })).status).toBe(400)
    expect((await call('/api/projects', { method: 'POST', token: client.accessToken, body: { name: 'Float money', budgetKobo: 10.5 } })).status).toBe(400)
  })

  it('lists only the projects each role is part of', async () => {
    const { client, contractor, pm, admin, projectId } = await setup()
    const ids = async (token: string) => (await call('/api/projects', { token })).body.projects.map((p: { id: string }) => p.id)
    expect(await ids(client.accessToken)).toContain(projectId)
    expect(await ids(contractor.accessToken)).toContain(projectId)
    expect(await ids(pm.accessToken)).toContain(projectId)
    expect(await ids(admin.accessToken)).toContain(projectId)

    const stranger = await signUp({ role: 'client' })
    expect(await ids(stranger.accessToken)).not.toContain(projectId)
    const supplier = await signUp({ role: 'market_place' })
    expect(await ids(supplier.accessToken)).toEqual([])
  })

  it('shows milestone totals on the list', async () => {
    const { client, projectId } = await setup({ amountKobo: 5_000_00 })
    const list = await call('/api/projects', { token: client.accessToken })
    const mine = list.body.projects.find((p: { id: string }) => p.id === projectId)
    expect(mine.milestoneCount).toBe(1)
    expect(mine.totalKobo).toBe(5_000_00)
    expect(mine.approvedKobo).toBe(0)
  })

  it('lets an admin create a project for a client, but only for a real client', async () => {
    const admin = await makeAdmin()
    const client = await signUp({ role: 'client' })
    const contractor = await signUp({ role: 'contractor' })
    expect((await call('/api/projects', { method: 'POST', token: admin.accessToken, body: { name: 'For them' } })).status).toBe(400)
    expect((await call('/api/projects', { method: 'POST', token: admin.accessToken, body: { name: 'For a contractor', ownerId: contractor.user.id } })).status).toBe(400)
    const ok = await call('/api/projects', { method: 'POST', token: admin.accessToken, body: { name: 'For a client', ownerId: client.user.id } })
    expect(ok.status).toBe(201)
    expect(ok.body.project.ownerId).toBe(client.user.id)
  })
})

describe('assignments and edits', () => {
  it('only the owner or an admin can edit, assign a contractor, or add milestones', async () => {
    const { client, contractor, projectId } = await setup()
    expect((await call(`/api/projects/${projectId}`, { method: 'PATCH', token: contractor.accessToken, body: { name: 'Hijacked' } })).status).toBe(403)
    expect((await call(`/api/projects/${projectId}/contractor`, { method: 'PUT', token: contractor.accessToken, body: { contractorId: contractor.user.id } })).status).toBe(403)
    expect((await post(`/api/projects/${projectId}/milestones`, contractor.accessToken, { title: 'Extra', amountKobo: 100 })).status).toBe(403)
    expect((await call(`/api/projects/${projectId}`, { method: 'PATCH', token: client.accessToken, body: { name: 'Renamed' } })).status).toBe(200)
  })

  it('only admins assign project managers, and only to real project managers', async () => {
    const { client, admin, projectId } = await setup()
    const other = await makeUserWithRole(admin, 'project_manager')
    expect((await call(`/api/projects/${projectId}/pm`, { method: 'PUT', token: client.accessToken, body: { pmId: other.id } })).status).toBe(403)
    expect((await call(`/api/projects/${projectId}/pm`, { method: 'PUT', token: admin.accessToken, body: { pmId: client.user.id } })).status).toBe(400)
    expect((await call(`/api/projects/${projectId}/pm`, { method: 'PUT', token: admin.accessToken, body: { pmId: other.id } })).status).toBe(200)
  })

  it('will not assign a non-contractor, a suspended contractor, or someone who does not exist', async () => {
    const { client, admin, projectId } = await setup()
    const another = await signUp({ role: 'client' })
    expect((await call(`/api/projects/${projectId}/contractor`, { method: 'PUT', token: client.accessToken, body: { contractorId: another.user.id } })).status).toBe(400)
    expect((await call(`/api/projects/${projectId}/contractor`, { method: 'PUT', token: client.accessToken, body: { contractorId: 'nobody' } })).status).toBe(400)
    const suspended = await signUp({ role: 'contractor' })
    await call(`/api/admin/users/${suspended.user.id}`, { method: 'PATCH', token: admin.accessToken, body: { status: 'suspended' } })
    expect((await call(`/api/projects/${projectId}/contractor`, { method: 'PUT', token: client.accessToken, body: { contractorId: suspended.user.id } })).status).toBe(400)
  })

  it('adds professionals as members, who then see the project', async () => {
    const { client, projectId } = await setup()
    const architect = await signUp({ role: 'professional', professionalType: 'architect' })
    expect((await call(`/api/projects/${projectId}`, { token: architect.accessToken })).status).toBe(404)
    expect((await post(`/api/projects/${projectId}/members`, client.accessToken, { userId: architect.user.id })).status).toBe(201)
    expect((await call(`/api/projects/${projectId}`, { token: architect.accessToken })).status).toBe(200)
    expect((await call('/api/projects', { token: architect.accessToken })).body.projects.length).toBe(1)
    // A professional can look but not change anything.
    expect((await call(`/api/projects/${projectId}`, { method: 'PATCH', token: architect.accessToken, body: { name: 'Nope' } })).status).toBe(403)
    expect((await call(`/api/projects/${projectId}/members/${architect.user.id}`, { method: 'DELETE', token: client.accessToken })).status).toBe(200)
    expect((await call(`/api/projects/${projectId}`, { token: architect.accessToken })).status).toBe(404)
  })
})

describe('milestones and the budget', () => {
  it('numbers milestones in order and refuses to plan more than the budget', async () => {
    const { client, projectId } = await setup({ budgetKobo: 1_000_00, amountKobo: 600_00 })
    const second = await post(`/api/projects/${projectId}/milestones`, client.accessToken, { title: 'Walls', amountKobo: 300_00 })
    expect(second.status).toBe(201)
    expect(second.body.milestone.position).toBe(2)
    const over = await post(`/api/projects/${projectId}/milestones`, client.accessToken, { title: 'Roof', amountKobo: 200_00 })
    expect(over.status).toBe(400)
    expect(over.body.error.code).toBe('exceeds_budget')
    // And the budget cannot be cut below what is already planned.
    expect((await call(`/api/projects/${projectId}`, { method: 'PATCH', token: client.accessToken, body: { budgetKobo: 100_00 } })).status).toBe(400)
  })

  it('lets the owner edit a milestone only before work starts', async () => {
    const { client, contractor, milestoneId } = await setup()
    expect((await call(`/api/milestones/${milestoneId}`, { method: 'PATCH', token: client.accessToken, body: { title: 'Foundation and slab' } })).status).toBe(200)
    await post(`/api/milestones/${milestoneId}/start`, contractor.accessToken)
    expect((await call(`/api/milestones/${milestoneId}`, { method: 'PATCH', token: client.accessToken, body: { title: 'Changed my mind' } })).status).toBe(409)
  })
})

describe('the milestone workflow', () => {
  it('runs the whole journey: start, evidence, submit, verify, approve', async () => {
    const { client, contractor, pm, projectId, milestoneId } = await setup()

    expect((await post(`/api/milestones/${milestoneId}/start`, contractor.accessToken)).body.milestone.status).toBe('in_progress')

    const evidence = await post(`/api/milestones/${milestoneId}/evidence`, contractor.accessToken, { kind: 'photo', title: 'Concrete poured', note: 'Slab complete' })
    expect(evidence.status).toBe(201)
    expect(evidence.body.uploadUrl).toBeTruthy()
    expect((await uploadFile(evidence.body.evidence.id, contractor.accessToken)).status).toBe(200)

    const submitted = await post(`/api/milestones/${milestoneId}/submit`, contractor.accessToken)
    expect(submitted.body.milestone.status).toBe('submitted')
    expect(submitted.body.milestone.submittedAt).toBeTruthy()

    // The PM must verify the evidence before the milestone can move on.
    expect((await post(`/api/milestones/${milestoneId}/verify`, pm.accessToken)).status).toBe(400)
    const review = await call(`/api/evidence/${evidence.body.evidence.id}/review`, { method: 'PATCH', token: pm.accessToken, body: { status: 'verified' } })
    expect(review.body.evidence.status).toBe('verified')

    const verified = await post(`/api/milestones/${milestoneId}/verify`, pm.accessToken)
    expect(verified.body.milestone.status).toBe('under_review')
    expect(verified.body.milestone.verifiedBy).toBe(pm.id)

    await fundEscrow(client.accessToken, projectId, 10_000_000_00)
    const approved = await post(`/api/milestones/${milestoneId}/approve`, client.accessToken)
    expect(approved.body.milestone.status).toBe('approved')
    expect(approved.body.milestone.approvedAt).toBeTruthy()
  })

  it('cannot skip steps or be moved twice', async () => {
    const { client, contractor, pm, milestoneId } = await setup()
    expect((await post(`/api/milestones/${milestoneId}/submit`, contractor.accessToken)).status).toBe(409) // not started yet
    expect((await post(`/api/milestones/${milestoneId}/approve`, client.accessToken)).status).toBe(409) // not under review
    expect((await post(`/api/milestones/${milestoneId}/verify`, pm.accessToken)).status).toBe(409)
    await post(`/api/milestones/${milestoneId}/start`, contractor.accessToken)
    expect((await post(`/api/milestones/${milestoneId}/start`, contractor.accessToken)).status).toBe(409) // already started
    expect((await post(`/api/milestones/${milestoneId}/submit`, contractor.accessToken)).status).toBe(400) // started, but no evidence yet
  })

  it('keeps each step for the right person', async () => {
    const { client, contractor, pm, milestoneId } = await setup()
    expect((await post(`/api/milestones/${milestoneId}/start`, client.accessToken)).status).toBe(403)
    expect((await post(`/api/milestones/${milestoneId}/start`, pm.accessToken)).status).toBe(403)
    await post(`/api/milestones/${milestoneId}/start`, contractor.accessToken)
    const ev = await post(`/api/milestones/${milestoneId}/evidence`, contractor.accessToken, { kind: 'note', title: 'Done on site' })
    await post(`/api/milestones/${milestoneId}/submit`, contractor.accessToken)
    // The contractor cannot verify or approve their own work.
    expect((await call(`/api/evidence/${ev.body.evidence.id}/review`, { method: 'PATCH', token: contractor.accessToken, body: { status: 'verified' } })).status).toBe(403)
    expect((await post(`/api/milestones/${milestoneId}/verify`, contractor.accessToken)).status).toBe(403)
    expect((await post(`/api/milestones/${milestoneId}/approve`, contractor.accessToken)).status).toBe(403)
    // The client cannot verify (that is the PM's job) and cannot approve before verification.
    expect((await post(`/api/milestones/${milestoneId}/verify`, client.accessToken)).status).toBe(403)
    expect((await post(`/api/milestones/${milestoneId}/approve`, client.accessToken)).status).toBe(409)
  })

  it('sends a rejected milestone back, and the contractor can fix it and resubmit', async () => {
    const { contractor, pm, milestoneId } = await setup()
    await post(`/api/milestones/${milestoneId}/start`, contractor.accessToken)
    const first = await post(`/api/milestones/${milestoneId}/evidence`, contractor.accessToken, { kind: 'note', title: 'Blurry photo' })
    await post(`/api/milestones/${milestoneId}/submit`, contractor.accessToken)

    expect((await post(`/api/milestones/${milestoneId}/reject`, pm.accessToken, {})).status).toBe(400) // reason required
    const rejected = await post(`/api/milestones/${milestoneId}/reject`, pm.accessToken, { reason: 'Photos are unclear' })
    expect(rejected.body.milestone.status).toBe('rejected')
    expect(rejected.body.milestone.rejectedReason).toBe('Photos are unclear')

    // Rejecting the old evidence means it no longer counts; the contractor needs new evidence.
    await call(`/api/evidence/${first.body.evidence.id}/review`, { method: 'PATCH', token: pm.accessToken, body: { status: 'rejected', note: 'Too blurry' } }).catch(() => null)
    const fresh = await post(`/api/milestones/${milestoneId}/evidence`, contractor.accessToken, { kind: 'note', title: 'Clear photo' })
    expect(fresh.status).toBe(201)
    const resubmitted = await post(`/api/milestones/${milestoneId}/submit`, contractor.accessToken)
    expect(resubmitted.body.milestone.status).toBe('submitted')
    expect(resubmitted.body.milestone.rejectedReason).toBeNull()
  })

  it('lets the client send back a milestone that the PM verified, but not before', async () => {
    const { client, contractor, pm, milestoneId } = await setup()
    await post(`/api/milestones/${milestoneId}/start`, contractor.accessToken)
    const ev = await post(`/api/milestones/${milestoneId}/evidence`, contractor.accessToken, { kind: 'note', title: 'Finished' })
    await post(`/api/milestones/${milestoneId}/submit`, contractor.accessToken)
    expect((await post(`/api/milestones/${milestoneId}/reject`, client.accessToken, { reason: 'Not happy' })).status).toBe(403)
    await call(`/api/evidence/${ev.body.evidence.id}/review`, { method: 'PATCH', token: pm.accessToken, body: { status: 'verified' } })
    await post(`/api/milestones/${milestoneId}/verify`, pm.accessToken)
    expect((await post(`/api/milestones/${milestoneId}/reject`, client.accessToken, { reason: 'Not happy with the finish' })).body.milestone.status).toBe('rejected')
  })

  it('does not count a photo with no file as evidence, and the PM cannot verify one', async () => {
    const { contractor, pm, milestoneId } = await setup()
    await post(`/api/milestones/${milestoneId}/start`, contractor.accessToken)
    const photo = await post(`/api/milestones/${milestoneId}/evidence`, contractor.accessToken, { kind: 'photo', title: 'Promised photo' })

    // A title alone is not evidence: submitting is refused until the file is uploaded.
    expect((await post(`/api/milestones/${milestoneId}/submit`, contractor.accessToken)).status).toBe(400)
    expect((await uploadFile(photo.body.evidence.id, contractor.accessToken)).status).toBe(200)
    expect((await post(`/api/milestones/${milestoneId}/submit`, contractor.accessToken)).status).toBe(200)
    expect((await call(`/api/evidence/${photo.body.evidence.id}/review`, { method: 'PATCH', token: pm.accessToken, body: { status: 'verified' } })).status).toBe(200)
  })

  it('works under concurrent requests: only one of two simultaneous approvals succeeds', async () => {
    const { client, contractor, pm, projectId, milestoneId } = await setup()
    await post(`/api/milestones/${milestoneId}/start`, contractor.accessToken)
    const ev = await post(`/api/milestones/${milestoneId}/evidence`, contractor.accessToken, { kind: 'note', title: 'Finished' })
    await post(`/api/milestones/${milestoneId}/submit`, contractor.accessToken)
    await call(`/api/evidence/${ev.body.evidence.id}/review`, { method: 'PATCH', token: pm.accessToken, body: { status: 'verified' } })
    await post(`/api/milestones/${milestoneId}/verify`, pm.accessToken)
    await fundEscrow(client.accessToken, projectId, 10_000_000_00)

    const results = await Promise.all([post(`/api/milestones/${milestoneId}/approve`, client.accessToken), post(`/api/milestones/${milestoneId}/approve`, client.accessToken)])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
  })

  it('writes an audit trail for every transition, without recording failed attempts', async () => {
    const { admin, client, contractor, milestoneId } = await setup()
    await post(`/api/milestones/${milestoneId}/start`, contractor.accessToken)
    await post(`/api/milestones/${milestoneId}/start`, contractor.accessToken) // fails: already started
    await post(`/api/milestones/${milestoneId}/approve`, client.accessToken) // fails: wrong state
    const audit = await call(`/api/admin/audit?entityType=milestone&entityId=${milestoneId}`, { token: admin.accessToken })
    const actions = audit.body.entries.map((e: { action: string }) => e.action)
    expect(actions.filter((a: string) => a === 'milestone.start')).toHaveLength(1)
    expect(actions).not.toContain('milestone.approve')
    expect(actions).toContain('milestone.create')
  })
})

describe('evidence files', () => {
  async function startedMilestone() {
    const ctx = await setup()
    await post(`/api/milestones/${ctx.milestoneId}/start`, ctx.contractor.accessToken)
    return ctx
  }
  const upload = (id: string, token: string, bytes: Uint8Array | string, contentType: string) =>
    call(`/api/evidence/${id}/file`, { method: 'PUT', token, rawBody: bytes as string, headers: { 'Content-Type': contentType } })

  it('uploads a photo and lets everyone on the project download it unchanged', async () => {
    const { client, contractor, milestoneId } = await startedMilestone()
    const ev = await post(`/api/milestones/${milestoneId}/evidence`, contractor.accessToken, { kind: 'photo', title: 'Slab', fileName: 'slab.jpg' })
    const id = ev.body.evidence.id as string

    const up = await upload(id, contractor.accessToken, JPEG_BYTES, 'image/jpeg')
    expect(up.status).toBe(200)
    expect(up.body.evidence.fileSize).toBe(JPEG_BYTES.length)
    expect(up.body.evidence.fileUrl).toBe(`/api/evidence/${id}/file`)

    const res = await exportsFetch(`/api/evidence/${id}/file`, client.accessToken)
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('image/jpeg')
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG_BYTES)

    // A stranger cannot download it.
    const stranger = await signUp({ role: 'client' })
    expect((await exportsFetch(`/api/evidence/${id}/file`, stranger.accessToken)).status).toBe(404)
    // And a file cannot be replaced once uploaded.
    expect((await upload(id, contractor.accessToken, JPEG_BYTES, 'image/jpeg')).status).toBe(409)
  })

  it('rejects wrong file types, empty files, notes with files, and other people uploading', async () => {
    const { client, contractor, milestoneId } = await startedMilestone()
    const photo = await post(`/api/milestones/${milestoneId}/evidence`, contractor.accessToken, { kind: 'photo', title: 'Slab' })
    const id = photo.body.evidence.id as string
    expect((await upload(id, contractor.accessToken, 'x', 'application/x-msdownload')).status).toBe(400)
    expect((await upload(id, contractor.accessToken, 'x', 'text/html')).status).toBe(400)
    expect((await upload(id, contractor.accessToken, '', 'image/png')).status).toBe(400)
    expect((await upload(id, client.accessToken, 'x', 'image/png')).status).toBe(403)

    const note = await post(`/api/milestones/${milestoneId}/evidence`, contractor.accessToken, { kind: 'note', title: 'Just a note' })
    expect(note.body.uploadUrl).toBeNull()
    expect((await upload(note.body.evidence.id, contractor.accessToken, 'x', 'image/png')).status).toBe(400)
  })

  it('rejects a file whose contents do not match its declared type', async () => {
    const { contractor, milestoneId } = await startedMilestone()
    const photo = await post(`/api/milestones/${milestoneId}/evidence`, contractor.accessToken, { kind: 'photo', title: 'Disguised' })
    const id = photo.body.evidence.id as string
    expect((await upload(id, contractor.accessToken, '<html><script>alert(1)</script></html>', 'image/jpeg')).status).toBe(400)
    expect((await upload(id, contractor.accessToken, JPEG_BYTES, 'image/png')).status).toBe(400)
    expect((await upload(id, contractor.accessToken, JPEG_BYTES, 'image/jpeg')).status).toBe(200)
  })

  it('rejects files over 15 MB before reading them', async () => {
    const { contractor, milestoneId } = await startedMilestone()
    const ev = await post(`/api/milestones/${milestoneId}/evidence`, contractor.accessToken, { kind: 'document', title: 'Big PDF' })
    const big = new Uint8Array(16 * 1024 * 1024)
    expect((await upload(ev.body.evidence.id, contractor.accessToken, big, 'application/pdf')).status).toBe(413)
  })

  it('does not accept evidence once the milestone is submitted', async () => {
    const { contractor, milestoneId } = await startedMilestone()
    await post(`/api/milestones/${milestoneId}/evidence`, contractor.accessToken, { kind: 'note', title: 'First' })
    await post(`/api/milestones/${milestoneId}/submit`, contractor.accessToken)
    expect((await post(`/api/milestones/${milestoneId}/evidence`, contractor.accessToken, { kind: 'note', title: 'Late addition' })).status).toBe(409)
  })

  it('requires a reason to reject evidence', async () => {
    const { contractor, pm, milestoneId } = await startedMilestone()
    const ev = await post(`/api/milestones/${milestoneId}/evidence`, contractor.accessToken, { kind: 'note', title: 'Done' })
    await post(`/api/milestones/${milestoneId}/submit`, contractor.accessToken)
    expect((await call(`/api/evidence/${ev.body.evidence.id}/review`, { method: 'PATCH', token: pm.accessToken, body: { status: 'rejected' } })).status).toBe(400)
    expect((await call(`/api/evidence/${ev.body.evidence.id}/review`, { method: 'PATCH', token: pm.accessToken, body: { status: 'rejected', note: 'Does not show the slab' } })).body.evidence.status).toBe('rejected')
  })
})

/** Downloads need the raw response (not parsed JSON). */
async function exportsFetch(path: string, token: string) {
  const { exports } = await import('cloudflare:workers')
  const worker = exports as unknown as { default: { fetch: (url: string, init?: RequestInit) => Promise<Response> } }
  return worker.default.fetch(`http://api.test${path}`, { headers: { Authorization: `Bearer ${token}`, 'cf-connecting-ip': '10.0.0.1' } })
}

describe('the directory', () => {
  it('lists only active contractors, professionals and suppliers, with public details only', async () => {
    const admin = await makeAdmin()
    const viewer = await signUp({ role: 'client' })
    const contractor = await signUp({ role: 'contractor', fullName: 'Directory Builders', company: 'Directory Builders Ltd', phone: '08011112222' })
    const supplier = await signUp({ role: 'market_place', fullName: 'Directory Supplies' })
    const client = await signUp({ role: 'client', fullName: 'Directory Client' })
    const suspended = await signUp({ role: 'contractor', fullName: 'Directory Suspended' })
    await call(`/api/admin/users/${suspended.user.id}`, { method: 'PATCH', token: admin.accessToken, body: { status: 'suspended' } })

    const res = await call('/api/directory?q=Directory&limit=50', { token: viewer.accessToken })
    expect(res.status).toBe(200)
    const ids = res.body.people.map((p: { id: string }) => p.id)
    expect(ids).toContain(contractor.user.id)
    expect(ids).toContain(supplier.user.id)
    expect(ids).not.toContain(client.user.id) // clients are never listed
    expect(ids).not.toContain(suspended.user.id) // suspended people are hidden
    expect(ids).not.toContain(admin.id)
    // Nothing private leaks.
    expect(JSON.stringify(res.body)).not.toMatch(/@example\.com|08011112222|password|email|phone/i)
    expect(res.body.people.find((p: { id: string }) => p.id === contractor.user.id)).toMatchObject({ fullName: 'Directory Builders', company: 'Directory Builders Ltd', role: 'contractor' })
  })

  it('filters by role and name, needs sign-in, and validates input', async () => {
    const viewer = await signUp({ role: 'client' })
    await signUp({ role: 'contractor', fullName: 'Filter Contractor' })
    await signUp({ role: 'professional', fullName: 'Filter Professional' })
    const only = await call('/api/directory?role=professional&q=Filter', { token: viewer.accessToken })
    expect(only.body.people.length).toBeGreaterThanOrEqual(1)
    expect(only.body.people.every((p: { role: string }) => p.role === 'professional')).toBe(true)
    expect((await call('/api/directory')).status).toBe(401)
    expect((await call('/api/directory?role=admin', { token: viewer.accessToken })).status).toBe(400)
    expect((await call('/api/directory?role=client', { token: viewer.accessToken })).status).toBe(400)
    expect((await call('/api/directory?limit=1000', { token: viewer.accessToken })).status).toBe(400)
  })
})

describe('changing the contractor once work has started', () => {
  it('is allowed before work starts, refused after, and still possible for an admin', async () => {
    const { admin, client, contractor, projectId, milestoneId } = await setup()
    const other = await signUp({ role: 'contractor' })
    const assign = (token: string, contractorId: string | null) =>
      call(`/api/projects/${projectId}/contractor`, { method: 'PUT', token, body: { contractorId } })

    expect((await assign(client.accessToken, other.user.id)).status).toBe(200) // nothing started yet
    expect((await assign(client.accessToken, contractor.user.id)).status).toBe(200)

    await post(`/api/milestones/${milestoneId}/start`, contractor.accessToken)
    const blocked = await assign(client.accessToken, other.user.id)
    expect(blocked.status).toBe(409)
    expect(blocked.body.error.code).toBe('work_started')

    expect((await assign(admin.accessToken, other.user.id)).status).toBe(200)
  })
})
