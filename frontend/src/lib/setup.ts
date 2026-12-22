import { useEffect, useState } from 'react'
import { api } from './api'

const EVENT = 'sa:setup-changed'

/** Call after anything that changes setup status, such as saving an API key. */
export const notifySetupChanged = () => window.dispatchEvent(new Event(EVENT))

/** Whether some enabled AI provider has a usable key. null while loading. */
export function useHasAIKey(tenantId: string | null): boolean | null {
  const [hasKey, setHasKey] = useState<boolean | null>(null)
  useEffect(() => {
    if (!tenantId) return
    const load = () =>
      api<{ has_key: boolean }>('GET', `/api/tenants/${tenantId}/ai-status`)
        .then((s) => setHasKey(s.has_key))
        .catch(() => setHasKey(null))
    load()
    window.addEventListener(EVENT, load)
    return () => window.removeEventListener(EVENT, load)
  }, [tenantId])
  return hasKey
}
