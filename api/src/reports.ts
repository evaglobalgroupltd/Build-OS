/* =============================================================================
 * api/src/reports.ts
 *
 * Dashboards and reports worked out from live data. Nothing here is stored: every figure is calculated from the
 * ledger, projects and milestones at the moment it is asked for, so it can never disagree with the real records.
 *
 *   GET /api/dashboard                       figures, charts and tables for the signed-in person's role
 *   GET /api/reports/statement.csv           my wallet activity as a spreadsheet (?from=YYYY-MM-DD&to=YYYY-MM-DD)
 *
 * The dashboard answer has one shape for every role (kpis, charts, tables), so one screen can draw all of them.
 * ========================================================================== */

import { Hono } from 'hono'
import { z } from 'zod'

import { requireAuth } from './auth'
import { all, first, parse, type AppEnv, type Ctx } from './lib'

export const reports = new Hono<AppEnv>()
reports.use('/dashboard', requireAuth)
reports.use('/reports/*', requireAuth)

type Format = 'kobo' | 'count' | 'percent'
interface Kpi {
  key: string
  label: string
  value: number
  format: Format
  hint?: string
  tone?: 'ink' | 'teal' | 'amber' | 'brick'
}
interface Chart {
  id: string
  title: string
  subtitle?: string
  kind: 'area' | 'bar'
  unit: Format
  series: { key: string; label: string }[]
  points: Record<string, string | number>[]
}
interface Table {
  id: string
  title: string
  columns: { key: string; label: string; format?: Format }[]
  rows: Record<string, string | number | null>[]
}
interface Dashboard {
  role: string
  title: string
  kpis: Kpi[]
  charts: Chart[]
  tables: Table[]
}

/* ------------------------------------------------------------------ helpers */

/** The last n calendar months (UTC) as "YYYY-MM", oldest first, including this one. */
export function lastMonths(n = 6, from = new Date()): string[] {
  const months: string[] = []
  for (let i = n - 1; i >= 0; i--) months.push(new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() - i, 1)).toISOString().slice(0, 7))
  return months
}
const monthLabel = (key: string) => new Date(`${key}-01T00:00:00Z`).toLocaleString('en-GB', { month: 'short', year: '2-digit', timeZone: 'UTC' })

/** Fills every month, so a month with nothing still shows as zero instead of disappearing. */
function monthlyPoints(months: string[], rows: { m: string; [k: string]: string | number }[], keys: string[]) {
  const byMonth = new Map(rows.map((r) => [r.m, r]))
  return months.map((m) => ({ label: monthLabel(m), ...Object.fromEntries(keys.map((k) => [k, Number(byMonth.get(m)?.[k] ?? 0)])) }))
}

const one = async (c: Ctx, sql: string, ...binds: unknown[]) => Number((await first<{ v: number | null }>(c.env.DB.prepare(sql).bind(...binds)))?.v ?? 0)
const percent = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0)
const sinceOf = (months: string[]) => `${months[0]}-01T00:00:00.000Z`

interface ProgressRow {
  id: string
  name: string
  status: string
  budget_kobo: number | null
  total: number
  done: number
  planned: number
  paid: number
}

/** Progress of each project in a list, worked out from its milestones. */
const progressOf = (c: Ctx, where: string, id: string) =>
  all<ProgressRow>(
    c.env.DB.prepare(
      `SELECT p.id, p.name, p.status, p.budget_kobo, COUNT(m.id) AS total,
              COALESCE(SUM(CASE WHEN m.status = 'approved' THEN 1 ELSE 0 END), 0) AS done,
              COALESCE(SUM(m.amount_kobo), 0) AS planned,
              COALESCE(SUM(CASE WHEN m.status = 'approved' THEN m.amount_kobo ELSE 0 END), 0) AS paid
         FROM projects p LEFT JOIN milestones m ON m.project_id = p.id WHERE ${where} GROUP BY p.id ORDER BY p.updated_at DESC LIMIT 25`,
    ).bind(id),
  )

const projectTable = (id: string, title: string, rows: ProgressRow[]): Table => ({
  id,
  title,
  columns: [
    { key: 'name', label: 'Project' },
    { key: 'progress', label: 'Progress', format: 'percent' },
    { key: 'paid', label: 'Paid out', format: 'kobo' },
    { key: 'planned', label: 'Planned', format: 'kobo' },
  ],
  rows: rows.map((r) => ({ projectId: r.id, name: r.name, progress: percent(r.done, r.total), paid: r.paid, planned: r.planned })),
})

const walletBalance = (c: Ctx, userId: string) => one(c, "SELECT balance_kobo AS v FROM ledger_accounts WHERE kind = 'user_wallet' AND owner_user_id = ?", userId)

/* ------------------------------------------------------------- per role */

async function clientDashboard(c: Ctx, userId: string, months: string[]): Promise<Dashboard> {
  const since = sinceOf(months)
  const escrowJoin = `FROM postings po JOIN journal_entries je ON je.id = po.entry_id JOIN ledger_accounts a ON a.id = po.account_id JOIN projects p ON p.id = a.project_id
                      WHERE a.kind = 'project_escrow' AND p.owner_id = ?`
  const [projects, escrow, deposited, released, refunded, wallet, awaiting, disputes, monthly, rows] = await Promise.all([
    one(c, "SELECT COUNT(*) AS v FROM projects WHERE owner_id = ? AND status NOT IN ('completed','cancelled')", userId),
    one(c, "SELECT COALESCE(SUM(a.balance_kobo), 0) AS v FROM ledger_accounts a JOIN projects p ON p.id = a.project_id WHERE a.kind = 'project_escrow' AND p.owner_id = ?", userId),
    one(c, `SELECT COALESCE(SUM(po.amount_kobo), 0) AS v ${escrowJoin} AND po.amount_kobo > 0`, userId),
    one(c, `SELECT COALESCE(SUM(-po.amount_kobo), 0) AS v ${escrowJoin} AND po.amount_kobo < 0 AND je.kind = 'milestone_release'`, userId),
    one(c, `SELECT COALESCE(SUM(-po.amount_kobo), 0) AS v ${escrowJoin} AND po.amount_kobo < 0 AND je.kind = 'escrow_refund'`, userId),
    walletBalance(c, userId),
    one(c, "SELECT COUNT(*) AS v FROM milestones m JOIN projects p ON p.id = m.project_id WHERE p.owner_id = ? AND m.status = 'under_review'", userId),
    one(c, "SELECT COUNT(*) AS v FROM disputes d JOIN projects p ON p.id = d.project_id WHERE p.owner_id = ? AND d.status = 'open'", userId),
    all<{ m: string; deposited: number; released: number }>(
      c.env.DB.prepare(
        `SELECT substr(po.created_at, 1, 7) AS m,
                SUM(CASE WHEN po.amount_kobo > 0 THEN po.amount_kobo ELSE 0 END) AS deposited,
                SUM(CASE WHEN po.amount_kobo < 0 AND je.kind = 'milestone_release' THEN -po.amount_kobo ELSE 0 END) AS released
           ${escrowJoin} AND po.created_at >= ? GROUP BY m`,
      ).bind(userId, since),
    ),
    progressOf(c, 'p.owner_id = ?', userId),
  ])
  const planned = rows.reduce((sum, r) => sum + r.planned, 0)
  return {
    role: 'client',
    title: 'Your projects at a glance',
    kpis: [
      { key: 'projects', label: 'Active projects', value: projects, format: 'count' },
      { key: 'escrow', label: 'Held in escrow', value: escrow, format: 'kobo', hint: 'Money set aside for the work', tone: 'teal' },
      { key: 'released', label: 'Paid out', value: released, format: 'kobo', hint: 'To contractors and material suppliers' },
      { key: 'deposited', label: 'Total put into escrow', value: deposited, format: 'kobo', hint: refunded > 0 ? `${(refunded / 100).toLocaleString('en-US')} naira refunded` : undefined },
      { key: 'wallet', label: 'Wallet balance', value: wallet, format: 'kobo' },
      { key: 'awaiting', label: 'Waiting for your approval', value: awaiting, format: 'count', tone: awaiting > 0 ? 'amber' : 'ink' },
      { key: 'disputes', label: 'Open disputes', value: disputes, format: 'count', tone: disputes > 0 ? 'brick' : 'ink' },
      { key: 'planned', label: 'Work planned', value: planned, format: 'kobo', hint: 'Across all milestones' },
    ],
    charts: [
      { id: 'escrow-flow', title: 'Money in and out of escrow', subtitle: 'Last 6 months', kind: 'area', unit: 'kobo', series: [{ key: 'deposited', label: 'Put in' }, { key: 'released', label: 'Paid out' }], points: monthlyPoints(months, monthly, ['deposited', 'released']) },
      { id: 'progress', title: 'Progress by project', kind: 'bar', unit: 'percent', series: [{ key: 'progress', label: 'Complete' }], points: rows.slice(0, 8).map((r) => ({ label: r.name.slice(0, 18), progress: percent(r.done, r.total) })) },
    ],
    tables: [projectTable('projects', 'Your projects', rows)],
  }
}

async function contractorDashboard(c: Ctx, userId: string, months: string[]): Promise<Dashboard> {
  const since = sinceOf(months)
  const walletJoin = `FROM postings po JOIN journal_entries je ON je.id = po.entry_id JOIN ledger_accounts a ON a.id = po.account_id
                      WHERE a.kind = 'user_wallet' AND a.owner_user_id = ? AND je.kind = 'milestone_release' AND po.amount_kobo > 0`
  const count = (status: string) => one(c, 'SELECT COUNT(*) AS v FROM milestones m JOIN projects p ON p.id = m.project_id WHERE p.contractor_id = ? AND m.status = ?', userId, status)
  const [projects, earned, withdrawn, wallet, inProgress, awaiting, fixes, bids, monthly, rows] = await Promise.all([
    one(c, "SELECT COUNT(*) AS v FROM projects WHERE contractor_id = ? AND status NOT IN ('completed','cancelled')", userId),
    one(c, `SELECT COALESCE(SUM(po.amount_kobo), 0) AS v ${walletJoin}`, userId),
    one(c, "SELECT COALESCE(SUM(amount_kobo), 0) AS v FROM payouts WHERE user_id = ? AND status = 'paid'", userId),
    walletBalance(c, userId),
    count('in_progress'),
    one(c, "SELECT COUNT(*) AS v FROM milestones m JOIN projects p ON p.id = m.project_id WHERE p.contractor_id = ? AND m.status IN ('submitted','under_review')", userId),
    count('rejected'),
    one(c, "SELECT COUNT(*) AS v FROM bids b JOIN tenders t ON t.id = b.tender_id WHERE b.contractor_id = ? AND b.status IN ('submitted','shortlisted') AND t.status = 'open'", userId),
    all<{ m: string; earned: number }>(c.env.DB.prepare(`SELECT substr(po.created_at, 1, 7) AS m, SUM(po.amount_kobo) AS earned ${walletJoin} AND po.created_at >= ? GROUP BY m`).bind(userId, since)),
    progressOf(c, 'p.contractor_id = ?', userId),
  ])
  return {
    role: 'contractor',
    title: 'Your work and earnings',
    kpis: [
      { key: 'projects', label: 'Active projects', value: projects, format: 'count' },
      { key: 'earned', label: 'Total earned', value: earned, format: 'kobo', hint: 'After platform fees', tone: 'teal' },
      { key: 'wallet', label: 'Wallet balance', value: wallet, format: 'kobo' },
      { key: 'withdrawn', label: 'Withdrawn to your bank', value: withdrawn, format: 'kobo' },
      { key: 'inProgress', label: 'Milestones in progress', value: inProgress, format: 'count' },
      { key: 'awaiting', label: 'Waiting to be approved', value: awaiting, format: 'count', tone: awaiting > 0 ? 'amber' : 'ink' },
      { key: 'fixes', label: 'Sent back to fix', value: fixes, format: 'count', tone: fixes > 0 ? 'brick' : 'ink' },
      { key: 'bids', label: 'Bids waiting for an answer', value: bids, format: 'count' },
    ],
    charts: [{ id: 'earnings', title: 'Earnings by month', subtitle: 'Last 6 months', kind: 'bar', unit: 'kobo', series: [{ key: 'earned', label: 'Earned' }], points: monthlyPoints(months, monthly, ['earned']) }],
    tables: [projectTable('projects', 'Your projects', rows)],
  }
}

async function managerDashboard(c: Ctx, userId: string): Promise<Dashboard> {
  const [projects, toVerify, evidence, approved, disputes, byStatus, rows] = await Promise.all([
    one(c, "SELECT COUNT(*) AS v FROM projects WHERE pm_id = ? AND status NOT IN ('completed','cancelled')", userId),
    one(c, "SELECT COUNT(*) AS v FROM milestones m JOIN projects p ON p.id = m.project_id WHERE p.pm_id = ? AND m.status = 'submitted'", userId),
    one(c, "SELECT COUNT(*) AS v FROM evidence e JOIN milestones m ON m.id = e.milestone_id JOIN projects p ON p.id = m.project_id WHERE p.pm_id = ? AND e.status = 'submitted' AND m.status = 'submitted'", userId),
    one(c, "SELECT COUNT(*) AS v FROM milestones m JOIN projects p ON p.id = m.project_id WHERE p.pm_id = ? AND m.status = 'approved'", userId),
    one(c, "SELECT COUNT(*) AS v FROM disputes d JOIN projects p ON p.id = d.project_id WHERE p.pm_id = ? AND d.status = 'open'", userId),
    all<{ status: string; n: number }>(c.env.DB.prepare('SELECT m.status AS status, COUNT(*) AS n FROM milestones m JOIN projects p ON p.id = m.project_id WHERE p.pm_id = ? GROUP BY m.status').bind(userId)),
    progressOf(c, 'p.pm_id = ?', userId),
  ])
  const order = ['pending', 'in_progress', 'submitted', 'under_review', 'approved', 'rejected', 'disputed']
  const label: Record<string, string> = { pending: 'Not started', in_progress: 'In progress', submitted: 'To verify', under_review: 'With client', approved: 'Approved', rejected: 'Sent back', disputed: 'Disputed' }
  const counts = new Map(byStatus.map((r) => [r.status, r.n]))
  return {
    role: 'project_manager',
    title: 'Projects you manage',
    kpis: [
      { key: 'projects', label: 'Projects managed', value: projects, format: 'count' },
      { key: 'toVerify', label: 'Milestones to verify', value: toVerify, format: 'count', tone: toVerify > 0 ? 'amber' : 'ink' },
      { key: 'evidence', label: 'Evidence to review', value: evidence, format: 'count' },
      { key: 'approved', label: 'Milestones completed', value: approved, format: 'count', tone: 'teal' },
      { key: 'disputes', label: 'Open disputes', value: disputes, format: 'count', tone: disputes > 0 ? 'brick' : 'ink' },
    ],
    charts: [{ id: 'status', title: 'Milestones by stage', kind: 'bar', unit: 'count', series: [{ key: 'count', label: 'Milestones' }], points: order.map((s) => ({ label: label[s]!, count: counts.get(s) ?? 0 })) }],
    tables: [projectTable('projects', 'Your projects', rows)],
  }
}

async function adminDashboard(c: Ctx, months: string[]): Promise<Dashboard> {
  const since = sinceOf(months)
  const day30 = new Date(Date.now() - 30 * 86_400_000).toISOString()
  const [users, newUsers, projects, activeProjects, escrow, wallets, fees, topups, paidOut, pendingPayouts, pendingVerification, disputes, tenders, signups, volume, created, byRole] = await Promise.all([
    one(c, "SELECT COUNT(*) AS v FROM users WHERE role != 'admin'"),
    one(c, "SELECT COUNT(*) AS v FROM users WHERE role != 'admin' AND created_at >= ?", day30),
    one(c, 'SELECT COUNT(*) AS v FROM projects'),
    one(c, "SELECT COUNT(*) AS v FROM projects WHERE status NOT IN ('completed','cancelled')"),
    one(c, "SELECT COALESCE(SUM(balance_kobo), 0) AS v FROM ledger_accounts WHERE kind = 'project_escrow'"),
    one(c, "SELECT COALESCE(SUM(balance_kobo), 0) AS v FROM ledger_accounts WHERE kind = 'user_wallet'"),
    one(c, "SELECT balance_kobo AS v FROM ledger_accounts WHERE id = 'sys-platform-fees'"),
    one(c, "SELECT COALESCE(SUM(amount_kobo), 0) AS v FROM payments WHERE status = 'succeeded' AND completed_at >= ?", day30),
    one(c, "SELECT COALESCE(SUM(amount_kobo), 0) AS v FROM payouts WHERE status = 'paid' AND completed_at >= ?", day30),
    one(c, "SELECT COUNT(*) AS v FROM payouts WHERE status = 'pending'"),
    one(c, "SELECT COUNT(*) AS v FROM users WHERE verification_status = 'pending' AND role != 'admin'"),
    one(c, "SELECT COUNT(*) AS v FROM disputes WHERE status = 'open'"),
    one(c, "SELECT COUNT(*) AS v FROM tenders WHERE status = 'open'"),
    all<{ m: string; users: number }>(c.env.DB.prepare("SELECT substr(created_at, 1, 7) AS m, COUNT(*) AS users FROM users WHERE role != 'admin' AND created_at >= ? GROUP BY m").bind(since)),
    all<{ m: string; volume: number }>(
      c.env.DB.prepare(
        `SELECT substr(po.created_at, 1, 7) AS m, SUM(po.amount_kobo) AS volume FROM postings po JOIN ledger_accounts a ON a.id = po.account_id
          WHERE a.kind = 'project_escrow' AND po.amount_kobo > 0 AND po.created_at >= ? GROUP BY m`,
      ).bind(since),
    ),
    all<{ m: string; projects: number }>(c.env.DB.prepare('SELECT substr(created_at, 1, 7) AS m, COUNT(*) AS projects FROM projects WHERE created_at >= ? GROUP BY m').bind(since)),
    all<{ role: string; n: number; verified: number }>(
      c.env.DB.prepare("SELECT role, COUNT(*) AS n, SUM(CASE WHEN verification_status = 'verified' THEN 1 ELSE 0 END) AS verified FROM users WHERE role != 'admin' GROUP BY role ORDER BY n DESC").bind(),
    ),
  ])
  const roleLabel: Record<string, string> = { client: 'Clients', diaspora_client: 'Diaspora clients', contractor: 'Contractors', market_place: 'Suppliers', project_manager: 'Project managers', professional: 'Professionals' }
  return {
    role: 'admin',
    title: 'The platform at a glance',
    kpis: [
      { key: 'users', label: 'People on the platform', value: users, format: 'count', hint: `${newUsers} joined in the last 30 days` },
      { key: 'projects', label: 'Projects', value: projects, format: 'count', hint: `${activeProjects} active` },
      { key: 'escrow', label: 'Held in escrow', value: escrow, format: 'kobo', tone: 'teal' },
      { key: 'wallets', label: 'In people\'s wallets', value: wallets, format: 'kobo' },
      { key: 'fees', label: 'Platform fees earned', value: fees, format: 'kobo', tone: 'teal' },
      { key: 'topups', label: 'Top-ups, last 30 days', value: topups, format: 'kobo' },
      { key: 'paidOut', label: 'Withdrawals paid, last 30 days', value: paidOut, format: 'kobo' },
      { key: 'pendingPayouts', label: 'Withdrawals waiting', value: pendingPayouts, format: 'count', tone: pendingPayouts > 0 ? 'amber' : 'ink' },
      { key: 'pendingVerification', label: 'Waiting for verification', value: pendingVerification, format: 'count', tone: pendingVerification > 0 ? 'amber' : 'ink' },
      { key: 'disputes', label: 'Open disputes', value: disputes, format: 'count', tone: disputes > 0 ? 'brick' : 'ink' },
      { key: 'tenders', label: 'Projects open for bids', value: tenders, format: 'count' },
    ],
    charts: [
      { id: 'signups', title: 'New people by month', subtitle: 'Last 6 months', kind: 'bar', unit: 'count', series: [{ key: 'users', label: 'New people' }], points: monthlyPoints(months, signups, ['users']) },
      { id: 'volume', title: 'Money put into escrow by month', subtitle: 'Last 6 months', kind: 'area', unit: 'kobo', series: [{ key: 'volume', label: 'Put into escrow' }], points: monthlyPoints(months, volume, ['volume']) },
      { id: 'projects', title: 'New projects by month', kind: 'bar', unit: 'count', series: [{ key: 'projects', label: 'New projects' }], points: monthlyPoints(months, created, ['projects']) },
    ],
    tables: [
      {
        id: 'roles',
        title: 'People by role',
        columns: [{ key: 'role', label: 'Role' }, { key: 'people', label: 'People', format: 'count' }, { key: 'verified', label: 'Verified', format: 'count' }],
        rows: byRole.map((r) => ({ role: roleLabel[r.role] ?? r.role, people: r.n, verified: r.verified })),
      },
    ],
  }
}

async function simpleDashboard(c: Ctx, userId: string, role: string): Promise<Dashboard> {
  const [member, wallet, unread] = await Promise.all([
    one(c, 'SELECT COUNT(*) AS v FROM project_members WHERE user_id = ?', userId),
    walletBalance(c, userId),
    one(c, 'SELECT COUNT(*) AS v FROM notifications WHERE user_id = ? AND read_at IS NULL', userId),
  ])
  return {
    role,
    title: 'Your account at a glance',
    kpis: [
      ...(role === 'professional' ? [{ key: 'projects', label: 'Projects you are on', value: member, format: 'count' as const }] : []),
      { key: 'wallet', label: 'Wallet balance', value: wallet, format: 'kobo' as const },
      { key: 'unread', label: 'Unread notifications', value: unread, format: 'count' as const, tone: unread > 0 ? ('amber' as const) : ('ink' as const) },
    ],
    charts: [],
    tables: [],
  }
}

reports.get('/dashboard', async (c) => {
  const user = c.get('user')
  const months = lastMonths(6)
  const dashboard =
    user.role === 'client' || user.role === 'diaspora_client'
      ? await clientDashboard(c, user.id, months)
      : user.role === 'contractor'
        ? await contractorDashboard(c, user.id, months)
        : user.role === 'project_manager'
          ? await managerDashboard(c, user.id)
          : user.role === 'admin'
            ? await adminDashboard(c, months)
            : await simpleDashboard(c, user.id, user.role)
  return c.json(dashboard)
})

/* ---------------------------------------------------------------- statement */

const statementQuery = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-01-31.').optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-01-31.').optional(),
})

const KIND_LABEL: Record<string, string> = {
  wallet_funding: 'Top-up',
  escrow_funding: 'Put into project escrow',
  milestone_release: 'Milestone payment',
  escrow_refund: 'Escrow refund',
  withdrawal: 'Withdrawal',
  withdrawal_reversal: 'Withdrawal returned',
}

/** A cell that can never be read as a spreadsheet formula, and is quoted when it needs to be. */
const csvCell = (value: string | number) => {
  let text = String(value)
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

reports.get('/reports/statement.csv', async (c) => {
  const user = c.get('user')
  const query = parse(statementQuery, c.req.query())
  const from = query.from ? `${query.from}T00:00:00.000Z` : '0000-01-01'
  const to = query.to ? `${query.to}T23:59:59.999Z` : '9999-12-31'

  const rows = await all<{ created_at: string; kind: string; description: string | null; amount_kobo: number; project_name: string | null }>(
    c.env.DB.prepare(
      `SELECT po.created_at, je.kind, je.description, po.amount_kobo, p.name AS project_name
         FROM postings po JOIN journal_entries je ON je.id = po.entry_id JOIN ledger_accounts a ON a.id = po.account_id LEFT JOIN projects p ON p.id = je.project_id
        WHERE a.kind = 'user_wallet' AND a.owner_user_id = ? AND po.created_at >= ? AND po.created_at <= ?
        ORDER BY po.created_at ASC, po.id ASC LIMIT 5000`,
    ).bind(user.id, from, to),
  )
  const lines = [['Date', 'What', 'Project', 'Details', 'Money in (NGN)', 'Money out (NGN)'].map(csvCell).join(',')]
  for (const r of rows) {
    const naira = (Math.abs(r.amount_kobo) / 100).toFixed(2)
    lines.push([r.created_at.slice(0, 19).replace('T', ' '), KIND_LABEL[r.kind] ?? r.kind, r.project_name ?? '', r.description ?? '', r.amount_kobo > 0 ? naira : '', r.amount_kobo < 0 ? naira : ''].map(csvCell).join(','))
  }
  return new Response(`${lines.join('\r\n')}\r\n`, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="build-os-statement.csv"',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
})
