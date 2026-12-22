import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { api, ApiError, setCsrfToken, type Me } from './api'

interface AuthState {
  me: Me | null
  loading: boolean
  tenantId: string | null
  signedIn: (me: Me) => void
  signOut: () => Promise<void>
}

const AuthContext = createContext<AuthState | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null)
  const [loading, setLoading] = useState(true)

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

  // One channel per streamer for now; the first membership is the active one.
  const tenantId = me?.memberships[0]?.tenant_id ?? null
  return <AuthContext.Provider value={{ me, loading, tenantId, signedIn, signOut }}>{children}</AuthContext.Provider>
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
