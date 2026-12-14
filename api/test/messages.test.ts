import { describe, expect, it } from 'vitest'

import { call, makeAdmin, makeUserWithRole, signUp } from './helpers'

const post = (path: string, token: string, body?: unknown) => call(path, { method: 'POST', token, body })
const pause = (ms = 8) => new Promise((resolve) => setTimeout(resolve, ms))

interface Conv {
  id: string
  projectId: string
  kind: 'team' | 'direct'
  peer: { id: string; fullName: string } | null
  lastMessage: string | null
  unread: number
}
interface Msg {
  id: string
  senderId: string
  mine: boolean
  body: string
  createdAt: string
}

const listFor = async (token: string) => (await call('/api/conversations', { token })).body as { conversations: Conv[]; unreadTotal: number }
const threadOf = async (token: string, id: string, query = '') => (await call(`/api/conversations/${id}/messages${query}`, { token })).body as { messages: Msg[]; hasMore: boolean }
const send = (token: string, id: string, body: string) => post(`/api/conversations/${id}/messages`, token, { body })
const noticesOf = async (token: string) => (await call('/api/notifications', { token })).body.notifications as { type: string; title: string; entityType: string | null; entityId: string | null; read: boolean }[]

/** A client, contractor and project manager on one project. */
async function team() {
  const admin = await makeAdmin()
  const client = await signUp({ role: 'client' })
  const contractor = await signUp({ role: 'contractor' })
  const pm = await makeUserWithRole(admin, 'project_manager')
  const projectId = (await post('/api/projects', client.accessToken, { name: 'Chat Test Build', budgetKobo: 5_000_000 })).body.project.id as string
  await call(`/api/projects/${projectId}/contractor`, { method: 'PUT', token: client.accessToken, body: { contractorId: contractor.user.id } })
  await call(`/api/projects/${projectId}/pm`, { method: 'PUT', token: admin.accessToken, body: { pmId: pm.id } })
  return { admin, client, contractor, pm, projectId, teamId: `${projectId}:team` }
}

describe('who can see which conversations', () => {
  it('gives each team member the team channel and a private chat with each of the others', async () => {
    const t = await team()
    const mine = (await listFor(t.contractor.accessToken)).conversations.filter((c) => c.projectId === t.projectId)
    expect(mine.map((c) => c.kind).sort()).toEqual(['direct', 'direct', 'team'])
    expect(mine.filter((c) => c.peer).map((c) => c.peer!.id).sort()).toEqual([t.client.user.id, t.pm.id].sort())

    expect((await listFor((await signUp()).accessToken)).conversations).toHaveLength(0)
    expect((await listFor(t.admin.accessToken)).conversations.some((c) => c.projectId === t.projectId)).toBe(false) // admins are not in project chats
    expect((await call('/api/conversations')).status).toBe(401)
  })

  it('keeps strangers, and made-up conversations, out', async () => {
    const t = await team()
    const stranger = await signUp()
    expect((await call(`/api/conversations/${t.teamId}/messages`, { token: stranger.accessToken })).status).toBe(404)
    expect((await send(stranger.accessToken, t.teamId, 'Let me in')).status).toBe(404)
    expect((await send(t.contractor.accessToken, `${t.projectId}:${stranger.user.id}`, 'Hello stranger')).status).toBe(404) // not on the project
    expect((await send(t.contractor.accessToken, `${t.projectId}:${t.contractor.user.id}`, 'Talking to myself')).status).toBe(404)
    expect((await send(t.contractor.accessToken, 'nonsense', 'Hello')).status).toBe(404)
  })
})

describe('the team channel', () => {
  it('delivers a message to everyone else, counts it unread, and clears when read', async () => {
    const t = await team()
    expect((await send(t.contractor.accessToken, t.teamId, 'The slab is poured.')).status).toBe(201)

    const seen = await threadOf(t.client.accessToken, t.teamId)
    expect(seen.messages).toHaveLength(1)
    expect(seen.messages[0]).toMatchObject({ body: 'The slab is poured.', mine: false })
    expect((await threadOf(t.contractor.accessToken, t.teamId)).messages[0]!.mine).toBe(true)

    const conv = (await listFor(t.client.accessToken)).conversations.find((c) => c.id === t.teamId)!
    expect(conv).toMatchObject({ unread: 1, lastMessage: 'The slab is poured.' })
    expect((await listFor(t.contractor.accessToken)).conversations.find((c) => c.id === t.teamId)!.unread).toBe(0) // my own message

    const bell = (await noticesOf(t.pm.accessToken)).find((n) => n.entityId === t.teamId)!
    expect(bell).toMatchObject({ type: 'message', entityType: 'conversation', read: false })
    expect((await noticesOf(t.contractor.accessToken)).some((n) => n.entityId === t.teamId)).toBe(false)

    expect((await post(`/api/conversations/${t.teamId}/read`, t.client.accessToken)).status).toBe(200)
    expect((await listFor(t.client.accessToken)).conversations.find((c) => c.id === t.teamId)!.unread).toBe(0)
    expect((await noticesOf(t.client.accessToken)).find((n) => n.entityId === t.teamId)!.read).toBe(true)
  })

  it('rings one bell per conversation until it is read, then rings again', async () => {
    const t = await team()
    for (const text of ['one', 'two', 'three']) await send(t.contractor.accessToken, t.teamId, text)
    const countFor = async () => (await noticesOf(t.client.accessToken)).filter((n) => n.entityId === t.teamId && !n.read).length
    expect(await countFor()).toBe(1)
    expect((await listFor(t.client.accessToken)).conversations.find((c) => c.id === t.teamId)!.unread).toBe(3)

    await post(`/api/conversations/${t.teamId}/read`, t.client.accessToken)
    await pause()
    await send(t.contractor.accessToken, t.teamId, 'four')
    expect(await countFor()).toBe(1)
  })

  it('validates messages and closes the channel on a cancelled project', async () => {
    const t = await team()
    expect((await send(t.client.accessToken, t.teamId, '   ')).status).toBe(400)
    expect((await send(t.client.accessToken, t.teamId, 'x'.repeat(2001))).status).toBe(400)
    await call(`/api/projects/${t.projectId}`, { method: 'PATCH', token: t.client.accessToken, body: { status: 'cancelled' } })
    expect((await send(t.client.accessToken, t.teamId, 'Still there?')).status).toBe(403)
  })

  it('pages back through older messages', async () => {
    const t = await team()
    for (const text of ['m1', 'm2', 'm3', 'm4', 'm5']) {
      await send(t.client.accessToken, t.teamId, text)
      await pause()
    }
    const latest = await threadOf(t.contractor.accessToken, t.teamId, '?limit=2')
    expect(latest.messages.map((m) => m.body)).toEqual(['m4', 'm5'])
    expect(latest.hasMore).toBe(true)
    const older = await threadOf(t.contractor.accessToken, t.teamId, `?limit=2&before=${encodeURIComponent(latest.messages[0]!.createdAt)}`)
    expect(older.messages.map((m) => m.body)).toEqual(['m2', 'm3'])
  })
})

describe('private conversations', () => {
  it('are seen only by the two people in them', async () => {
    const t = await team()
    expect((await send(t.client.accessToken, `${t.projectId}:${t.contractor.user.id}`, 'Can we talk about the price?')).status).toBe(201)

    // The contractor reads it in their chat with the client.
    const theirChat = `${t.projectId}:${t.client.user.id}`
    expect((await threadOf(t.contractor.accessToken, theirChat)).messages.map((m) => m.body)).toEqual(['Can we talk about the price?'])
    expect((await listFor(t.contractor.accessToken)).conversations.find((c) => c.id === theirChat)!.unread).toBe(1)
    expect((await noticesOf(t.contractor.accessToken)).some((n) => n.entityId === theirChat && n.title.startsWith('New message from'))).toBe(true)

    // The project manager sees nothing of it, in the team channel or in their own chats.
    expect((await threadOf(t.pm.accessToken, t.teamId)).messages).toHaveLength(0)
    expect((await threadOf(t.pm.accessToken, `${t.projectId}:${t.contractor.user.id}`)).messages).toHaveLength(0)
    expect((await threadOf(t.pm.accessToken, `${t.projectId}:${t.client.user.id}`)).messages).toHaveLength(0)
    expect((await listFor(t.pm.accessToken)).unreadTotal).toBe(0)
  })
})
