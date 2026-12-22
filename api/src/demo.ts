/* =============================================================================
 * api/src/demo.ts
 *
 * One-click demo data for TEST copies of the platform, so a tester can start exploring straight away instead of
 * creating accounts and projects by hand.
 *
 *   POST /api/admin/demo-data   admin only. Refused outright when ENVIRONMENT is "production".
 *
 * It creates four demo accounts (client, contractor, project manager, supplier), a project with milestones that is
 * ready to work on, a second project already open for bids, and a material request for the supplier to quote on.
 * Money is deliberately NOT added: testers add it with the test payment button, which tests that flow too.
 * Running it again is safe: nothing is duplicated, and the demo accounts get a fresh password.
 * ========================================================================== */

import { Hono } from 'hono'

import { requireAuth, requireRole } from './auth'
import { auditStmt, first, forbidden, hashPassword, newId, now, type AppEnv, type Ctx } from './lib'

export const demo = new Hono<AppEnv>()

const DEMO_ACCOUNTS = [
  { key: 'client', email: 'client@demo.build-os.test', fullName: 'Demo Client', role: 'client', company: null },
  { key: 'contractor', email: 'contractor@demo.build-os.test', fullName: 'Demo Builders Ltd', role: 'contractor', company: 'Demo Builders Ltd' },
  { key: 'manager', email: 'manager@demo.build-os.test', fullName: 'Demo Project Manager', role: 'project_manager', company: null },
  { key: 'supplier', email: 'supplier@demo.build-os.test', fullName: 'Demo Building Supplies', role: 'market_place', company: 'Demo Building Supplies' },
] as const

const NAIRA = 100
const LETTERS = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ'

/** A random password that meets the rules (letters and numbers) and is easy to read out. */
function demoPassword() {
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  const letters = Array.from(bytes.slice(0, 9), (b) => LETTERS[b % LETTERS.length]).join('')
  const digits = Array.from(bytes.slice(9), (b) => String(b % 10)).join('')
  return `${letters}${digits}`
}

async function ensureAccount(c: Ctx, account: (typeof DEMO_ACCOUNTS)[number], passwordHash: string): Promise<string> {
  const stamp = now()
  const existing = await first<{ id: string }>(c.env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(account.email))
  if (existing) {
    await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE users SET password_hash = ?, status = 'active', email_verified_at = COALESCE(email_verified_at, ?), verification_status = 'verified',
                          token_version = token_version + 1, updated_at = ? WHERE id = ?`,
      ).bind(passwordHash, stamp, stamp, existing.id),
      c.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').bind(stamp, existing.id),
    ])
    return existing.id
  }
  const id = newId()
  await c.env.DB.prepare(
    `INSERT INTO users (id, email, password_hash, full_name, role, country, company, email_verified_at, verification_status)
     VALUES (?, ?, ?, ?, ?, 'Nigeria', ?, ?, 'verified')`,
  )
    .bind(id, account.email, passwordHash, account.fullName, account.role, account.company, stamp)
    .run()
  return id
}

/** Finds a project by owner and name, or makes it. `fresh` says whether it was just made. */
async function ensureProject(c: Ctx, owner: string, name: string, fields: { description: string; location: string; stage: string; budgetKobo: number; contractor?: string; pm?: string }) {
  const existing = await first<{ id: string }>(c.env.DB.prepare('SELECT id FROM projects WHERE owner_id = ? AND name = ?').bind(owner, name))
  if (existing) return { id: existing.id, fresh: false }
  const id = newId()
  await c.env.DB.prepare('INSERT INTO projects (id, owner_id, name, description, location, stage, budget_kobo, contractor_id, pm_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, owner, name, fields.description, fields.location, fields.stage, fields.budgetKobo, fields.contractor ?? null, fields.pm ?? null)
    .run()
  return { id, fresh: true }
}

demo.post('/admin/demo-data', requireAuth, requireRole('admin'), async (c) => {
  if (c.env.ENVIRONMENT === 'production') throw forbidden('Demo data can only be created on a test copy of the platform, never on the live site.')
  const admin = c.get('user')

  const password = demoPassword()
  const hash = await hashPassword(password)
  const ids: Record<string, string> = {}
  for (const account of DEMO_ACCOUNTS) ids[account.key] = await ensureAccount(c, account, hash)

  // A project that is ready to work on: contractor and manager assigned, three milestones, no money yet.
  const duplex = await ensureProject(c, ids.client!, 'Demo Duplex, Lekki', {
    description: 'A two-storey duplex with four bedrooms. Demo data for testing.',
    location: 'Lekki, Lagos',
    stage: 'construction',
    budgetKobo: 10_000_000 * NAIRA,
    contractor: ids.contractor,
    pm: ids.manager,
  })
  if (duplex.fresh) {
    const milestones: [string, number][] = [['Foundation', 1_500_000], ['Block work', 2_000_000], ['Roofing', 1_000_000]]
    for (const [index, [title, amount]] of milestones.entries()) {
      await c.env.DB.prepare('INSERT INTO milestones (id, project_id, position, title, description, amount_kobo) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(newId(), duplex.id, index + 1, title, `${title} for the demo duplex.`, amount * NAIRA)
        .run()
    }
  }

  // A project with no contractor yet, already open for bids.
  const bungalow = await ensureProject(c, ids.client!, 'Demo Bungalow, Abuja', {
    description: 'A three-bedroom bungalow on a quarter-acre plot. Demo data for testing.',
    location: 'Abuja',
    stage: 'design',
    budgetKobo: 6_000_000 * NAIRA,
  })
  const openTender = await first<{ id: string }>(c.env.DB.prepare("SELECT id FROM tenders WHERE project_id = ? AND status = 'open'").bind(bungalow.id))
  if (!openTender && bungalow.fresh) {
    const deadline = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10)
    await c.env.DB.prepare('INSERT INTO tenders (id, project_id, brief, budget_kobo, deadline, opened_by) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(newId(), bungalow.id, 'Complete build of a three-bedroom bungalow, including finishing. Demo data for testing.', 6_000_000 * NAIRA, deadline, ids.client)
      .run()
  }

  // Something for the supplier to quote on.
  const request = await first<{ id: string }>(c.env.DB.prepare("SELECT id FROM material_requests WHERE project_id = ? AND title = 'Cement and sand for the foundation'").bind(duplex.id))
  if (!request) {
    const items = [
      { description: 'Cement 50kg bags', quantity: 200, unit: 'bags' },
      { description: 'Sharp sand', quantity: 6, unit: 'tonnes' },
    ]
    await c.env.DB.prepare('INSERT INTO material_requests (id, project_id, created_by, title, items_json, delivery_address, notes) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(newId(), duplex.id, ids.contractor, 'Cement and sand for the foundation', JSON.stringify(items), '12 Admiralty Way, Lekki, Lagos', 'Demo data for testing.')
      .run()
  }

  await c.env.DB.batch([auditStmt(c, admin.id, 'system.demo_data', 'user', admin.id, { accounts: DEMO_ACCOUNTS.length })])
  return c.json({
    password,
    accounts: DEMO_ACCOUNTS.map((a) => ({ role: a.role, email: a.email, fullName: a.fullName })),
    projects: [
      { id: duplex.id, name: 'Demo Duplex, Lekki', note: 'Ready to work on. Add test money, then fund its escrow.' },
      { id: bungalow.id, name: 'Demo Bungalow, Abuja', note: 'Open for bids. Bid as the contractor, award as the client.' },
    ],
    note: 'All four accounts share this password. Running this again creates nothing twice and sets a new password.',
  })
})
