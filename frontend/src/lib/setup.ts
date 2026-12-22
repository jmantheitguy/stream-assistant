import { useEffect, useState } from 'react'
import { api } from './api'

const EVENT = 'sa:setup-changed'

/** Call after anything that changes setup status, such as saving an API key. */
export const notifySetupChanged = () => window.dispatchEvent(new Event(EVENT))

/** Whether some enabled AI provider has a usable key. null while loading or not visible to this role. */
export function useHasAIKey(tenantId: string | null): boolean | null {
  const [hasKey, setHasKey] = useState<boolean | null>(null)
  useEffect(() => {
    if (!tenantId) return
    const load = () =>
      api<{ source: string }[]>('GET', `/api/tenants/${tenantId}/credentials`)
        .then((creds) => setHasKey(creds.some((c) => c.source !== 'none')))
        .catch(() => setHasKey(null))
    load()
    window.addEventListener(EVENT, load)
    return () => window.removeEventListener(EVENT, load)
  }, [tenantId])
  return hasKey
}
