import { env, exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'

import { call, makeAdmin, signUp } from './helpers'

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01])
const PDF = new TextEncoder().encode('%PDF-1.4 a tiny pretend document')

/** Fetches a file (binary), which the usual JSON helper cannot read. */
const rawGet = (path: string, token: string) =>
  (exports as unknown as { default: { fetch: (url: string, init?: RequestInit) => Promise<Response> } }).default.fetch(`http://api.test${path}`, {
    headers: { Authorization: `Bearer ${token}`, 'cf-connecting-ip': '10.0.0.1' },
  })

const upload = (token: string, docType: string, bytes: Uint8Array | string = JPEG, type = 'image/jpeg') =>
  call(`/api/verification/documents/${docType}`, { method: 'PUT', token, rawBody: bytes as unknown as string, headers: { 'Content-Type': type } })
const mine = async (token: string) => (await call('/api/verification', { token })).body
const submit = (token: string) => call('/api/verification/submit', { method: 'POST', token })
const decide = (adminToken: string, userId: string, body: unknown) => call(`/api/admin/verification/${userId}/decision`, { method: 'POST', token: adminToken, body })
const statusOf = async (token: string) => (await call('/api/me', { token })).body.user.verificationStatus as string

/** A client with the two documents everyone needs, ready to submit. */
async function ready(role = 'client') {
  const person = await signUp({ role })
  await upload(person.accessToken, 'national_id')
  await upload(person.accessToken, 'proof_of_address', PDF, 'application/pdf')
  if (role === 'contractor' || role === 'market_place') await upload(person.accessToken, 'business_registration', PDF, 'application/pdf')
  return person
}

describe('what each account must provide', () => {
  it('asks everyone for an ID and proof of address, businesses for a registration too', async () => {
    const client = await mine((await signUp({ role: 'client' })).accessToken)
    expect(client.status).toBe('unverified')
    expect(client.requirements.map((r: { key: string }) => r.key)).toEqual(['identity', 'address'])
    expect(client.canSubmit).toBe(false)
    expect(client.missing).toEqual(['identity', 'address'])

    const contractor = await mine((await signUp({ role: 'contractor' })).accessToken)
    expect(contractor.requirements.map((r: { key: string }) => r.key)).toEqual(['identity', 'address', 'business'])

    const professional = await mine((await signUp({ role: 'professional' })).accessToken)
    expect(professional.requirements.find((r: { key: string }) => r.key === 'license').required).toBe(false)
  })
})

describe('uploading and submitting documents', () => {
  it('lets a person upload, submit, and then locks their documents while they are reviewed', async () => {
    const person = await ready()
    const overview = await mine(person.accessToken)
    expect(overview.canSubmit).toBe(true)
    expect(overview.documents.map((d: { docType: string }) => d.docType).sort()).toEqual(['national_id', 'proof_of_address'])

    const sent = await submit(person.accessToken)
    expect(sent.status).toBe(200)
    expect(sent.body.status).toBe('pending')
    expect(await statusOf(person.accessToken)).toBe('pending')

    expect((await upload(person.accessToken, 'passport')).status).toBe(409) // under review
    expect((await submit(person.accessToken)).status).toBe(409)
    expect((await call('/api/verification/documents/national_id', { method: 'DELETE', token: person.accessToken })).status).toBe(409)
  })

  it('will not submit until everything required is there', async () => {
    const person = await signUp()
    await upload(person.accessToken, 'passport')
    const refused = await submit(person.accessToken)
    expect(refused.status).toBe(400)
    expect(refused.body.error.code).toBe('documents_missing')
    expect(refused.body.error.details.missing).toEqual(['address'])
    expect(await statusOf(person.accessToken)).toBe('unverified')
  })

  it('checks every file: type, contents, size, and whether the document is needed', async () => {
    const person = await signUp()
    expect((await upload(person.accessToken, 'national_id', 'just text', 'text/plain')).status).toBe(400)
    expect((await upload(person.accessToken, 'national_id', '<html>not an image</html>', 'image/jpeg')).status).toBe(400)
    expect((await upload(person.accessToken, 'national_id', new Uint8Array(0))).status).toBe(400)
    expect((await upload(person.accessToken, 'selfie')).status).toBe(400)
    expect((await upload(person.accessToken, 'business_registration', PDF, 'application/pdf')).status).toBe(400) // a client does not need one
    expect((await upload(person.accessToken, 'national_id')).status).toBe(200)
  })

  it('accepts a scanned document bigger than the usual request size, but not more than 10 MB', async () => {
    const person = await signUp()
    const scan = (megabytes: number) => {
      const bytes = new Uint8Array(megabytes * 1024 * 1024)
      bytes.set(JPEG)
      return bytes
    }
    expect((await upload(person.accessToken, 'national_id', scan(2))).status).toBe(200)
    const tooBig = await upload(person.accessToken, 'passport', scan(11))
    expect(tooBig.status).toBe(413)
  })

  it('lets a person replace or remove a document before submitting, and keeps files private', async () => {
    const person = await signUp()
    await upload(person.accessToken, 'national_id')
    await upload(person.accessToken, 'national_id', PDF, 'application/pdf') // replaces
    const documents = (await mine(person.accessToken)).documents
    expect(documents).toHaveLength(1)
    expect(documents[0].fileType).toBe('application/pdf')

    const file = await rawGet('/api/verification/documents/national_id/file', person.accessToken)
    expect(file.status).toBe(200)
    expect(file.headers.get('Cache-Control')).toContain('no-store')
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(PDF)

    const stranger = await signUp()
    expect((await call('/api/verification/documents/national_id/file', { token: stranger.accessToken })).status).toBe(404)
    expect((await call('/api/verification/documents/national_id/file')).status).toBe(401)

    expect((await call('/api/verification/documents/national_id', { method: 'DELETE', token: person.accessToken })).status).toBe(200)
    expect((await mine(person.accessToken)).documents).toHaveLength(0)
  })
})

describe('the admin queue and decisions', () => {
  it('shows pending people to admins only, with their documents, and logs every look at a document', async () => {
    const person = await ready()
    await submit(person.accessToken)
    const admin = await makeAdmin()

    const queue = await call('/api/admin/verification', { token: admin.accessToken })
    expect(queue.body.people.map((p: { id: string }) => p.id)).toContain(person.user.id)
    expect((await call('/api/admin/verification', { token: person.accessToken })).status).toBe(403)

    const detail = await call(`/api/admin/verification/${person.user.id}`, { token: admin.accessToken })
    expect(detail.body.person.email).toBe(person.email)
    expect(detail.body.documents).toHaveLength(2)

    expect((await rawGet(`/api/admin/verification/${person.user.id}/documents/national_id/file`, admin.accessToken)).status).toBe(200)
    expect((await call(`/api/admin/verification/${person.user.id}/documents/national_id/file`, { token: person.accessToken })).status).toBe(403)
    const trail = (await call('/api/admin/audit?action=verification.view_document', { token: admin.accessToken })).body.entries as { entityId: string }[]
    expect(trail.some((entry) => entry.entityId === person.user.id)).toBe(true)
  })

  it('approving verifies the person and tells them; it cannot be decided twice', async () => {
    const person = await ready()
    await submit(person.accessToken)
    const admin = await makeAdmin()
    expect((await decide(admin.accessToken, person.user.id, { decision: 'approve' })).status).toBe(200)
    expect(await statusOf(person.accessToken)).toBe('verified')
    expect(((await call('/api/notifications', { token: person.accessToken })).body.notifications as { title: string }[]).some((n) => n.title === 'You are verified')).toBe(true)
    expect((await decide(admin.accessToken, person.user.id, { decision: 'reject', note: 'Changed my mind' })).status).toBe(409)
    expect((await upload(person.accessToken, 'passport')).status).toBe(409) // verified accounts are locked
  })

  it('rejecting or asking for changes needs a reason, shows it to the person, and lets them send again', async () => {
    const person = await ready()
    await submit(person.accessToken)
    const admin = await makeAdmin()

    expect((await decide(admin.accessToken, person.user.id, { decision: 'reject' })).status).toBe(400)
    expect((await decide(admin.accessToken, person.user.id, { decision: 'reject', note: 'The ID photo is blurry.' })).status).toBe(200)
    expect(await statusOf(person.accessToken)).toBe('rejected')
    expect((await mine(person.accessToken)).note).toBe('The ID photo is blurry.')

    expect((await upload(person.accessToken, 'national_id')).status).toBe(200) // allowed again
    expect((await submit(person.accessToken)).status).toBe(200)
    expect((await decide(admin.accessToken, person.user.id, { decision: 'request_changes', note: 'Please add a newer utility bill.' })).status).toBe(200)
    expect(await statusOf(person.accessToken)).toBe('resubmission_required')
    expect((await submit(person.accessToken)).status).toBe(200)
    expect(await statusOf(person.accessToken)).toBe('pending')
  })

  it('decides exactly once when two admins act at the same moment', async () => {
    const person = await ready()
    await submit(person.accessToken)
    const [one, two] = [await makeAdmin(), await makeAdmin()]
    const results = await Promise.all([decide(one.accessToken, person.user.id, { decision: 'approve' }), decide(two.accessToken, person.user.id, { decision: 'reject', note: 'No thanks' })])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
  })
})

describe('withdrawing needs a verified account when WITHDRAW_REQUIRE_VERIFIED is on', () => {
  it('refuses until an admin approves the documents', async () => {
    const original = env.WITHDRAW_REQUIRE_VERIFIED
    env.WITHDRAW_REQUIRE_VERIFIED = 'true'
    try {
      const person = await ready('contractor')
      const attempt = () =>
        call('/api/wallet/withdraw', { method: 'POST', token: person.accessToken, body: { amountKobo: 100_000, bankName: 'GTBank', accountNumber: '0123456789', accountName: 'Test Person' } })
      expect((await attempt()).body.error.code).toBe('verification_required')

      await submit(person.accessToken)
      const admin = await makeAdmin()
      await decide(admin.accessToken, person.user.id, { decision: 'approve' })
      expect((await attempt()).body.error.code).not.toBe('verification_required') // now it only fails for the empty wallet
    } finally {
      env.WITHDRAW_REQUIRE_VERIFIED = original
    }
  })
})
