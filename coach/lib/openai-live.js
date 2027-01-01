export const LIVE_MODEL = 'gpt-live-1.2'
export const LIVE_RATE = '$0.05/min'
export const DEFAULT_BASE_URL = 'https://api.openai.com/v1'

export function redactKey(text, key) {
  if (typeof text !== 'string' || !text) return ''
  if (!key) return text
  let cleaned = text.replaceAll(key, '[REDACTED]')
  const encoded = encodeURIComponent(key)
  if (encoded !== key) cleaned = cleaned.replaceAll(encoded, '[REDACTED]')
  return cleaned
}

/** 用瀏覽器的 SDP offer 向 OpenAI 換 answer。長期 key 只在這裡用，不會進瀏覽器。 */
export async function openLiveSession({ key, baseUrl = DEFAULT_BASE_URL, plan, sdp }) {
  const root = (baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')
  const response = await fetch(`${root}/live/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      session: {
        model: LIVE_MODEL,
        instructions: plan.instructions,
        input: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: plan.greeting }] }],
        speech_eagerness: 'low',
        delegation: { type: 'client' },
      },
      transport: { type: 'webrtc', sdp },
    }),
    signal: AbortSignal.timeout(20_000),
  }).catch((error) => {
    const code = redactKey(String(error.cause?.code ?? error.name), key)
    throw new Error(`Could not reach OpenAI (${code}). Check your internet connection, and OPENAI_BASE_URL if you set it.`)
  })
  if (response.status === 401) throw new Error('OpenAI rejected the API key. Check OPENAI_API_KEY.')
  const result = await response.json().catch(() => undefined)
  if (!response.ok || !result?.transport?.sdp) {
    const detail = redactKey(result?.error?.message ?? '', key)
    throw new Error(`OpenAI could not start the voice session (${response.status}). ${detail}`.trim())
  }
  return result.transport.sdp
}
