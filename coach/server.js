import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import http from 'node:http'
import { homedir } from 'node:os'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, parseEnv } from 'node:util'
import { NOTES_MODEL, renderNote, writeNotes } from './lib/notes.js'
import { DEFAULT_BASE_URL, LIVE_MODEL, LIVE_RATE, openLiveSession, redactKey, superviseLiveSession } from './lib/openai-live.js'
import { LEVELS, buildPlan } from './lib/plan.js'
import { pickDue, reschedule } from './lib/recycle.js'
import { openStore } from './lib/store.js'
import { loadTopics } from './lib/topics.js'

const PUBLIC_DIR = fileURLToPath(new URL('./public/', import.meta.url))
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
const BODY_LIMIT = 1_000_000
const SESSION_TTL_MS = 2 * 60 * 60 * 1000
const MAX_SESSIONS = 50
const DEFAULT_LIVE_GRACE_MS = 30_000
const UNCONFIRMED_END =
  'OpenAI did not confirm that the last conversation ended, so it may still be billing. Close every other coach tab and try again. If this stays, restart the coach.'

const customBaseUrlOf = (baseUrl) => {
  const normalized = (baseUrl || '').replace(/\/+$/, '')
  return normalized && normalized !== DEFAULT_BASE_URL ? normalized : null
}

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

async function readJson(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > BODY_LIMIT) throw new HttpError(413, 'Request is too large')
    chunks.push(chunk)
  }
  try {
    return { ...JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  } catch {
    throw new HttpError(400, 'Request is not valid JSON')
  }
}

async function readPublic(file) {
  try {
    return await readFile(join(PUBLIC_DIR, file))
  } catch (error) {
    throw error.code === 'ENOENT' ? new HttpError(404, 'Not found') : error
  }
}

const readTurns = (turns) => {
  const valid =
    Array.isArray(turns) &&
    turns.every((turn) => ['user', 'assistant'].includes(turn?.role) && typeof turn.text === 'string')
  if (!valid) throw new HttpError(400, 'Turns are missing or malformed')
  return turns.filter((turn) => turn.text.trim())
}

/** live 是 { key, baseUrl }。沒給就用示範語音。 */
export function createCoach({
  dir,
  topicsDir,
  live,
  writer = live ? 'claude' : 'demo',
  explainIn,
  now = () => new Date(),
  liveGraceMs = DEFAULT_LIVE_GRACE_MS,
  maxLiveMs,
  closeTiming,
}) {
  const voice = live ? 'openai-live' : 'mock'
  const billing = live
    ? {
        model: LIVE_MODEL,
        rate: LIVE_RATE,
        notesModel: NOTES_MODEL,
        baseUrl: customBaseUrlOf(live.baseUrl),
      }
    : null
  const store = openStore(dir)
  const sessions = new Map()
  let activeLive = null
  let recycleQueue = Promise.resolve()

  // 序列化 recycle.json 的讀改寫，避免跨場次同時結算互相覆寫。
  const withRecycleLock = (task) => {
    const run = recycleQueue.then(task)
    recycleQueue = run.catch(() => {})
    return run
  }

  function freeLive(current) {
    clearTimeout(current.timer)
    if (activeLive === current) activeLive = null
  }

  // 上游確認結束才放鎖，否則新的一場會跟還在計費的舊場重疊。所有收尾都走這裡，失敗後再呼叫就是重試。
  function endLive(current) {
    clearTimeout(current.timer)
    const end = async (upstream) => {
      current.unconfirmed = !(await upstream.end())
      if (current.unconfirmed) console.error(UNCONFIRMED_END)
    }
    current.ending ??= current.upstream.then(end, () => {}).finally(() => (current.ending = null))
    return current.ending
  }

  function closeStreams(session, payload) {
    for (const stream of session.streams) {
      if (payload) stream.write(payload)
      stream.end()
    }
    session.streams.clear()
  }

  function closeLive(id) {
    const session = sessions.get(id)
    // 關分頁時 /close 可能比 /connect 先到，之後才到的 /connect 不能再開一條沒人用的 session。
    session.connected = true
    closeStreams(session)
    if (activeLive?.id === id) endLive(activeLive)
  }

  function expireLive(current) {
    current.session.liveExpired = true
    closeStreams(current.session, `event: expire\ndata: ${JSON.stringify({ reason: 'server_time_limit' })}\n\n`)
    endLive(current)
  }

  function pruneSessions() {
    const cutoff = now().getTime() - SESSION_TTL_MS
    for (const [id, session] of sessions) {
      if (!session.settling && activeLive?.id !== id && session.startedAt.getTime() <= cutoff) {
        closeStreams(session)
        sessions.delete(id)
      }
    }
    for (const [id, session] of sessions) {
      if (sessions.size < MAX_SESSIONS) break
      if (!session.settling && activeLive?.id !== id) {
        closeStreams(session)
        sessions.delete(id)
      }
    }
  }

  const routes = {
    async 'GET /api/setup'() {
      const [topics, items] = await Promise.all([loadTopics(topicsDir), store.readItems()])
      return {
        voice,
        billing,
        liveWarning: activeLive?.unconfirmed ? UNCONFIRMED_END : null,
        topics: topics.map(({ id, title, goal }) => ({ id, title, goal })),
        levels: Object.keys(LEVELS),
        dueCount: pickDue(items, now()).length,
      }
    },

    async 'POST /api/sessions'({ topicId, level, minutes }) {
      const topic = (await loadTopics(topicsDir)).find((candidate) => candidate.id === topicId)
      if (!topic) throw new HttpError(400, 'Unknown topic')
      if (!Object.hasOwn(LEVELS, level)) throw new HttpError(400, 'Unknown level')
      if (!(minutes >= 2 && minutes <= 30)) throw new HttpError(400, 'Minutes must be between 2 and 30')

      const asked = pickDue(await store.readItems(), now())
      const { phases, ...plan } = buildPlan({ topic, level, due: asked, minutes })
      const plannedMs = Math.round(phases.reduce((sum, phase) => sum + phase.minutes, 0) * 60_000) + liveGraceMs
      const maxDurationMs = typeof maxLiveMs === 'number' ? Math.min(plannedMs, maxLiveMs) : plannedMs
      pruneSessions()
      const id = randomUUID()
      sessions.set(id, {
        topic,
        asked,
        plan,
        startedAt: now(),
        connected: false,
        liveExpired: false,
        maxDurationMs,
        streams: new Set(),
      })
      return { id, voice, topic: topic.title, goal: topic.goal, phases, asked }
    },

    async 'POST /api/sessions/:id/connect'({ sdp }, id) {
      if (!live) throw new HttpError(409, 'No API key is set')
      if (typeof sdp !== 'string' || !sdp.trim()) throw new HttpError(400, 'An SDP offer is required')
      const session = sessions.get(id)
      // 上一場還在收尾就等它；上次沒確認結束就再試一次。
      if (activeLive?.ending || activeLive?.unconfirmed) await endLive(activeLive)
      if (session.connected) throw new HttpError(409, 'This session has already been connected or closed.')
      if (activeLive) throw new HttpError(409, activeLive.unconfirmed ? UNCONFIRMED_END : 'Another live voice session is already active.')

      // 同步佔住單場與全域鎖，防止併發 /connect 同時建立多條計費連線。
      session.connected = true
      const current = { id, session, timer: null, ending: null, unconfirmed: false }
      activeLive = current
      const opening = openLiveSession({ ...live, plan: session.plan, sdp })
      current.upstream = opening.then((opened) =>
        superviseLiveSession({ ...live, id: opened.id, timing: closeTiming, onEnded: () => freeLive(current) }),
      )
      try {
        const [answer] = await Promise.all([opening, current.upstream])
        if (current.ending || activeLive !== current) throw new HttpError(409, 'This session was closed while connecting.')
        current.timer = setTimeout(() => expireLive(current), session.maxDurationMs)
        current.timer.unref?.()
        return { sdp: answer.sdp }
      } catch (error) {
        if (error instanceof HttpError) throw error
        freeLive(current)
        throw new HttpError(502, redactKey(error.message, live.key))
      }
    },

    // ended 表示瀏覽器已經收到 session.closed，不用再向上游確認。
    async 'POST /api/sessions/:id/close'({ ended }, id) {
      if (ended === true && activeLive?.id === id) activeLive.upstream.then((upstream) => upstream.markEnded(), () => {})
      closeLive(id)
      return { ok: true }
    },

    async 'POST /api/sessions/:id/finish'({ turns: rawTurns }, id) {
      closeLive(id)
      const turns = readTurns(rawTurns)
      if (!turns.some((turn) => turn.role === 'user')) throw new HttpError(422, 'You did not say anything, so there is nothing to note.')

      // 結算中又收到一次就共用同一個結果，否則回收次數會多算、筆記會寫兩次。失敗後要能重試，所以清掉。
      const session = sessions.get(id)
      session.settling ??= settle(id, turns).finally(() => (session.settling = undefined))
      return session.settling
    },
  }

  async function settle(id, turns) {
    const { topic, asked, startedAt } = sessions.get(id)
    const name = `${startedAt.toLocaleString('sv-SE').replace(/\D+/g, '-')}-${topic.id.replace(/[^\w-]+/g, '-')}-${id.slice(0, 4)}`
    const note = { title: topic.title, startedAt, turns, asked }
    // 先存逐字稿。筆記要靠外部模型，失敗時對話內容不能跟著不見。
    const path = await store.writeNote(name, renderNote(note))
    try {
      const notes = await writeNotes({ writer, topic, asked, turns, explainIn })
      const next = await withRecycleLock(async () => {
        const before = await store.readItems()
        const items = reschedule({ items: before, asked, notes, now: now() })
        const known = new Set(before.map((item) => item.id))
        const added = items.filter((item) => !known.has(item.id))
        await store.writeNote(name, renderNote({ ...note, notes, next: added }))
        await store.writeItems(items)
        return added
      })
      sessions.delete(id)
      return { path, notes, next }
    } catch (error) {
      throw new HttpError(502, `${error.message} The transcript is saved in ${path}.`)
    }
  }

  async function handleApi(request, path) {
    const [, id, action] = path.match(/^\/api\/sessions\/([\w-]+)\/(\w+)$/) ?? []
    const route = routes[`${request.method} ${id ? `/api/sessions/:id/${action}` : path}`]
    if (!route) throw new HttpError(404, 'Not found')
    const body = request.method === 'POST' ? await readJson(request) : undefined
    if (id && !sessions.has(id)) throw new HttpError(404, 'This session is gone. Start a new one.')
    return route(body, id)
  }

  function handleEvents(request, response, id) {
    const session = sessions.get(id)
    if (!session) throw new HttpError(404, 'This session is gone. Start a new one.')
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    })
    if (session.liveExpired) {
      response.end(`event: expire\ndata: ${JSON.stringify({ reason: 'server_time_limit' })}\n\n`)
      return
    }
    session.streams.add(response)
    response.write(': connected\n\n')
    request.on('close', () => session.streams.delete(response))
  }

  // 只綁 127.0.0.1 擋不住使用者開的其他網頁：檢查 Host 防 DNS rebinding，檢查 Origin 防跨站送出。
  function assertLocal(request) {
    const host = request.headers.host ?? ''
    if (!/^(localhost|127\.0\.0\.1):\d+$/.test(host)) throw new HttpError(403, 'Open this page on localhost')
    if (request.method !== 'GET' && request.headers.origin !== `http://${host}`) throw new HttpError(403, 'Unexpected origin')
  }

  const server = http.createServer(async (request, response) => {
    const reply = (status, type, body) => {
      response.writeHead(status, {
        'Content-Type': `${type}; charset=utf-8`,
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'self'; img-src data:",
      })
      response.end(body)
    }
    try {
      assertLocal(request)
      const { pathname } = new URL(request.url, 'http://localhost')
      const eventMatch = request.method === 'GET' ? pathname.match(/^\/api\/sessions\/([\w-]+)\/events$/) : null
      if (eventMatch) return handleEvents(request, response, eventMatch[1])
      if (pathname.startsWith('/api/')) return reply(200, 'application/json', JSON.stringify(await handleApi(request, pathname)))

      const file = pathname === '/' ? 'index.html' : pathname.slice(1)
      if (!/^(\w[\w-]*\/)?\w[\w-]*\.(html|js|css)$/.test(file)) throw new HttpError(404, 'Not found')
      reply(200, MIME[extname(file)], await readPublic(file))
    } catch (error) {
      const safeMessage = redactKey(error.message ?? 'Internal server error', live?.key)
      if (!error.status) console.error(safeMessage)
      reply(error.status ?? 500, 'application/json', JSON.stringify({ error: safeMessage }))
    }
  })

  server.on('close', () => {
    if (activeLive) {
      activeLive.upstream.then((upstream) => upstream.detach(), () => {})
      freeLive(activeLive)
    }
    for (const session of sessions.values()) closeStreams(session)
  })
  server.billing = billing

  return server
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const home = join(homedir(), '.config/omnichat')
  const { values } = parseArgs({
    options: {
      port: { type: 'string', default: '4173' },
      dir: { type: 'string', default: join(home, 'coach') },
      topics: { type: 'string' },
      'explain-in': { type: 'string', default: 'Traditional Chinese' },
      live: { type: 'boolean', default: false },
    },
  })
  const keyFile = join(home, 'coach.env')
  const fileEnv = existsSync(keyFile) ? parseEnv(readFileSync(keyFile, 'utf8')) : {}
  const key = process.env.OPENAI_API_KEY || fileEnv.OPENAI_API_KEY
  const baseUrl = process.env.OPENAI_BASE_URL || fileEnv.OPENAI_BASE_URL

  if (values.live && !key) {
    console.error('OPENAI_API_KEY is required when using --live. Set it in the environment or ~/.config/omnichat/coach.env.')
    process.exit(1)
  }
  const live = values.live ? { key, baseUrl } : undefined

  // 示範台詞產生的回收項目另外放，不能混進真的練習紀錄。
  const dir = live ? values.dir : join(values.dir, 'demo')
  const server = createCoach({ dir, topicsDir: values.topics, live, explainIn: values['explain-in'] })
  server.listen(Number(values.port), '127.0.0.1', () => {
    const { port } = server.address()
    const info = server.billing
    const mode = info
      ? ` (LIVE — ${info.rate} OpenAI ${info.model} + Claude notes${info.baseUrl ? `, base URL: ${info.baseUrl}` : ''})`
      : ' (demo)'
    console.log(`Open http://localhost:${port}${mode}`)
  })
}
