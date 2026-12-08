import { env, exports } from 'cloudflare:workers'
import { hashPassword, newId } from '../src/lib'

let counter = 0
export const uniqueEmail = (prefix = 'user') => `${prefix}${++counter}-${crypto.randomUUID().slice(0, 8)}@example.com`

interface CallOptions {
  method?: string
  token?: string
  body?: unknown
  ip?: string
  headers?: Record<string, string>
  rawBody?: string
}

/** Calls the API exactly as a browser would, through the Worker's fetch handler. */
export async function call(path: string, options: CallOptions = {}) {
  const headers: Record<string, string> = {
    'cf-connecting-ip': options.ip ?? '10.0.0.1',
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    ...(options.body !== undefined || options.rawBody !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...options.headers,
  }
  const worker = exports as unknown as { default: { fetch: (url: string, init?: RequestInit) => Promise<Response> } }
  const response = await worker.default.fetch(`http://api.test${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers }
}

export const PASSWORD = 'Sup3rSecret99'

export async function signUp(overrides: Record<string, unknown> = {}) {
  const email = uniqueEmail()
  const res = await call('/api/auth/register', {
    method: 'POST',
    body: { email, password: PASSWORD, fullName: 'Test Person', role: 'client', ...overrides },
  })
  if (res.status !== 201) throw new Error(`signUp failed: ${res.status} ${JSON.stringify(res.body)}`)
  return { email: (overrides.email as string) ?? email, password: PASSWORD, ...res.body } as {
    email: string
    password: string
    user: { id: string; role: string; email: string; fullName: string }
    accessToken: string
    refreshToken: string
  }
}

/** Admins cannot self-register, so tests create one directly in the database, then sign in normally. */
export async function makeAdmin() {
  const email = uniqueEmail('admin')
  const id = newId()
  await env.DB.prepare('INSERT INTO users (id, email, password_hash, full_name, role) VALUES (?, ?, ?, ?, ?)')
    .bind(id, email, await hashPassword(PASSWORD), 'Admin Person', 'admin')
    .run()
  const res = await call('/api/auth/login', { method: 'POST', body: { email, password: PASSWORD } })
  return { id, email, accessToken: res.body.accessToken as string, refreshToken: res.body.refreshToken as string }
}

/** Creates a user with any role (project manager, etc.) through the admin API and signs them in. */
export async function makeUserWithRole(admin: { accessToken: string }, role: string) {
  const email = uniqueEmail(role)
  const created = await call('/api/admin/users', {
    method: 'POST',
    token: admin.accessToken,
    body: { email, password: PASSWORD, fullName: `${role} person`, role },
  })
  if (created.status !== 201) throw new Error(`makeUserWithRole failed: ${JSON.stringify(created.body)}`)
  const login = await call('/api/auth/login', { method: 'POST', body: { email, password: PASSWORD } })
  return { id: created.body.user.id as string, email, accessToken: login.body.accessToken as string }
}

/** Tops up a user's wallet through the real (mock) payment flow. */
export async function topUp(token: string, amountKobo: number) {
  const started = await call('/api/wallet/fund', { method: 'POST', token, body: { amountKobo } })
  if (started.status !== 201) throw new Error(`topUp start failed: ${JSON.stringify(started.body)}`)
  const done = await call(`/api/payments/${started.body.payment.id}/mock-complete`, { method: 'POST', token, body: { outcome: 'success' } })
  if (done.body.payment.status !== 'succeeded') throw new Error('topUp did not settle')
  return started.body.payment.id as string
}

/** Tops up the client's wallet and moves the money into the project's escrow. */
export async function fundEscrow(clientToken: string, projectId: string, amountKobo: number) {
  await topUp(clientToken, amountKobo)
  const res = await call(`/api/projects/${projectId}/escrow/fund`, { method: 'POST', token: clientToken, body: { amountKobo } })
  if (res.status !== 201) throw new Error(`fundEscrow failed: ${JSON.stringify(res.body)}`)
}
