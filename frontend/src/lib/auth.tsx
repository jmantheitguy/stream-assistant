import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { api, ApiError, PERMISSIONS, setCsrfToken, type Me, type Permission, type Role } from './api'

type Membership = Me['memberships'][number]

const CHANNEL_KEY = 'sa:channel'

interface AuthState {
  me: Me | null
  loading: boolean
  /** The channel being viewed. An account can own one channel and help run others. */
  channel: Membership | null
  /** Channels this account can open: its own, ones it helps with, and for platform admins every other one. */
  channels: Membership[]
  tenantId: string | null
  role: Role | null
  /** Whether this account may change an area. Everyone with access can read. */
  can: (permission: Permission) => boolean
  /** Only the owner, or a platform admin, manages who has access and can transfer the channel. */
  isOwner: boolean
  ownsChannel: boolean
  switchChannel: (tenantId: string) => void
  signedIn: (me: Me) => void
  signOut: () => Promise<void>
}

const AuthContext = createContext<AuthState | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null)
  const [loading, setLoading] = useState(true)
  const [selected, setSelected] = useState(() => localStorage.getItem(CHANNEL_KEY))

  const switchChannel = useCallback((id: string) => {
    localStorage.setItem(CHANNEL_KEY, id)
    setSelected(id)
  }, [])

  const signedIn = useCallback((value: Me) => {
    setCsrfToken(value.csrf_token)
    setMe(value)
  }, [])

  useEffect(() => {
    api<Me>('GET', '/api/auth/me')
      .then(signedIn)
      .catch((err) => {
        if (!(err instanceof ApiError && err.status === 401)) console.error(err)
      })
      .finally(() => setLoading(false))
  }, [signedIn])

  const signOut = useCallback(async () => {
    await api('POST', '/api/auth/logout').catch(() => undefined)
    setCsrfToken('')
    setMe(null)
  }, [])

  const memberships = me?.memberships ?? []
  const owned = memberships.find((x) => x.role === 'streamer')
  // Platform admins manage every channel, including ones they were never added to.
  const admin = !!me?.is_platform_admin
  const managed: Membership[] = (me?.admin_channels ?? []).map((t) => ({ ...t, role: 'streamer', permissions: [...PERMISSIONS], team_role: 'Admin' }))
  const channels = [...memberships, ...managed]
  // The last channel chosen on this device, else your own, else the first you help with.
  const channel = channels.find((x) => x.tenant_id === selected) ?? owned ?? channels[0] ?? null
  const role = channel?.role ?? null
  const value: AuthState = {
    me,
    loading,
    channel,
    channels,
    tenantId: channel?.tenant_id ?? null,
    role,
    can: (p) => admin || !!channel?.permissions.includes(p),
    isOwner: admin || role === 'streamer',
    ownsChannel: !!owned,
    switchChannel,
    signedIn,
    signOut,
  }
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth outside AuthProvider')
  return ctx
}

export function useTenantPath() {
  const { tenantId } = useAuth()
  // Stable per tenant, because pages use it as an effect dependency.
  return useCallback((path: string) => `/api/tenants/${tenantId}${path}`, [tenantId])
}
