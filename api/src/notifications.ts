/* =============================================================================
 * api/src/notifications.ts
 *
 * In-app notifications: "your milestone was approved", "money arrived", "a withdrawal was sent".
 *
 *   GET    /api/notifications               my notifications, newest first (?unread=true for only unread)
 *   GET    /api/notifications/unread-count  just the number, for the bell
 *   PATCH  /api/notifications/read-all      mark everything read
 *   PATCH  /api/notifications/:id/read      mark one read
 *   PATCH  /api/notifications/:id/unread    mark one unread
 *   DELETE /api/notifications/:id           dismiss one
 *
 * Other files call notify(...) AFTER their own work is saved. A notification problem is logged and never
 * stops the action that caused it: nobody should fail to get paid because a bell did not ring.
 * ========================================================================== */

import { Hono } from 'hono'
import { z } from 'zod'

import { requireAuth } from './auth'
import { all, first, newId, notFound, pageQuery, parse, type AppEnv, type Ctx } from './lib'

export type NotificationType = 'project_update' | 'milestone' | 'payment' | 'escrow' | 'approval' | 'dispute' | 'message' | 'system' | 'security'

export interface NotificationInput {
  type: NotificationType
  title: string
  body?: string
  /** What it is about, so the app can link to it: "project" opens that project, "wallet" opens the wallet. */
  entityType?: 'project' | 'wallet' | 'payout' | 'dispute' | 'verification' | 'conversation' | 'tender' | 'material_request'
  entityId?: string
}

/** ₦12,500 from kobo, for use in messages. */
export const naira = (kobo: number) => `₦${(kobo / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}`

/**
 * Sends one notification to each person in `recipients`. Empty entries and repeats are skipped, and so is the
 * person who caused the event (nobody needs a bell for their own click).
 */
export async function notify(c: Ctx, recipients: (string | null | undefined)[], input: NotificationInput): Promise<void> {
  try {
    const actorId = (c.get('user') as { id: string } | undefined)?.id
    const people = [...new Set(recipients.filter((id): id is string => Boolean(id) && id !== actorId))]
    if (people.length === 0) return
    await c.env.DB.batch(
      people.map((userId) =>
        c.env.DB.prepare('INSERT INTO notifications (id, user_id, type, title, body, entity_type, entity_id) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(
          newId(),
          userId,
          input.type,
          input.title.slice(0, 200),
          input.body?.slice(0, 1000) ?? null,
          input.entityType ?? null,
          input.entityId ?? null,
        ),
      ),
    )
  } catch (error) {
    console.error('Could not save a notification', String(error))
  }
}

interface NotificationRow {
  id: string
  user_id: string
  type: string
  title: string
  body: string | null
  entity_type: string | null
  entity_id: string | null
  read_at: string | null
  created_at: string
}

const payload = (row: NotificationRow) => ({
  id: row.id,
  type: row.type,
  title: row.title,
  body: row.body,
  entityType: row.entity_type,
  entityId: row.entity_id,
  read: Boolean(row.read_at),
  readAt: row.read_at,
  createdAt: row.created_at,
})

export const notifications = new Hono<AppEnv>()
notifications.use('/notifications', requireAuth)
notifications.use('/notifications/*', requireAuth)

const listQuery = pageQuery.extend({ unread: z.enum(['true', 'false']).optional() })

const unreadCount = async (c: Ctx, userId: string) =>
  (await first<{ n: number }>(c.env.DB.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL').bind(userId)))?.n ?? 0

notifications.get('/notifications', async (c) => {
  const user = c.get('user')
  const query = parse(listQuery, c.req.query())
  const rows = await all<NotificationRow>(
    c.env.DB.prepare(
      `SELECT * FROM notifications WHERE user_id = ?${query.unread === 'true' ? ' AND read_at IS NULL' : ''} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    ).bind(user.id, query.limit, query.offset),
  )
  return c.json({ notifications: rows.map(payload), unreadCount: await unreadCount(c, user.id), limit: query.limit, offset: query.offset })
})

notifications.get('/notifications/unread-count', async (c) => c.json({ count: await unreadCount(c, c.get('user').id) }))

notifications.patch('/notifications/read-all', async (c) => {
  const result = await c.env.DB.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL').bind(new Date().toISOString(), c.get('user').id).run()
  return c.json({ ok: true, updated: result.meta.changes })
})

async function setRead(c: Ctx, read: boolean) {
  const user = c.get('user')
  const id = c.req.param('id') ?? ''
  const result = await c.env.DB.prepare(
    read ? 'UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE id = ? AND user_id = ?' : 'UPDATE notifications SET read_at = NULL WHERE id = ? AND user_id = ?',
  )
    .bind(...(read ? [new Date().toISOString(), id, user.id] : [id, user.id]))
    .run()
  if (result.meta.changes === 0) throw notFound('That notification')
  const row = await first<NotificationRow>(c.env.DB.prepare('SELECT * FROM notifications WHERE id = ?').bind(id))
  return c.json({ notification: payload(row!), unreadCount: await unreadCount(c, user.id) })
}

notifications.patch('/notifications/:id/read', (c) => setRead(c, true))
notifications.patch('/notifications/:id/unread', (c) => setRead(c, false))

notifications.delete('/notifications/:id', async (c) => {
  const user = c.get('user')
  const result = await c.env.DB.prepare('DELETE FROM notifications WHERE id = ? AND user_id = ?').bind(c.req.param('id'), user.id).run()
  if (result.meta.changes === 0) throw notFound('That notification')
  return c.json({ ok: true, unreadCount: await unreadCount(c, user.id) })
})
