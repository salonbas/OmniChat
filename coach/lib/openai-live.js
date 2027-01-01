import { setTimeout } from 'node:timers/promises'

export const LIVE_MODEL = 'gpt-live-1.2'
// 費率來源（2027-01-01 查核）：https://developers.openai.com/api/docs/pricing#live-session-duration
// 語音 $0.05/min、開視訊 $0.07/min、待命 $0.02/min（按秒計費）。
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

const rootOf = (baseUrl) => (baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')

/** 用瀏覽器的 SDP offer 向 OpenAI 換 answer。長期 key 只在這裡用，不會進瀏覽器。 */
export async function openLiveSession({ key, baseUrl, plan, sdp }) {
  const response = await fetch(`${rootOf(baseUrl)}/live/sessions`, {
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
  // 沒有 id 就沒辦法從伺服器結束它，寧可不開始。
  if (typeof result.session?.id !== 'string') throw new Error('OpenAI did not return a session ID, so the conversation was not started.')
  return { id: result.session.id, sdp: result.transport.sdp }
}

const CLOSE_TIMING = { attempts: 3, waitMs: 5_000, retryMs: 1_000 }
const delay = (ms) => setTimeout(ms, undefined, { ref: false })

/**
 * 從伺服器看著並結束一個 session。sideband 一開始就接：已經結束的 session 接不上，事後才接會分不出「結束了」和「連不到」。
 * https://developers.openai.com/api/docs/guides/voice-server-controls?api=live#attach-to-the-existing-session
 * https://developers.openai.com/api/docs/guides/live-conversations#usage-and-graceful-close
 */
export function superviseLiveSession({ key, baseUrl, id, onEnded, timing = CLOSE_TIMING }) {
  const url = `${rootOf(baseUrl)}/live/sessions/${encodeURIComponent(id)}`
  const headers = { Authorization: `Bearer ${key}` }
  const ended = Promise.withResolvers()
  let isEnded = false
  let wasAttached = false
  let socket

  const detach = () => {
    socket?.close()
    socket = undefined
  }
  const markEnded = () => {
    if (isEnded) return
    isEnded = true
    detach()
    ended.resolve()
    onEnded()
  }
  const attach = () => {
    const opened = Promise.withResolvers()
    const candidate = new WebSocket(`${url.replace(/^http/, 'ws')}/attach`, { headers })
    socket = candidate
    const gone = () => {
      if (socket === candidate) socket = undefined
      opened.resolve()
    }
    candidate.onopen = () => {
      wasAttached = true
      opened.resolve()
    }
    candidate.onmessage = ({ data }) => {
      try {
        if (JSON.parse(data).type === 'session.closed') markEnded()
      } catch {}
    }
    candidate.onerror = gone
    candidate.onclose = gone
    return opened.promise
  }
  const hangUp = async () => {
    const response = await fetch(`${url}/hangup`, { method: 'POST', headers, signal: AbortSignal.timeout(timing.waitMs) }).catch(() => undefined)
    // 曾經接上、現在接不上，才把 404 當成已經結束；否則可能只是這個端點不支援 WebRTC 或自訂 base URL 沒有它。
    if (response?.ok || (response?.status === 404 && wasAttached && !socket)) markEnded()
  }

  let attaching = attach()

  return {
    detach,
    markEnded,
    /** 回傳有沒有確認結束。文件寫明 WebRTC 用 session.close；hangup 的參考頁只寫 SIP，所以當備援。 */
    async end() {
      for (let attempt = 0; attempt < timing.attempts && !isEnded; attempt += 1) {
        if (attempt) {
          detach()
          await delay(timing.retryMs)
        }
        if (!socket) attaching = attach()
        await Promise.race([attaching, ended.promise, delay(timing.waitMs)])
        if (socket?.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'session.close' }))
          await Promise.race([ended.promise, delay(timing.waitMs)])
        }
        if (!isEnded) await hangUp()
      }
      return isEnded
    },
  }
}
