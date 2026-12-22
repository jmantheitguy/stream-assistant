// Shared HTTP error handling for providers called with fetch instead of a vendor SDK.

import { ProviderError } from './base'

export async function sendJson(
  method: 'GET' | 'POST',
  url: string,
  headers: Record<string, string>,
  timeoutS: number,
  label: string,
  body?: unknown,
): Promise<Record<string, any>> {
  let response: Response
  try {
    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(timeoutS * 1000) }
    if (body !== undefined) {
      init.headers = { ...headers, 'Content-Type': 'application/json' }
      init.body = JSON.stringify(body)
    }
    response = await fetch(url, init)
  } catch (err) {
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      throw new ProviderError(`${label} request timed out`, true)
    }
    throw new ProviderError(`Could not reach ${label}`, true)
  }
  if (response.status >= 400) {
    let detail = await errorText(response)
    const retryable = [408, 409, 429].includes(response.status) || response.status >= 500
    if (response.status === 401 || response.status === 403) detail = `${label} rejected the API key`
    throw new ProviderError(`${label} error ${response.status}: ${detail}`, retryable)
  }
  return (await response.json()) as Record<string, any>
}

async function errorText(response: Response): Promise<string> {
  const text = await response.text()
  try {
    const data = JSON.parse(text)
    const error = data && typeof data === 'object' && 'error' in data ? data.error : data
    if (error && typeof error === 'object') return String(error.message ?? JSON.stringify(error)).slice(0, 300)
    return String(error).slice(0, 300)
  } catch {
    return text.slice(0, 200)
  }
}

/** Turns a 404 from a model lookup into a message a streamer understands. */
export async function checkModel(lookup: () => Promise<unknown>, model: string): Promise<void> {
  try {
    await lookup()
  } catch (err) {
    if (err instanceof ProviderError && err.message.includes('404')) {
      throw new ProviderError(`This API key cannot use the model '${model}'`, false)
    }
    throw err
  }
}
