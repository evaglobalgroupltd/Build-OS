import { exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'

import { call, makeAdmin, makeUserWithRole, signUp } from './helpers'

const enc = new TextEncoder()
const PDF = (text = 'first') => enc.encode(`%PDF-1.4 ${text}`)
const OFFICE = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00, 0x08, 0x00])
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

const rawGet = (path: string, token: string) =>
  (exports as unknown as { default: { fetch: (url: string, init?: RequestInit) => Promise<Response> } }).default.fetch(`http://api.test${path}`, {
    headers: { Authorization: `Bearer ${token}`, 'cf-connecting-ip': '10.0.0.1' },
  })
const post = (path: string, token: string, body?: unknown) => call(path, { method: 'POST', token, body })
const idsOf = async (token: string, query = '') => ((await call(`/api/documents${query}`, { token })).body.documents as { id: string }[]).map((d) => d.id)
const noticesOf = async (token: string) => (await call('/api/notifications', { token })).body.notifications as { title: string }[]

async function team() {
  const admin = await makeAdmin()
  const client = await signUp({ role: 'client' })
  const contractor = await signUp({ role: 'contractor' })
  const pm = await makeUserWithRole(admin, 'project_manager')
  const projectId = (await post('/api/projects', client.accessToken, { name: 'Vault Test Build', budgetKobo: 1_000_000 })).body.project.id as string
  await call(`/api/projects/${projectId}/contractor`, { method: 'PUT', token: client.accessToken, body: { contractorId: contractor.user.id } })
  await call(`/api/projects/${projectId}/pm`, { method: 'PUT', token: admin.accessToken, body: { pmId: pm.id } })
  const upload = (token: string, query: string, bytes: Uint8Array = PDF(), type = 'application/pdf', pid = projectId) =>
    call(`/api/projects/${pid}/documents?${query}`, { method: 'POST', token, rawBody: bytes as unknown as string, headers: { 'Content-Type': type } })
  return { admin, client, contractor, pm, projectId, upload }
}

describe('uploading documents', () => {
  it('stores a document and shows it to the people it is meant for', async () => {
    const t = await team()
    const made = await t.upload(t.client.accessToken, 'title=Building%20contract&category=contracts&visibility=management&fileName=contract.pdf')
    expect(made.status).toBe(201)
    expect(made.body.document).toMatchObject({ title: 'Building contract', category: 'contracts', visibility: 'management', version: 1, fileName: 'contract.pdf', fileType: 'application/pdf', projectName: 'Vault Test Build' })
    const id = made.body.document.id as string

    for (const who of [t.client, t.pm, t.admin]) expect(await idsOf(who.accessToken)).toContain(id)
    expect(await idsOf(t.contractor.accessToken)).not.toContain(id) // management-only
    expect((await call(`/api/documents/${id}`, { token: t.contractor.accessToken })).status).toBe(404)
    expect((await call(`/api/documents/${id}`, { token: (await signUp()).accessToken })).status).toBe(404)
    expect((await call('/api/documents')).status).toBe(401)
  })

  it('lets a contractor upload for the team but not choose who sees it', async () => {
    const t = await team()
    const made = await t.upload(t.contractor.accessToken, 'title=Site%20photos&category=inspection&visibility=management')
    expect(made.body.document.visibility).toBe('team')
    expect(await idsOf(t.client.accessToken)).toContain(made.body.document.id)
    expect((await t.upload((await signUp()).accessToken, 'title=Sneaky')).status).toBe(404)
  })

  it('checks the file: type, contents, size and title', async () => {
    const t = await team()
    expect((await t.upload(t.client.accessToken, 'title=Notes', enc.encode('plain text'), 'text/plain')).status).toBe(400)
    expect((await t.upload(t.client.accessToken, 'title=Fake', enc.encode('<html>not a pdf</html>'))).status).toBe(400)
    expect((await t.upload(t.client.accessToken, 'title=Empty', new Uint8Array(0))).status).toBe(400)
    expect((await t.upload(t.client.accessToken, 'title=x')).status).toBe(400) // title too short
    expect((await t.upload(t.client.accessToken, 'category=contracts')).status).toBe(400) // no title
    expect((await t.upload(t.client.accessToken, 'title=Odd&category=nonsense')).status).toBe(400)
    expect((await t.upload(t.client.accessToken, 'title=Report', OFFICE, DOCX)).status).toBe(201) // a real Word file shape
    expect((await t.upload(t.client.accessToken, 'title=Fake%20Word', enc.encode('not a zip'), DOCX)).status).toBe(400)

    const big = new Uint8Array(16 * 1024 * 1024)
    big.set(PDF())
    expect((await t.upload(t.client.accessToken, 'title=Huge', big)).status).toBe(413)
  })
})

describe('versions and downloads', () => {
  it('keeps every version, serves the latest by default and any older one on request', async () => {
    const t = await team()
    const id = (await t.upload(t.client.accessToken, 'title=Floor%20plan&category=design', PDF('draft one'))).body.document.id as string
    const second = await call(`/api/documents/${id}/versions?note=${encodeURIComponent('Moved the kitchen')}`, {
      method: 'POST',
      token: t.contractor.accessToken,
      rawBody: PDF('draft two') as unknown as string,
      headers: { 'Content-Type': 'application/pdf' },
    })
    expect(second.status).toBe(201)
    expect(second.body.document.version).toBe(2)

    const detail = await call(`/api/documents/${id}`, { token: t.client.accessToken })
    expect(detail.body.versions.map((v: { version: number }) => v.version)).toEqual([2, 1])
    expect(detail.body.versions[0]).toMatchObject({ note: 'Moved the kitchen' })

    const latest = await rawGet(`/api/documents/${id}/file`, t.pm.accessToken)
    expect(latest.status).toBe(200)
    expect(latest.headers.get('Cache-Control')).toContain('no-store')
    expect(latest.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(new Uint8Array(await latest.arrayBuffer())).toEqual(PDF('draft two'))
    expect(new Uint8Array(await (await rawGet(`/api/documents/${id}/file?version=1`, t.pm.accessToken)).arrayBuffer())).toEqual(PDF('draft one'))
    expect((await rawGet(`/api/documents/${id}/file?version=9`, t.pm.accessToken)).status).toBe(404)
    expect((await rawGet(`/api/documents/${id}/file`, (await signUp()).accessToken)).status).toBe(404)
  })

  it('never gives two uploads the same version, or loses a file, when they arrive together', async () => {
    const t = await team()
    const id = (await t.upload(t.client.accessToken, 'title=Contract', PDF('v1'))).body.document.id as string
    const add = (text: string) => call(`/api/documents/${id}/versions`, { method: 'POST', token: t.client.accessToken, rawBody: PDF(text) as unknown as string, headers: { 'Content-Type': 'application/pdf' } })
    const results = await Promise.all([add('a'), add('b'), add('c')])

    // Each upload either becomes its own version or is told to try again. Nothing is ever duplicated or overwritten.
    expect(results.every((r) => r.status === 201 || r.status === 409)).toBe(true)
    const saved = results.filter((r) => r.status === 201).length
    expect(saved).toBeGreaterThanOrEqual(1)

    const detail = await call(`/api/documents/${id}`, { token: t.client.accessToken })
    const numbers = detail.body.versions.map((v: { version: number }) => v.version)
    expect(numbers).toEqual(Array.from({ length: saved + 1 }, (_, i) => saved + 1 - i)) // 1..n with no gaps and no repeats
    expect(detail.body.document.version).toBe(saved + 1)

    // Every saved version still has its own file.
    const texts = new Set<string>()
    for (let version = 2; version <= saved + 1; version++) {
      const file = await rawGet(`/api/documents/${id}/file?version=${version}`, t.client.accessToken)
      expect(file.status).toBe(200)
      texts.add(new TextDecoder().decode(await file.arrayBuffer()))
    }
    expect(texts.size).toBe(saved)
  })
})

describe('finding, changing and removing documents', () => {
  it('filters by category and search, treating symbols as plain text', async () => {
    const t = await team()
    const a = (await t.upload(t.client.accessToken, 'title=Roof%20design&category=design')).body.document.id as string
    const b = (await t.upload(t.client.accessToken, 'title=Insurance%20cover&category=insurance')).body.document.id as string
    expect(await idsOf(t.client.accessToken, '?category=design')).toContain(a)
    expect(await idsOf(t.client.accessToken, '?category=design')).not.toContain(b)
    expect(await idsOf(t.client.accessToken, '?q=cover')).toContain(b)
    expect(await idsOf(t.client.accessToken, '?q=100%25')).not.toContain(b)
    expect(await idsOf(t.client.accessToken, `?projectId=${t.projectId}&category=insurance`)).toEqual([b])
  })

  it('lets the uploader rename, but only the client or manager change who sees it', async () => {
    const t = await team()
    const id = (await t.upload(t.contractor.accessToken, 'title=Delivery%20note')).body.document.id as string
    const patch = (token: string, body: unknown) => call(`/api/documents/${id}`, { method: 'PATCH', token, body })

    expect((await patch(t.contractor.accessToken, { title: 'Delivery note, June' })).body.document.title).toBe('Delivery note, June')
    expect((await patch(t.contractor.accessToken, { visibility: 'management' })).status).toBe(403)
    expect((await patch(t.contractor.accessToken, {})).status).toBe(400)
    expect((await patch(t.client.accessToken, { visibility: 'management' })).body.document.visibility).toBe('management')
    expect((await call(`/api/documents/${id}`, { token: t.contractor.accessToken })).status).toBe(404) // no longer theirs to see
  })

  it('removes a document from view, only for the uploader, client, manager or admin', async () => {
    const t = await team()
    const mine = (await t.upload(t.contractor.accessToken, 'title=My%20photo')).body.document.id as string
    const theirs = (await t.upload(t.client.accessToken, 'title=Client%20paper')).body.document.id as string
    expect((await call(`/api/documents/${theirs}`, { method: 'DELETE', token: t.contractor.accessToken })).status).toBe(403)
    expect((await call(`/api/documents/${mine}`, { method: 'DELETE', token: t.contractor.accessToken })).status).toBe(200)
    expect(await idsOf(t.client.accessToken)).not.toContain(mine)
    expect((await call(`/api/documents/${mine}`, { token: t.client.accessToken })).status).toBe(404)
    expect((await call(`/api/documents/${theirs}`, { method: 'DELETE', token: t.pm.accessToken })).status).toBe(200)
  })
})

describe('telling the team', () => {
  it('notifies the others on the project, but only those who can see the document', async () => {
    const t = await team()
    await t.upload(t.client.accessToken, 'title=Shared%20drawing&visibility=team')
    await t.upload(t.client.accessToken, 'title=Private%20contract&visibility=management')
    const contractor = await noticesOf(t.contractor.accessToken)
    expect(contractor.some((n) => n.title === 'New document: Shared drawing')).toBe(true)
    expect(contractor.some((n) => n.title === 'New document: Private contract')).toBe(false)
    expect((await noticesOf(t.pm.accessToken)).some((n) => n.title === 'New document: Private contract')).toBe(true)
    expect((await noticesOf(t.client.accessToken)).some((n) => n.title.startsWith('New document'))).toBe(false) // the uploader
  })
})
