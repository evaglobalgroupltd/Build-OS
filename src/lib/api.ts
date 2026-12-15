/* =============================================================================
 * src/lib/api.ts
 *
 * The one place the app talks to the Build OS API.
 *
 * LIVE MODE vs DEMO MODE
 *   Set VITE_API_BASE_URL (for example http://127.0.0.1:8787/api, or your deployed
 *   API address ending in /api) and the app runs LIVE: real accounts, real data.
 *   Leave it unset and the app stays in DEMO mode with the built-in sample data,
 *   exactly as before. `isLive` is the switch every screen checks.
 *
 * SIGN-IN
 *   The access token (15 minutes) lives only in memory. The refresh token lives in
 *   localStorage ("remember me") or sessionStorage (this tab only). When a request
 *   gets 401 the client swaps the refresh token for a new pair once, then retries.
 *   If that fails the session has ended and `onSessionEnded` listeners are told.
 *
 * Existing module services import `api` / `apiClient`; both names still work.
 * ========================================================================== */

const RAW_BASE = import.meta.env.VITE_API_BASE_URL as string | undefined

/** True when a real API address is configured. */
export const isLive = Boolean(RAW_BASE)

const API_BASE_URL = (RAW_BASE ?? '/api').replace(/\/$/, '')

/* ------------------------------------------------------------------ errors */

export class ApiError extends Error {
  status: number
  code: string
  details?: unknown

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }

  /** Field-level messages from a validation error, keyed by field name: { email: "Enter a valid email." }. */
  get fieldErrors(): Record<string, string> {
    const out: Record<string, string> = {}
    if (Array.isArray(this.details)) {
      for (const issue of this.details as { path?: string; message?: string }[]) {
        if (issue.path && issue.message && !out[issue.path]) out[issue.path] = issue.message
      }
    }
    return out
  }
}

/** Something a person can read, whatever went wrong. */
export const errorMessage = (error: unknown, fallback = 'Something went wrong. Please try again.') =>
  error instanceof ApiError ? error.message : fallback

/* ----------------------------------------------------------------- session */

const REFRESH_KEY = 'buildos.refresh'
let accessToken: string | null = null
const endedListeners = new Set<() => void>()

const holder = (): Storage | null =>
  localStorage.getItem(REFRESH_KEY) ? localStorage : sessionStorage.getItem(REFRESH_KEY) ? sessionStorage : null

export const session = {
  /** Keeps the new tokens. `remember` picks where the refresh token is stored on first sign-in. */
  setTokens(tokens: { accessToken: string; refreshToken: string }, remember?: boolean) {
    accessToken = tokens.accessToken
    const where = remember === undefined ? (holder() ?? localStorage) : remember ? localStorage : sessionStorage
    localStorage.removeItem(REFRESH_KEY)
    sessionStorage.removeItem(REFRESH_KEY)
    where.setItem(REFRESH_KEY, tokens.refreshToken)
  },
  clear() {
    accessToken = null
    localStorage.removeItem(REFRESH_KEY)
    sessionStorage.removeItem(REFRESH_KEY)
  },
  refreshToken: () => holder()?.getItem(REFRESH_KEY) ?? null,
  hasRefresh: () => holder() !== null,
  /** Called when a session can no longer be renewed (expired, revoked, signed out elsewhere). */
  onSessionEnded(listener: () => void) {
    endedListeners.add(listener)
    return () => {
      endedListeners.delete(listener)
    }
  },
}

let refreshing: Promise<boolean> | null = null

/** Swaps the refresh token for a fresh pair. Many requests failing at once share one refresh. */
function refreshOnce(): Promise<boolean> {
  refreshing ??= (async () => {
    const token = session.refreshToken()
    if (!token) return false
    try {
      const response = await fetch(`${API_BASE_URL}/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: token }),
      })
      if (!response.ok) {
        session.clear()
        endedListeners.forEach((listener) => listener())
        return false
      }
      session.setTokens(await response.json())
      return true
    } catch {
      return false // offline: keep the session, try again later
    }
  })().finally(() => {
    refreshing = null
  })
  return refreshing
}

/* ----------------------------------------------------------------- request */

interface RequestOptions {
  params?: object
  body?: unknown
  responseType?: 'json' | 'blob'
  /** Send these bytes as-is (file uploads). */
  rawBody?: BodyInit
  contentType?: string
  headers?: Record<string, string>
  /** Sign-in style calls: a 401 is an answer, not a reason to refresh. */
  noRefresh?: boolean
}

function buildUrl(path: string, params?: object): string {
  const url = new URL(path.startsWith('http') ? path : `${API_BASE_URL}${path}`, window.location.origin)
  if (params) {
    Object.entries(params).forEach(([key, value]) => {
      if (value !== undefined && value !== '') url.searchParams.set(key, String(value))
    })
  }
  return url.toString()
}

async function request<T>(method: string, path: string, options: RequestOptions = {}, retried = false): Promise<T> {
  const headers: Record<string, string> = { ...options.headers }
  if (options.rawBody === undefined && options.body !== undefined) headers['Content-Type'] = 'application/json'
  if (options.contentType) headers['Content-Type'] = options.contentType
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`

  let response: Response
  try {
    response = await fetch(buildUrl(path, options.params), {
      method,
      headers,
      body: options.rawBody ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined),
    })
  } catch {
    throw new ApiError(0, 'network', 'Cannot reach the server. Check your connection and try again.')
  }

  if (response.status === 401 && !options.noRefresh && !retried && session.hasRefresh()) {
    if (await refreshOnce()) return request<T>(method, path, options, true)
  }

  if (!response.ok) {
    let code = 'http_error'
    let message = response.statusText || 'Request failed.'
    let details: unknown
    try {
      const data = await response.json()
      code = data?.error?.code ?? code
      message = data?.error?.message ?? message
      details = data?.error?.details
    } catch {
      /* not JSON */
    }
    throw new ApiError(response.status, code, message, details)
  }

  if (response.status === 204) return undefined as T
  if (options.responseType === 'blob') return (await response.blob()) as T
  return (await response.json()) as T
}

export const apiClient = {
  get: <T>(path: string, options?: { params?: object; responseType?: 'json' | 'blob' }) =>
    request<T>('GET', path, { params: options?.params, responseType: options?.responseType }),
  post: <T>(path: string, body?: unknown, options?: Pick<RequestOptions, 'headers' | 'noRefresh'>) =>
    request<T>('POST', path, { body, ...options }),
  patch: <T>(path: string, body?: unknown) => request<T>('PATCH', path, { body }),
  put: <T>(path: string, body?: unknown) => request<T>('PUT', path, { body }),
  delete: <T>(path: string) => request<T>('DELETE', path),
  /** Uploads a file's bytes to a path such as /evidence/:id/file. */
  putFile: <T>(path: string, file: Blob) => request<T>('PUT', path, { rawBody: file, contentType: file.type || 'application/octet-stream' }),
  /** Uploads a file as the request body; its details travel as web address parameters. */
  postFile: <T>(path: string, file: Blob, params?: Record<string, string | undefined>, contentType?: string) =>
    request<T>('POST', path, { rawBody: file, contentType: contentType ?? (file.type || 'application/octet-stream'), params }),
}

// Several module services import `{ api }` rather than `{ apiClient }`. Keep both names.
export const api = apiClient

/* ------------------------------------------------------------ account calls */

export interface ApiUser {
  id: string
  email: string
  phone: string | null
  fullName: string
  role: string
  professionalType: string | null
  country: string
  company: string | null
  status: string
  verificationStatus: string
  trustScore: number
  emailVerified?: boolean
}

interface TokenResponse {
  user: ApiUser
  accessToken: string
  refreshToken: string
}

export const authApi = {
  async login(email: string, password: string, remember: boolean): Promise<ApiUser> {
    const data = await request<TokenResponse>('POST', '/auth/login', { body: { email, password }, noRefresh: true })
    session.setTokens(data, remember)
    return data.user
  },

  async register(payload: Record<string, unknown>): Promise<ApiUser> {
    const data = await request<TokenResponse>('POST', '/auth/register', { body: payload, noRefresh: true })
    session.setTokens(data, true)
    return data.user
  },

  /** On page load: if a refresh token is stored, turn it back into a signed-in user. */
  async restore(): Promise<ApiUser | null> {
    if (!session.hasRefresh()) return null
    try {
      if (!(await refreshOnce())) return null
      return (await request<{ user: ApiUser }>('GET', '/me')).user
    } catch {
      return null
    }
  },

  async logout(): Promise<void> {
    const token = session.refreshToken()
    session.clear()
    if (token) {
      await fetch(`${API_BASE_URL}/auth/logout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: token }),
      }).catch(() => undefined)
    }
  },

  /** Changing the password signs every other device out and returns a fresh pair for this one. */
  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    const data = await request<{ accessToken: string; refreshToken: string }>('POST', '/me/password', {
      body: { currentPassword, newPassword },
    })
    session.setTokens(data)
  },

  /** Confirms an email address using the token from the emailed link. */
  async verifyEmail(token: string): Promise<void> {
    await request('POST', '/auth/verify-email', { body: { token }, noRefresh: true })
  },

  /** For a signed-in person: send a fresh verification link. */
  async resendVerification(): Promise<void> {
    await request('POST', '/auth/resend-verification')
  },

  /** Asks for a reset link by email. The answer is the same whether or not the email has an account. */
  async forgotPassword(email: string): Promise<void> {
    await request('POST', '/auth/forgot-password', { body: { email }, noRefresh: true })
  },

  /** Sets a new password using the token from the emailed link. Does not sign anyone in. */
  async resetPassword(token: string, password: string): Promise<void> {
    await request('POST', '/auth/reset-password', { body: { token, password }, noRefresh: true })
  },

  async updateProfile(patch: Record<string, unknown>): Promise<ApiUser> {
    return (await request<{ user: ApiUser }>('PATCH', '/me', { body: patch })).user
  },
}

/* ------------------------------------------------------------------- money */

/** The API counts money in whole kobo (1 naira = 100 kobo). Never use decimals for money in transit. */
export const nairaToKobo = (naira: number | string): number => Math.round(Number(String(naira).replace(/[^0-9.]/g, '')) * 100)

export const koboToNaira = (kobo: number): number => kobo / 100

export const formatKobo = (kobo: number): string =>
  `₦${(kobo / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
