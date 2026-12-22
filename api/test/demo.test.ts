import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'

import { call, makeAdmin, signUp } from './helpers'

interface DemoResult {
  password: string
  accounts: { role: string; email: string }[]
  projects: { id: string; name: string }[]
}
const seed = (token: string) => call('/api/admin/demo-data', { method: 'POST', token })
const login = (email: string, password: string) => call('/api/auth/login', { method: 'POST', body: { email, password } })

describe('demo data for test copies', () => {
  it('creates accounts that can sign in, a project ready to work on, one open for bids, and a request to quote on', async () => {
    const admin = await makeAdmin()
    const res = await seed(admin.accessToken)
    expect(res.status).toBe(200)
    const demo = res.body as DemoResult
    expect(demo.accounts.map((a) => a.role).sort()).toEqual(['client', 'contractor', 'market_place', 'project_manager'])

    const tokens: Record<string, string> = {}
    for (const account of demo.accounts) {
      const signedIn = await login(account.email, demo.password)
      expect(signedIn.status).toBe(200)
      expect(signedIn.body.user).toMatchObject({ role: account.role, emailVerified: true, verificationStatus: 'verified' })
      tokens[account.role] = signedIn.body.accessToken
    }

    // The client owns two projects: one with a team and three milestones, one open for bids.
    const projects = (await call('/api/projects', { token: tokens.client! })).body.projects as { id: string; name: string; contractorId: string | null; pmId: string | null }[]
    const duplex = projects.find((p) => p.name === 'Demo Duplex, Lekki')!
    expect(duplex.contractorId).not.toBeNull()
    expect(duplex.pmId).not.toBeNull()
    const milestones = (await call(`/api/projects/${duplex.id}/milestones`, { token: tokens.client! })).body.milestones as { title: string; status: string }[]
    expect(milestones.map((m) => m.title)).toEqual(['Foundation', 'Block work', 'Roofing'])
    expect(milestones.every((m) => m.status === 'pending')).toBe(true)

    const tenders = (await call('/api/tenders', { token: tokens.contractor! })).body.tenders as { projectName: string; status: string }[]
    expect(tenders.some((t) => t.projectName === 'Demo Bungalow, Abuja' && t.status === 'open')).toBe(true)

    const requests = (await call('/api/marketplace/requests', { token: tokens.market_place! })).body.requests as { title: string }[]
    expect(requests.some((r) => r.title === 'Cement and sand for the foundation')).toBe(true)

    // No money is added: the tester does that with the test payment button.
    expect((await call('/api/wallet', { token: tokens.client! })).body.balanceKobo).toBe(0)
  })

  it('is safe to run again: nothing is duplicated, and the password changes', async () => {
    const admin = await makeAdmin()
    const first = (await seed(admin.accessToken)).body as DemoResult
    const second = (await seed(admin.accessToken)).body as DemoResult
    expect(second.password).not.toBe(first.password)

    const email = first.accounts.find((a) => a.role === 'client')!.email
    expect((await login(email, first.password)).status).toBe(401) // the old password is gone
    const token = (await login(email, second.password)).body.accessToken as string
    const names = ((await call('/api/projects', { token })).body.projects as { name: string }[]).map((p) => p.name)
    expect(names.filter((n) => n === 'Demo Duplex, Lekki')).toHaveLength(1)
    expect(names.filter((n) => n === 'Demo Bungalow, Abuja')).toHaveLength(1)
  })

  it('is for admins only', async () => {
    expect((await seed((await signUp()).accessToken)).status).toBe(403)
    expect((await call('/api/admin/demo-data', { method: 'POST' })).status).toBe(401)
  })

  it('is refused on the live site, and the system check says whether it is on offer', async () => {
    const admin = await makeAdmin()
    expect((await call('/api/admin/system-check', { token: admin.accessToken })).body.demoDataAvailable).toBe(true)

    const original = env.ENVIRONMENT
    env.ENVIRONMENT = 'production'
    try {
      const refused = await seed(admin.accessToken)
      expect(refused.status).toBe(403)
      expect(refused.body.error.message).toContain('never on the live site')
      expect((await call('/api/admin/system-check', { token: admin.accessToken })).body.demoDataAvailable).toBe(false)
    } finally {
      env.ENVIRONMENT = original
    }
  })
})
