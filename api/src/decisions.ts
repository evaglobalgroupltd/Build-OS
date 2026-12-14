/* =============================================================================
 * api/src/decisions.ts
 *
 * GET /api/decisions  "What needs my attention?"  A to-do list worked out from live data, different for each person:
 *   a client sees milestones waiting for their approval and open disputes,
 *   a project manager sees work waiting to be verified,
 *   a contractor sees milestones that were sent back,
 *   an admin sees open disputes, documents to review and withdrawals to send.
 * Nothing is stored: it is always the current truth.
 * ========================================================================== */

import { Hono } from 'hono'

import { requireAuth } from './auth'
import { all, first, type AppEnv, type Ctx } from './lib'
import { naira } from './notifications'

export const decisions = new Hono<AppEnv>()
decisions.use('/decisions', requireAuth)

export interface Decision {
  id: string
  kind: 'review_bids' | 'approve_milestone' | 'verify_milestone' | 'fix_milestone' | 'dispute' | 'verification' | 'verification_queue' | 'payouts'
  title: string
  description: string
  priority: 'high' | 'normal'
  entityType: 'project' | 'dispute' | 'verification' | 'wallet' | 'tender'
  entityId: string | null
  createdAt: string
}

interface MilestoneTask {
  id: string
  title: string
  amount_kobo: number
  project_id: string
  project_name: string
  rejected_reason: string | null
  at: string
}

const milestonesWhere = (c: Ctx, where: string, id: string, status: string) =>
  all<MilestoneTask>(
    c.env.DB.prepare(
      `SELECT m.id, m.title, m.amount_kobo, m.rejected_reason, p.id AS project_id, p.name AS project_name, m.updated_at AS at
         FROM milestones m JOIN projects p ON p.id = m.project_id WHERE ${where} AND m.status = ? ORDER BY m.updated_at ASC LIMIT 50`,
    ).bind(id, status),
  )

decisions.get('/decisions', async (c) => {
  const user = c.get('user')
  const items: Decision[] = []

  // Bids waiting for me to compare (as the client who opened the project for bids).
  const tenders = await all<{ id: string; project_name: string; bids: number; at: string }>(
    c.env.DB.prepare(
      `SELECT t.id, p.name AS project_name, t.created_at AS at,
              (SELECT COUNT(*) FROM bids b WHERE b.tender_id = t.id AND b.status IN ('submitted','shortlisted')) AS bids
         FROM tenders t JOIN projects p ON p.id = t.project_id WHERE p.owner_id = ? AND t.status = 'open' ORDER BY t.created_at ASC LIMIT 50`,
    ).bind(user.id),
  )
  for (const t of tenders.filter((row) => row.bids > 0)) {
    items.push({ id: `bids:${t.id}`, kind: 'review_bids', title: `${t.bids} ${t.bids === 1 ? 'bid' : 'bids'} on ${t.project_name}`, description: 'Compare the offers, shortlist, and award the contract.', priority: 'normal', entityType: 'tender', entityId: t.id, createdAt: t.at })
  }

  // Work I have to approve (as the client who owns the project).
  for (const m of await milestonesWhere(c, 'p.owner_id = ?', user.id, 'under_review')) {
    items.push({ id: `approve:${m.id}`, kind: 'approve_milestone', title: `Approve: ${m.title}`, description: `${m.project_name}. Approving pays ${naira(m.amount_kobo)} from escrow.`, priority: 'high', entityType: 'project', entityId: m.project_id, createdAt: m.at })
  }
  // Work I have to check (as the project manager).
  for (const m of await milestonesWhere(c, 'p.pm_id = ?', user.id, 'submitted')) {
    items.push({ id: `verify:${m.id}`, kind: 'verify_milestone', title: `Verify: ${m.title}`, description: `${m.project_name}. The contractor has submitted evidence.`, priority: 'high', entityType: 'project', entityId: m.project_id, createdAt: m.at })
  }
  // Work that was sent back to me (as the contractor).
  for (const m of await milestonesWhere(c, 'p.contractor_id = ?', user.id, 'rejected')) {
    items.push({ id: `fix:${m.id}`, kind: 'fix_milestone', title: `Fix and resubmit: ${m.title}`, description: `${m.project_name}. ${m.rejected_reason ?? 'It was sent back.'}`, priority: 'high', entityType: 'project', entityId: m.project_id, createdAt: m.at })
  }

  // Open disputes: mine if I am on the project, all of them if I am an admin.
  const disputeRows = await all<{ id: string; milestone_title: string; project_name: string; created_at: string }>(
    c.env.DB.prepare(
      `SELECT d.id, m.title AS milestone_title, p.name AS project_name, d.created_at FROM disputes d
         JOIN projects p ON p.id = d.project_id JOIN milestones m ON m.id = d.milestone_id
        WHERE d.status = 'open' ${user.role === 'admin' ? '' : 'AND (p.owner_id = ? OR p.contractor_id = ? OR p.pm_id = ?)'} ORDER BY d.created_at ASC LIMIT 50`,
    ).bind(...(user.role === 'admin' ? [] : [user.id, user.id, user.id])),
  )
  for (const d of disputeRows) {
    items.push({
      id: `dispute:${d.id}`,
      kind: 'dispute',
      title: user.role === 'admin' ? `Decide the dispute: ${d.milestone_title}` : `Dispute open: ${d.milestone_title}`,
      description: user.role === 'admin' ? `${d.project_name}. Both sides are waiting for your decision.` : `${d.project_name}. Add your side of the story while an admin reviews it.`,
      priority: 'high',
      entityType: 'dispute',
      entityId: d.id,
      createdAt: d.created_at,
    })
  }

  if (user.role === 'admin') {
    const waiting = (await first<{ n: number }>(c.env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE verification_status = 'pending' AND role != 'admin'")))?.n ?? 0
    if (waiting > 0) {
      items.push({ id: 'verification-queue', kind: 'verification_queue', title: `${waiting} ${waiting === 1 ? 'person is' : 'people are'} waiting for verification`, description: 'Review their documents and approve or ask for changes.', priority: 'normal', entityType: 'verification', entityId: null, createdAt: new Date().toISOString() })
    }
    const payouts = await first<{ n: number; total: number }>(c.env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount_kobo), 0) AS total FROM payouts WHERE status = 'pending' AND transfer_reference IS NULL"))
    if (payouts && payouts.n > 0) {
      items.push({ id: 'payouts', kind: 'payouts', title: `${payouts.n} ${payouts.n === 1 ? 'withdrawal needs' : 'withdrawals need'} sending`, description: `${naira(payouts.total)} in total is waiting for your approval.`, priority: 'normal', entityType: 'wallet', entityId: null, createdAt: new Date().toISOString() })
    }
  } else {
    // Everyone else: finish verifying the account.
    const me = await first<{ verification_status: string }>(c.env.DB.prepare('SELECT verification_status FROM users WHERE id = ?').bind(user.id))
    if (me && ['unverified', 'rejected', 'resubmission_required'].includes(me.verification_status)) {
      items.push({
        id: 'verification',
        kind: 'verification',
        title: me.verification_status === 'unverified' ? 'Verify your account' : 'Update your verification documents',
        description: me.verification_status === 'unverified' ? 'Verified accounts can withdraw money and earn more trust.' : 'Our team asked for a change. Open this to see what is needed.',
        priority: me.verification_status === 'unverified' ? 'normal' : 'high',
        entityType: 'verification',
        entityId: null,
        createdAt: new Date().toISOString(),
      })
    }
  }

  items.sort((a, b) => (a.priority === b.priority ? a.createdAt.localeCompare(b.createdAt) : a.priority === 'high' ? -1 : 1))
  return c.json({ decisions: items.slice(0, 100), total: items.length })
})
