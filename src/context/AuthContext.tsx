/* =============================================================================
 * src/context/AuthContext.tsx
 *
 * Who is signed in.
 *
 *  DEMO MODE (no VITE_API_BASE_URL): the built-in sample accounts, role switcher
 *  and instant "sign in" exactly as before.
 *
 *  LIVE MODE (VITE_API_BASE_URL set): real accounts from the API.
 *   - On page load the saved session is restored (isLoading is true meanwhile).
 *   - The role comes from the account, so the role switcher is switched off.
 *   - signIn / register / logout / updateProfile talk to the API.
 * ========================================================================== */

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { User, UserRole, ProfessionalType } from '@/types'
import { demoUsers } from '@/data/mockData'
import { authApi, isLive, session, type ApiUser } from '@/lib/api'

interface AuthContextValue {
  user: User
  role: UserRole
  isAuthenticated: boolean
  /** True while a saved live session is being restored on page load. Always false in demo mode. */
  isLoading: boolean
  /** True when the app is connected to the real API. */
  isLive: boolean
  setRole: (role: UserRole) => void
  logout: () => void
  /** DEMO MODE only: sign in as a sample account. */
  login: (role: UserRole, professionalType?: ProfessionalType) => void
  /** LIVE MODE: sign in with email and password. Rejects with an ApiError on failure. */
  signIn: (email: string, password: string, remember: boolean) => Promise<User>
  /** LIVE MODE: create an account and sign in. Rejects with an ApiError on failure. */
  register: (payload: Record<string, unknown>) => Promise<User>
  /** Saves edits from the Profile page (to the API in live mode). */
  updateProfile: (patch: ProfilePatch) => void | Promise<void>
}

export type ProfilePatch = Partial<Pick<User, 'fullName' | 'phone' | 'country' | 'company'>>

const initialsOf = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]!.toUpperCase())
    .join('')

const toUser = (account: ApiUser): User => ({
  id: account.id,
  fullName: account.fullName,
  email: account.email,
  role: account.role as UserRole,
  professionalType: (account.professionalType ?? undefined) as ProfessionalType | undefined,
  verificationStatus: account.verificationStatus as User['verificationStatus'],
  trustScore: account.trustScore,
  country: account.country,
  avatarInitials: initialsOf(account.fullName),
  phone: account.phone ?? undefined,
  company: account.company ?? undefined,
  emailVerified: account.emailVerified,
})

const AuthContext = createContext<AuthContextValue | undefined>(undefined)

export function AuthProvider({ children }: { children: ReactNode }) {
  /* ---- demo mode state ---- */
  const [role, setRoleState] = useState<UserRole>('client')
  const [professionalType, setProfessionalType] = useState<ProfessionalType | undefined>(undefined)
  const [demoSignedIn, setDemoSignedIn] = useState(true)
  const [edits, setEdits] = useState<Partial<Record<UserRole, ProfilePatch>>>({})

  /* ---- live mode state ---- */
  const [liveUser, setLiveUser] = useState<User | null>(null)
  const [isLoading, setIsLoading] = useState(isLive)

  // Live: bring back a saved session, and drop it if the server ever ends it.
  useEffect(() => {
    if (!isLive) return
    let cancelled = false
    authApi.restore().then((account) => {
      if (cancelled) return
      setLiveUser(account ? toUser(account) : null)
      setIsLoading(false)
    })
    const stop = session.onSessionEnded(() => setLiveUser(null))
    return () => {
      cancelled = true
      stop()
    }
  }, [])

  const value = useMemo<AuthContextValue>(() => {
    const live = {
      isLive,
      isLoading,
      signIn: async (email: string, password: string, remember: boolean) => {
        const next = toUser(await authApi.login(email, password, remember))
        setLiveUser(next)
        return next
      },
      register: async (payload: Record<string, unknown>) => {
        const next = toUser(await authApi.register(payload))
        setLiveUser(next)
        return next
      },
    }

    if (isLive) {
      const user = liveUser ?? demoUsers.client // placeholder only; screens are hidden until signed in
      return {
        ...live,
        user,
        role: liveUser?.role ?? 'client',
        isAuthenticated: liveUser !== null,
        setRole: () => undefined, // in live mode your role is part of your account
        login: () => undefined,
        logout: () => {
          setLiveUser(null)
          void authApi.logout()
        },
        updateProfile: async (patch: ProfilePatch) => {
          const updated = await authApi.updateProfile({
            fullName: patch.fullName,
            phone: patch.phone ?? null,
            country: patch.country,
            company: patch.company ?? null,
          })
          setLiveUser(toUser(updated))
        },
      }
    }

    const baseUser = demoUsers[role]
    const merged: User = { ...baseUser, ...edits[role] }
    if (edits[role]?.fullName) merged.avatarInitials = initialsOf(merged.fullName) || baseUser.avatarInitials
    const user: User = role === 'professional' && professionalType ? { ...merged, professionalType } : merged

    return {
      ...live,
      user,
      role,
      isAuthenticated: demoSignedIn,
      setRole: (nextRole: UserRole) => {
        setRoleState(nextRole)
        if (nextRole !== 'professional') setProfessionalType(undefined)
      },
      logout: () => setDemoSignedIn(false),
      updateProfile: (patch: ProfilePatch) => setEdits((current) => ({ ...current, [role]: { ...current[role], ...patch } })),
      login: (nextRole: UserRole, nextProfessionalType?: ProfessionalType) => {
        setRoleState(nextRole)
        setProfessionalType(nextRole === 'professional' ? nextProfessionalType : undefined)
        setDemoSignedIn(true)
      },
    }
  }, [role, professionalType, demoSignedIn, edits, liveUser, isLoading])

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
