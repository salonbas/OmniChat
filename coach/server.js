import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import http from 'node:http'
import { homedir } from 'node:os'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { renderNote, writeNotes } from './lib/notes.js'
import { openLiveSession } from './lib/openai-live.js'
import { nextLine } from './lib/partner.js'
import { LEVELS, buildPlan } from './lib/plan.js'
import { pickDue, reschedule } from './lib/recycle.js'
import { openStore } from './lib/store.js'
import { loadTopics } from './lib/topics.js'

const PUBLIC_DIR = fileURLToPath(new URL('./public/', import.meta.url))
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
const BODY_LIMIT = 1_000_000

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

const readTurns = (turns, roles = ['user', 'assistant']) => {
  const valid = Array.isArray(turns) && turns.every((turn) => roles.includes(turn?.role) && typeof turn.text === 'string')
  if (!valid) throw new HttpError(400, 'Turns are missing or malformed')
  return turns.filter((turn) => turn.text.trim())
}

/** voice 是 public/voices/ 裡的檔名。live 是 { key, baseUrl }，只有 openai-live 需要。 */
export function createCoach({
  dir,
  topicsDir,
  live,
  voice = live ? 'openai-live' : 'browser',
  writer = voice === 'mock' ? 'demo' : 'claude',
  explainIn,
  now = () => new Date(),
}) {
  const store = openStore(dir)
  const sessions = new Map()

  const routes = {
    async 'GET /api/setup'() {
      const [topics, items] = await Promise.all([loadTopics(topicsDir), store.readItems()])
      return {
        voice,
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
      const id = randomUUID()
      sessions.set(id, { topic, asked, plan, startedAt: now() })
      return { id, voice, topic: topic.title, goal: topic.goal, phases, asked }
    },

    async 'POST /api/sessions/:id/connect'({ sdp }, id) {
      if (!live) throw new HttpError(409, 'No API key is set')
      if (typeof sdp !== 'string' || !sdp.trim()) throw new HttpError(400, 'An SDP offer is required')
      try {
        return { sdp: await openLiveSession({ ...live, plan: sessions.get(id).plan, sdp }) }
      } catch (error) {
        throw new HttpError(502, error.message)
      }
    },

    async 'POST /api/sessions/:id/reply'({ log }, id, signal) {
      try {
        return { text: await nextLine({ plan: sessions.get(id).plan, log: readTurns(log, ['app', 'user', 'assistant']), signal }) }
      } catch (error) {
        throw error.status ? error : new HttpError(502, error.message)
      }
    },

    async 'POST /api/sessions/:id/finish'({ turns: rawTurns }, id) {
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
    const name = `${startedAt.toLocaleString('sv-SE').replace(/\D+/g, '-')}-${topic.id.replace(/[^\w-]+/g, '-')}`
    const note = { title: topic.title, startedAt, turns, asked }
    // 先存逐字稿。筆記要靠外部模型，失敗時對話內容不能跟著不見。
    const path = await store.writeNote(name, renderNote(note))
    try {
      const notes = await writeNotes({ writer, topic, asked, turns, explainIn })
      const before = await store.readItems()
      const items = reschedule({ items: before, asked, notes, now: now() })
      const known = new Set(before.map((item) => item.id))
      const next = items.filter((item) => !known.has(item.id))
      await store.writeNote(name, renderNote({ ...note, notes, next }))
      await store.writeItems(items)
      sessions.delete(id)
      return { path, notes, next }
    } catch (error) {
      throw new HttpError(502, `${error.message} The transcript is saved in ${path}.`)
    }
  }

  async function handleApi(request, path, signal) {
    const [, id, action] = path.match(/^\/api\/sessions\/([\w-]+)\/(\w+)$/) ?? []
    const route = routes[`${request.method} ${id ? `/api/sessions/:id/${action}` : path}`]
    if (!route) throw new HttpError(404, 'Not found')
    const body = request.method === 'POST' ? await readJson(request) : undefined
    if (id && !sessions.has(id)) throw new HttpError(404, 'This session is gone. Start a new one.')
    return route(body, id, signal)
  }

  // 只綁 127.0.0.1 擋不住使用者開的其他網頁：檢查 Host 防 DNS rebinding，檢查 Origin 防跨站送出。
  function assertLocal(request) {
    const host = request.headers.host ?? ''
    if (!/^(localhost|127\.0\.0\.1):\d+$/.test(host)) throw new HttpError(403, 'Open this page on localhost')
    if (request.method !== 'GET' && request.headers.origin !== `http://${host}`) throw new HttpError(403, 'Unexpected origin')
  }

  return http.createServer(async (request, response) => {
    const reply = (status, type, body) => {
      response.writeHead(status, {
        'Content-Type': `${type}; charset=utf-8`,
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'self'; img-src data:",
      })
      response.end(body)
    }
    // 學習者又開口時，瀏覽器會取消還沒用到的回答，這裡跟著停掉 Claude。
    const gone = new AbortController()
    response.on('close', () => gone.abort())
    try {
      assertLocal(request)
      const { pathname } = new URL(request.url, 'http://localhost')
      if (pathname.startsWith('/api/')) return reply(200, 'application/json', JSON.stringify(await handleApi(request, pathname, gone.signal)))

      const file = pathname === '/' ? 'index.html' : pathname.slice(1)
      if (!/^(\w[\w-]*\/)?\w[\w-]*\.(html|js|css)$/.test(file)) throw new HttpError(404, 'Not found')
      reply(200, MIME[extname(file)], await readPublic(file))
    } catch (error) {
      if (!error.status) console.error(error)
      reply(error.status ?? 500, 'application/json', JSON.stringify({ error: error.message }))
    }
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const home = join(homedir(), '.config/omnichat')
  const { values } = parseArgs({
    options: {
      port: { type: 'string', default: '4173' },
      dir: { type: 'string', default: join(home, 'coach') },
      topics: { type: 'string' },
      'explain-in': { type: 'string', default: 'Traditional Chinese' },
      demo: { type: 'boolean', default: false },
    },
  })
  const keyFile = join(home, 'coach.env')
  if (existsSync(keyFile)) process.loadEnvFile(keyFile)
  const { OPENAI_API_KEY: key, OPENAI_BASE_URL: baseUrl } = process.env
  const live = key && !values.demo ? { key, baseUrl } : undefined
  const voice = values.demo ? 'mock' : undefined

  // 示範台詞產生的回收項目另外放，不能混進真的練習紀錄。
  const dir = values.demo ? join(values.dir, 'demo') : values.dir
  createCoach({ dir, topicsDir: values.topics, live, voice, explainIn: values['explain-in'] }).listen(Number(values.port), '127.0.0.1', () =>
    console.log(`Open http://localhost:${values.port}${values.demo ? ' (demo)' : ''}`),
  )
}
