/* =============================================================================
 * api/src/messages.ts
 *
 * Project messages. Every project has a TEAM channel for its client, contractor and project manager, and a
 * private conversation between any two of them. Admins are not in these conversations (they use disputes).
 *
 *   GET  /api/conversations                         every conversation I can use, with unread counts
 *   GET  /api/conversations/:id/messages            the latest messages (?before=<time> for older ones)
 *   POST /api/conversations/:id/messages            send one
 *   POST /api/conversations/:id/read                mark it read
 *
 * A conversation id is  <projectId>:team  or  <projectId>:<otherPersonId>.
 * ========================================================================== */

import { Hono } from 'hono'
import { z } from 'zod'

import type { ProjectRow } from './access'
import { requireAuth } from './auth'
import { all, first, forbidden, jsonBody, newId, notFound, now, parse, type AppEnv, type Ctx } from './lib'
import { notify } from './notifications'

export const messages = new Hono<AppEnv>()
messages.use('/conversations', requireAuth)
messages.use('/conversations/*', requireAuth)

const teamOf = (project: ProjectRow) => [project.owner_id, project.contractor_id, project.pm_id].filter((id): id is string => Boolean(id))

interface Person {
  id: string
  full_name: string
  role: string
}

const peopleByIds = (c: Ctx, ids: string[]) =>
  ids.length === 0
    ? Promise.resolve([] as Person[])
    : all<Person>(c.env.DB.prepare('SELECT id, full_name, role FROM users WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids)))

/** The kind of conversation an id points to, after checking the signed-in person may use it. */
async function resolveConversation(c: Ctx, id: string) {
  const user = c.get('user')
  const [projectId, peerPart = ''] = id.split(':')
  if (!projectId || !peerPart) throw notFound('That conversation')
  const project = await first<ProjectRow>(c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId))
  const team = project ? teamOf(project) : []
  if (!project || !team.includes(user.id)) throw notFound('That conversation')

  if (peerPart === 'team') return { project, team, peerId: null as string | null, user }
  if (peerPart === user.id || !team.includes(peerPart)) throw notFound('That conversation')
  return { project, team, peerId: peerPart as string | null, user }
}

/* ------------------------------------------------------------ the list */

messages.get('/conversations', async (c) => {
  const user = c.get('user')
  const projects = await all<ProjectRow>(
    c.env.DB.prepare('SELECT * FROM projects WHERE owner_id = ? OR contractor_id = ? OR pm_id = ? ORDER BY updated_at DESC LIMIT 100').bind(user.id, user.id, user.id),
  )
  if (projects.length === 0) return c.json({ conversations: [], unreadTotal: 0 })

  const projectIds = JSON.stringify(projects.map((p) => p.id))
  const people = new Map((await peopleByIds(c, [...new Set(projects.flatMap(teamOf))])).map((p) => [p.id, p]))

  // The newest message in each conversation. The "peer" is the team channel ('') or the other person in a private chat.
  const peerExpr = "CASE WHEN m.recipient_id IS NULL THEN '' WHEN m.sender_id = ? THEN m.recipient_id ELSE m.sender_id END"
  const heads = await all<{ project_id: string; peer: string; body: string; created_at: string; sender_id: string }>(
    c.env.DB.prepare(
      `SELECT project_id, peer, body, created_at, sender_id FROM (
         SELECT m.project_id, m.body, m.created_at, m.sender_id, ${peerExpr} AS peer,
                ROW_NUMBER() OVER (PARTITION BY m.project_id, ${peerExpr} ORDER BY m.created_at DESC, m.id DESC) AS rn
           FROM messages m
          WHERE m.project_id IN (SELECT value FROM json_each(?)) AND (m.recipient_id IS NULL OR m.sender_id = ? OR m.recipient_id = ?)
       ) WHERE rn = 1`,
    ).bind(user.id, user.id, projectIds, user.id, user.id),
  )
  const unread = await all<{ project_id: string; peer: string; n: number }>(
    c.env.DB.prepare(
      `SELECT m.project_id, (CASE WHEN m.recipient_id IS NULL THEN '' ELSE m.sender_id END) AS peer, COUNT(*) AS n
         FROM messages m
         LEFT JOIN conversation_reads r ON r.user_id = ? AND r.project_id = m.project_id AND r.peer = (CASE WHEN m.recipient_id IS NULL THEN '' ELSE m.sender_id END)
        WHERE m.project_id IN (SELECT value FROM json_each(?)) AND m.sender_id != ? AND (m.recipient_id IS NULL OR m.recipient_id = ?)
          AND m.created_at > COALESCE(r.last_read_at, '')
        GROUP BY m.project_id, peer`,
    ).bind(user.id, projectIds, user.id, user.id),
  )
  const headOf = new Map(heads.map((h) => [`${h.project_id}:${h.peer}`, h]))
  const unreadOf = new Map(unread.map((u) => [`${u.project_id}:${u.peer}`, u.n]))

  const conversations = projects.flatMap((project) => {
    const team = teamOf(project)
    const make = (peerId: string) => {
      const head = headOf.get(`${project.id}:${peerId}`)
      const peer = peerId ? people.get(peerId) : undefined
      return {
        id: `${project.id}:${peerId || 'team'}`,
        projectId: project.id,
        projectName: project.name,
        kind: peerId ? ('direct' as const) : ('team' as const),
        peer: peer ? { id: peer.id, fullName: peer.full_name, role: peer.role } : null,
        memberCount: peerId ? 2 : team.length,
        lastMessage: head?.body ?? null,
        lastAt: head?.created_at ?? null,
        lastSenderId: head?.sender_id ?? null,
        unread: unreadOf.get(`${project.id}:${peerId}`) ?? 0,
      }
    }
    return [make(''), ...team.filter((id) => id !== user.id).map(make)]
  })
  conversations.sort((a, b) => (b.lastAt ?? '').localeCompare(a.lastAt ?? ''))
  return c.json({ conversations, unreadTotal: conversations.reduce((sum, conv) => sum + conv.unread, 0) })
})

/* --------------------------------------------------------- the messages */

const pageSchema = z.object({ before: z.string().max(40).optional(), limit: z.coerce.number().int().min(1).max(100).default(50) })

const WHERE_TEAM = 'm.project_id = ? AND m.recipient_id IS NULL'
const WHERE_DIRECT = 'm.project_id = ? AND ((m.sender_id = ? AND m.recipient_id = ?) OR (m.sender_id = ? AND m.recipient_id = ?))'

messages.get('/conversations/:id/messages', async (c) => {
  const { project, peerId, user } = await resolveConversation(c, c.req.param('id'))
  const query = parse(pageSchema, c.req.query())
  const rows = await all<{ id: string; sender_id: string; sender_name: string; body: string; created_at: string }>(
    c.env.DB.prepare(
      `SELECT m.id, m.sender_id, u.full_name AS sender_name, m.body, m.created_at FROM messages m JOIN users u ON u.id = m.sender_id
        WHERE ${peerId ? WHERE_DIRECT : WHERE_TEAM}${query.before ? ' AND m.created_at < ?' : ''} ORDER BY m.created_at DESC, m.id DESC LIMIT ?`,
    ).bind(...(peerId ? [project.id, user.id, peerId, peerId, user.id] : [project.id]), ...(query.before ? [query.before] : []), query.limit),
  )
  return c.json({
    messages: rows.reverse().map((m) => ({ id: m.id, senderId: m.sender_id, senderName: m.sender_name, mine: m.sender_id === user.id, body: m.body, createdAt: m.created_at })),
    hasMore: rows.length === query.limit,
  })
})

messages.post('/conversations/:id/messages', async (c) => {
  const { project, team, peerId, user } = await resolveConversation(c, c.req.param('id'))
  if (project.status === 'cancelled') throw forbidden('This project is cancelled, so its messages are closed.')
  const { body } = parse(z.object({ body: z.string().trim().min(1, 'Write a message.').max(2000) }), await jsonBody(c))

  const id = newId()
  const stamp = now()
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO messages (id, project_id, sender_id, recipient_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind(id, project.id, user.id, peerId, body, stamp),
    // Sending a message means you have read everything up to now.
    c.env.DB.prepare(
      `INSERT INTO conversation_reads (user_id, project_id, peer, last_read_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, project_id, peer) DO UPDATE SET last_read_at = excluded.last_read_at`,
    ).bind(user.id, project.id, peerId ?? '', stamp),
  ])

  // One bell per conversation until it is read, not one per message.
  const conversationId = `${project.id}:${peerId ? user.id : 'team'}` // what the OTHER person calls it
  const recipients = (peerId ? [peerId] : team).filter((p) => p !== user.id)
  const already = new Set(
    (
      await all<{ user_id: string }>(
        c.env.DB.prepare("SELECT DISTINCT user_id FROM notifications WHERE entity_type = 'conversation' AND entity_id = ? AND read_at IS NULL AND user_id IN (SELECT value FROM json_each(?))").bind(
          conversationId,
          JSON.stringify(recipients),
        ),
      )
    ).map((r) => r.user_id),
  )
  // The team channel is a single shared id for everyone; direct chats are named after the sender.
  await notify(
    c,
    recipients.filter((p) => !already.has(p)),
    {
      type: 'message',
      title: peerId ? `New message from ${user.fullName}` : `New message in ${project.name}`,
      body: body.slice(0, 140),
      entityType: 'conversation',
      entityId: conversationId,
    },
  )

  return c.json({ message: { id, senderId: user.id, senderName: user.fullName, mine: true, body, createdAt: stamp } }, 201)
})

messages.post('/conversations/:id/read', async (c) => {
  const { project, peerId, user } = await resolveConversation(c, c.req.param('id'))
  await c.env.DB.prepare(
    `INSERT INTO conversation_reads (user_id, project_id, peer, last_read_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, project_id, peer) DO UPDATE SET last_read_at = excluded.last_read_at`,
  )
    .bind(user.id, project.id, peerId ?? '', now())
    .run()
  // The matching bell is read too.
  await c.env.DB.prepare("UPDATE notifications SET read_at = ? WHERE user_id = ? AND entity_type = 'conversation' AND entity_id = ? AND read_at IS NULL")
    .bind(now(), user.id, `${project.id}:${peerId ?? 'team'}`)
    .run()
  return c.json({ ok: true })
})
