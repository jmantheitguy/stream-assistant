// ElevenLabs: speech to text (Scribe) for what the streamer says to the voice app, and text to
// speech for the answers it reads aloud. Keys work like the AI provider keys: a channel's own key,
// stored encrypted, or the server's ELEVENLABS_API_KEY for channels a platform admin owns.

import { and, eq } from 'drizzle-orm'
import { ownedByPlatformAdmin } from './ai/registry'
import { config } from './config'
import { db, schema } from './db'
import { decryptSecret } from './security'

export const ELEVENLABS = 'elevenlabs'
const API = 'https://api.elevenlabs.io'
export const STT_MODEL = 'scribe_v3'
// Half the price of the multilingual voices, and the lowest latency.
export const TTS_MODEL = 'eleven_flash_v2_5'
/** Raw 16-bit mono PCM; the app plays it as is. */
export const TTS_SAMPLE_RATE = 22_050
/** Sarah, one of ElevenLabs' default voices, available to every account. */
export const DEFAULT_VOICE_ID = 'EXAVITQu4vr4xnSDxMaL'
const TIMEOUT_MS = 20_000

export class ElevenLabsError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
  }
}

export type KeySource = 'tenant' | 'platform' | 'none'

/** The channel's stored key first, then the server's key for channels a platform admin owns. */
export async function elevenLabsKey(tenantId: string): Promise<{ key: string | null; source: KeySource }> {
  const c = schema.providerCredentials
  const [row] = await db.select().from(c).where(and(eq(c.tenantId, tenantId), eq(c.provider, ELEVENLABS)))
  if (row) return { key: decryptSecret(row.encryptedSecret), source: 'tenant' }
  if (config.ELEVENLABS_API_KEY && (await ownedByPlatformAdmin(tenantId))) return { key: config.ELEVENLABS_API_KEY, source: 'platform' }
  return { key: null, source: 'none' }
}

async function call(key: string, path: string, init: RequestInit = {}): Promise<Response> {
  let res: Response
  try {
    res = await fetch(`${API}${path}`, { ...init, headers: { 'xi-api-key': key, ...init.headers }, signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch (err) {
    throw new ElevenLabsError(err instanceof Error && err.name === 'TimeoutError' ? 'ElevenLabs took too long to answer.' : 'Couldn’t reach ElevenLabs.')
  }
  if (res.ok) return res
  const body = (await res.json().catch(() => null)) as { detail?: { status?: string; message?: string } | string } | null
  const detail = typeof body?.detail === 'object' ? body.detail : { message: body?.detail }
  if (res.status === 401 && detail.status === 'missing_permissions') throw new ElevenLabsError(`This ElevenLabs key is missing a permission: ${detail.message ?? 'check its settings'}`, 401)
  if (res.status === 401) throw new ElevenLabsError('ElevenLabs didn’t accept the key.', 401)
  if (res.status === 429 || detail.status === 'quota_exceeded') throw new ElevenLabsError('Your ElevenLabs plan is out of credits or busy right now.', res.status)
  throw new ElevenLabsError(`ElevenLabs error ${res.status}${detail.message ? `: ${detail.message}` : ''}`, res.status)
}

export interface Voice {
  voice_id: string
  name: string
  category: string | null
}

/** The voices this key's account can use. Also how a key is checked before it is saved. */
export async function listVoices(key: string): Promise<Voice[]> {
  const res = await call(key, '/v2/voices?page_size=100')
  const { voices } = (await res.json()) as { voices: { voice_id: string; name: string; category?: string }[] }
  return voices.map((v) => ({ voice_id: v.voice_id, name: v.name, category: v.category ?? null }))
}

/** Writes down speech: 16 kHz, 16-bit, mono PCM. */
export async function transcribe(key: string, pcm: Uint8Array): Promise<string> {
  const form = new FormData()
  form.set('model_id', STT_MODEL)
  form.set('file_format', 'pcm_s16le_16')
  form.set('language_code', 'en')
  form.set('tag_audio_events', 'false')
  form.set('timestamps_granularity', 'none')
  form.set('file', new Blob([pcm]), 'speech.pcm')
  const res = await call(key, '/v1/speech-to-text', { method: 'POST', body: form })
  return (((await res.json()) as { text?: string }).text ?? '').trim()
}

/** Reads text aloud: 16-bit mono PCM at TTS_SAMPLE_RATE. */
export async function speak(key: string, voiceId: string, text: string): Promise<Uint8Array> {
  const res = await call(key, `/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=pcm_${TTS_SAMPLE_RATE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, model_id: TTS_MODEL }),
  })
  return new Uint8Array(await res.arrayBuffer())
}
