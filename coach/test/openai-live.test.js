// 沒有 key，所以沒連過真的服務。事件與欄位照官方文件：
// https://developers.openai.com/api/docs/guides/voice-webrtc?api=live
// https://developers.openai.com/api/docs/guides/live-conversations
// https://developers.openai.com/api/docs/guides/voice-server-controls?api=live
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { connect } from '../public/voices/openai-live.js'
import { createCoach } from '../server.js'

const listen = async (t, server) => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  return `http://localhost:${server.address().port}`
}

const textFrame = (event) => {
  const payload = Buffer.from(JSON.stringify(event))
  return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
}
const readFrame = (frame) => {
  const mask = frame.subarray(2, 6)
  return Buffer.from(frame.subarray(6, 6 + (frame[1] & 0x7f)).map((byte, index) => byte ^ mask[index % 4])).toString()
}

/** 假的 OpenAI。active 是還在計費的 session，peak 是同時最多幾條。 */
function fakeOpenAI(answer, { sideband = 'ok', hangup = 200, gate } = {}) {
  const upstream = { sideband, hangup, requests: [], active: new Set(), peak: 0, attached: [], hangups: [], sockets: new Map() }
  upstream.finish = (id, reason) => {
    upstream.active.delete(id)
    upstream.sockets.get(id)?.end(textFrame({ type: 'session.closed', reason }))
  }
  const server = http.createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const hung = request.url.match(/\/live\/sessions\/(.+)\/hangup$/)?.[1]
    if (hung) {
      upstream.hangups.push({ id: hung, authorization: request.headers.authorization })
      if (upstream.hangup === 200) upstream.finish(hung, 'close_requested')
      return response.writeHead(upstream.hangup).end()
    }
    upstream.requests.push({ url: request.url, authorization: request.headers.authorization, body: JSON.parse(body) })
    await gate
    const result = structuredClone(answer.body)
    if (result.session) {
      result.session.id = `live_${upstream.requests.length}`
      upstream.active.add(result.session.id)
      upstream.peak = Math.max(upstream.peak, upstream.active.size)
    }
    response.writeHead(answer.status).end(JSON.stringify(result))
  })
  server.on('upgrade', (request, socket) => {
    socket.on('error', () => {})
    const id = request.url.match(/^\/v1\/live\/sessions\/(.+)\/attach$/)?.[1]
    if (upstream.sideband === 'refuse' || !upstream.active.has(id)) return socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n')
    upstream.attached.push({ id, authorization: request.headers.authorization })
    upstream.sockets.set(id, socket)
    const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.on('data', (frame) => {
      if ((frame[0] & 0x0f) === 8) return socket.end()
      if (upstream.sideband === 'ok' && JSON.parse(readFrame(frame)).type === 'session.close') upstream.finish(id, 'close_requested')
    })
  })
  server.on('close', () => upstream.sockets.forEach((socket) => socket.destroy()))
  return { server, upstream }
}

const until = async (check, what) => {
  for (let tries = 0; !check(); tries += 1) {
    assert.ok(tries < 200, `timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function startCoach(t, answer, { baseSuffix = '/v1', key = 'test-key', coachOptions = {}, openai: behaviour } = {}) {
  const { server: openai, upstream } = fakeOpenAI(answer, behaviour)
  const { requests } = upstream
  const baseUrl = `${await listen(t, openai)}${baseSuffix}`
  const origin = await listen(
    t,
    createCoach({ dir: await mkdtemp(join(tmpdir(), 'coach-')), live: { key, baseUrl }, closeTiming: { attempts: 2, waitMs: 100, retryMs: 5 }, ...coachOptions }),
  )
  const post = async (path, body) => {
    const response = await fetch(origin + path, { method: 'POST', headers: { origin }, body: JSON.stringify(body) })
    return { status: response.status, body: await response.json() }
  }
  const begin = (minutes = 5) => post('/api/sessions', { topicId: 'story', level: 'B1', minutes })
  const session = await begin()
  return {
    openai,
    origin,
    requests,
    upstream,
    post,
    begin,
    session: session.body,
    offer: (sdp, id = session.body.id) => post(`/api/sessions/${id}/connect`, { sdp }),
  }
}

test('server 用文件的格式開 session，瀏覽器只拿到 SDP answer', async (t) => {
  const { requests, session, offer } = await startCoach(t, {
    status: 201,
    body: { session: { id: 'live_123' }, transport: { type: 'webrtc', sdp: 'answer-sdp' } },
  })
  assert.equal(session.voice, 'openai-live')
  assert.deepEqual(await offer('offer-sdp'), { status: 200, body: { sdp: 'answer-sdp' } })

  const [{ url, authorization, body }] = requests
  assert.equal(url, '/v1/live/sessions')
  assert.equal(authorization, 'Bearer test-key')
  assert.deepEqual(body.transport, { type: 'webrtc', sdp: 'offer-sdp' })
  const { instructions, input, ...rest } = body.session
  assert.deepEqual(rest, { model: 'gpt-live-1.2', speech_eagerness: 'low', delegation: { type: 'client' } })
  assert.match(instructions, /Delegation policy:/)
  assert.equal(input[0].role, 'developer')
  assert.equal(input[0].content[0].type, 'input_text')
})

test('OpenAI 拒絕時說明原因，而且不洩漏 key', async (t) => {
  const { offer } = await startCoach(t, { status: 401, body: { error: { message: 'Incorrect API key provided: test-key' } } })
  assert.deepEqual(await offer('offer-sdp'), { status: 502, body: { error: 'OpenAI rejected the API key. Check OPENAI_API_KEY.' } })
})

test('連不到 OpenAI 時說明原因與該檢查什麼', async (t) => {
  const { openai, offer } = await startCoach(t)
  await new Promise((resolve) => openai.close(resolve))
  assert.deepEqual(await offer('offer-sdp'), {
    status: 502,
    body: { error: 'Could not reach OpenAI (ECONNREFUSED). Check your internet connection, and OPENAI_BASE_URL if you set it.' },
  })
})

test('baseUrl 尾端有多餘斜線時仍打到正確的 /live/sessions 路徑', async (t) => {
  const { requests, offer } = await startCoach(
    t,
    { status: 201, body: { session: { id: 'live_123' }, transport: { type: 'webrtc', sdp: 'answer-sdp' } } },
    { baseSuffix: '/v1///' },
  )
  assert.deepEqual(await offer('offer-sdp'), { status: 200, body: { sdp: 'answer-sdp' } })
  assert.equal(requests[0].url, '/v1/live/sessions')
})

test('非 401 錯誤訊息若回顯 API key（含 URL-encoded），須遮罩不回傳給瀏覽器', async (t) => {
  const secret = 'sk-live/secret+9876'
  const encoded = encodeURIComponent(secret)
  const { offer } = await startCoach(
    t,
    { status: 403, body: { error: { message: `Proxy rejected Bearer ${secret} (url=${encoded})` } } },
    { key: secret },
  )
  const res = await offer('offer-sdp')
  assert.equal(res.status, 502)
  assert.doesNotMatch(res.body.error, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.doesNotMatch(res.body.error, new RegExp(encoded.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(res.body.error, /\[REDACTED\]/)
})

test('同一 session 只能 connect 一次（409），全域同時只准 1 條 live 連線', async (t) => {
  const { requests, begin, offer, post, session } = await startCoach(t, {
    status: 201,
    body: { session: { id: 'live_123' }, transport: { type: 'webrtc', sdp: 'answer-sdp' } },
  })

  // 1) 同一個 session 重複或併發 connect，只成功一次，其餘 409
  const [first, dup] = await Promise.all([offer('offer-1'), offer('offer-2')])
  assert.deepEqual([first.status, dup.status].sort(), [200, 409])
  assert.equal(requests.length, 1)

  // 2) 全域已有活躍 live 連線時，新 session 的 connect 回 409
  const second = (await begin()).body
  const blocked = await offer('offer-3', second.id)
  assert.equal(blocked.status, 409)
  assert.equal(requests.length, 1)

  // 3) 第一場關閉後，第二場（或新場次）才允許 connect
  assert.equal((await post(`/api/sessions/${session.id}/close`, {})).status, 200)
  const third = (await begin()).body
  const allowed = await offer('offer-4', third.id)
  assert.equal(allowed.status, 200)
  assert.equal(requests.length, 2)
})

const STARTED = { status: 201, body: { session: { id: 'live_1' }, transport: { type: 'webrtc', sdp: 'answer-sdp' } } }

test('時長上限到期時由伺服器結束 OpenAI 的 session，瀏覽器沒反應也一樣，而且不會兩條同時計費', async (t) => {
  const { origin, upstream, begin, offer, session } = await startCoach(t, STARTED, { coachOptions: { maxLiveMs: 80 } })
  assert.equal((await offer('offer-sdp')).status, 200)
  assert.deepEqual([...upstream.active], ['live_1'])

  // 只聽 SSE，不送 /close 也不送 /finish
  const events = await (await fetch(`${origin}/api/sessions/${session.id}/events`)).text()
  assert.match(events, /event: expire\ndata: {"reason":"server_time_limit"}/)
  await until(() => upstream.active.size === 0, 'the server to end the OpenAI session')
  assert.deepEqual(upstream.attached, [{ id: 'live_1', authorization: 'Bearer test-key' }])

  const next = (await begin()).body
  assert.equal((await offer('offer-next', next.id)).status, 200)
  assert.equal(upstream.peak, 1)
})

test('/close 與 /finish 也由伺服器結束 OpenAI 的 session，接著的新場次等它結束才開', async (t) => {
  const { upstream, begin, offer, post, session } = await startCoach(t, STARTED)
  let id = session.id
  for (const [action, body] of [['close', {}], ['finish', { turns: [] }]]) {
    assert.equal((await offer('offer-sdp', id)).status, 200)
    await post(`/api/sessions/${id}/${action}`, body)
    id = (await begin()).body.id
  }
  assert.equal((await offer('offer-sdp', id)).status, 200)
  assert.deepEqual([...upstream.active], ['live_3'])
  assert.equal(upstream.peak, 1)
})

test('還在等 OpenAI 回應時就關頁，session 一開好就由伺服器結束', async (t) => {
  const { promise: gate, resolve: openGate } = Promise.withResolvers()
  const { upstream, requests, offer, post, session } = await startCoach(t, STARTED, { openai: { gate } })
  const offering = offer('offer-sdp')
  await until(() => requests.length === 1, 'the offer to reach OpenAI')
  await post(`/api/sessions/${session.id}/close`, {})
  openGate()
  assert.equal((await offering).status, 409)
  await until(() => upstream.attached.length && upstream.active.size === 0, 'the server to end the OpenAI session')
})

test('OpenAI 自己結束 session 時，沒有瀏覽器通知也會放鎖', async (t) => {
  const { upstream, begin, offer } = await startCoach(t, STARTED)
  await offer('offer-sdp')
  await until(() => upstream.sockets.has('live_1'), 'the sideband')
  upstream.finish('live_1', 'remote_hangup')
  const next = (await begin()).body
  await until(() => upstream.sockets.get('live_1').destroyed, 'the sideband to close')
  assert.equal((await offer('offer-next', next.id)).status, 200)
  assert.deepEqual(upstream.hangups, [])
})

test('sideband 接不上或沒有回 session.closed 時改用 hangup', async (t) => {
  for (const sideband of ['refuse', 'silent']) {
    const { upstream, begin, offer, post, session } = await startCoach(t, STARTED, { openai: { sideband } })
    await offer('offer-sdp')
    await post(`/api/sessions/${session.id}/close`, {})
    assert.equal((await offer('offer-next', (await begin()).body.id)).status, 200, sideband)
    assert.deepEqual(upstream.hangups, [{ id: 'live_1', authorization: 'Bearer test-key' }])
    assert.equal(upstream.peak, 1)
  }
})

test('無法確認 OpenAI 已結束時維持鎖住，並在畫面與 log 說明；下一次開始會再試', async (t) => {
  const log = t.mock.method(console, 'error', () => {})
  const { origin, upstream, requests, begin, offer, post, session } = await startCoach(t, STARTED, {
    openai: { sideband: 'refuse', hangup: 404 },
  })
  await offer('offer-sdp')
  await post(`/api/sessions/${session.id}/close`, {})
  const next = (await begin()).body
  const blocked = await offer('offer-next', next.id)
  assert.equal(blocked.status, 409)
  assert.match(blocked.body.error, /may still be billing/)
  assert.equal(requests.length, 1)
  assert.match((await (await fetch(`${origin}/api/setup`)).json()).liveWarning, /may still be billing/)
  assert.match(log.mock.calls[0].arguments[0], /may still be billing/)

  upstream.hangup = 200
  assert.equal((await offer('offer-next', next.id)).status, 200)
  assert.equal(upstream.peak, 1)
  assert.equal((await (await fetch(`${origin}/api/setup`)).json()).liveWarning, null)
})

test('sideband 還開著時 hangup 回 404 不算結束', async (t) => {
  t.mock.method(console, 'error', () => {})
  const { upstream, begin, offer, post, session } = await startCoach(t, STARTED, { openai: { sideband: 'silent', hangup: 404 } })
  await offer('offer-sdp')
  await until(() => upstream.sockets.has('live_1'), 'the sideband')
  await post(`/api/sessions/${session.id}/close`, {})
  assert.equal((await offer('offer-next', (await begin()).body.id)).status, 409)
  assert.equal(upstream.peak, 1)
})

test('關分頁的 /close 比 /connect 先到時，不會再開出沒人用的 session', async (t) => {
  const { requests, begin, offer, post, session } = await startCoach(t, STARTED)
  await post(`/api/sessions/${session.id}/close`, {})
  assert.equal((await offer('offer-sdp')).status, 409)
  assert.equal(requests.length, 0)
  assert.equal((await offer('offer-next', (await begin()).body.id)).status, 200)
})

test('sideband 曾接上又斷線，之後 OpenAI 說沒有這個 session，就當作已結束', async (t) => {
  const { upstream, begin, offer, post, session } = await startCoach(t, STARTED, { openai: { hangup: 404 } })
  await offer('offer-sdp')
  await until(() => upstream.sockets.has('live_1'), 'the sideband')
  upstream.active.clear()
  upstream.sockets.get('live_1').destroy()
  await post(`/api/sessions/${session.id}/close`, {})
  assert.equal((await offer('offer-next', (await begin()).body.id)).status, 200)
})

test('瀏覽器已收到 session.closed 時直接放鎖，不再問 OpenAI', async (t) => {
  const { upstream, begin, offer, post, session } = await startCoach(t, STARTED, { openai: { sideband: 'refuse', hangup: 500 } })
  await offer('offer-sdp')
  await post(`/api/sessions/${session.id}/close`, { ended: true })
  assert.equal((await offer('offer-next', (await begin()).body.id)).status, 200)
  assert.deepEqual(upstream.hangups, [])
})

/** 真的 adapter 接真的 coach server，只有 WebRTC 是假的。setRemote 決定收到 SDP answer 之後發生什麼事。 */
function startBrowser(t, { origin, session }, setRemote) {
  const realFetch = globalThis.fetch
  const original = Object.fromEntries(
    ['RTCPeerConnection', 'Audio', 'EventSource', 'addEventListener', 'removeEventListener'].map((name) => [name, globalThis[name]]),
  )
  const pagehide = new Set()
  const closes = []
  const channel = { readyState: 'open', send() {} }
  class Peer {
    iceGatheringState = 'complete'
    localDescription = { sdp: 'offer-sdp' }
    addTrack() {}
    createDataChannel() {
      return channel
    }
    async createOffer() {}
    async setLocalDescription() {}
    async setRemoteDescription() {
      await setRemote({ channel, hide: () => pagehide.forEach((listener) => listener()) })
    }
    close() {}
  }
  Object.assign(globalThis, {
    RTCPeerConnection: Peer,
    Audio: class {},
    EventSource: undefined,
    addEventListener: (type, listener) => type === 'pagehide' && pagehide.add(listener),
    removeEventListener: (type, listener) => pagehide.delete(listener),
    fetch: (url, init) => {
      if (String(url).startsWith('http')) return realFetch(url, init)
      if (url.endsWith('/close')) closes.push(init)
      return realFetch(origin + url, { ...init, headers: { origin } })
    },
  })
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [], getAudioTracks: () => [] }) },
  })
  t.after(() => Object.assign(globalThis, original, { fetch: realFetch }))
  return { closes, pagehide, connecting: connect({ id: session.id }, { onTranscript() {}, onStatus() {}, onClosed() {} }) }
}

for (const [name, setRemote, message] of [
  ['OpenAI 先送 error', ({ channel }) => channel.onmessage({ data: JSON.stringify({ type: 'error', error: { message: 'boom' } }) }), /boom/],
  ['setRemoteDescription 出錯', () => Promise.reject(new Error('bad answer')), /bad answer/],
  ['data channel 提早關', ({ channel }) => channel.onclose(), /closed before it started/],
  ['關頁', ({ hide }) => hide(), /page was closed/],
]) {
  test(`/connect 成功後啟動失敗（${name}）：結束 OpenAI 的 session，馬上可以重試`, { timeout: 5_000 }, async (t) => {
    const coach = await startCoach(t, STARTED)
    const { connecting, closes, pagehide } = startBrowser(t, coach, setRemote)
    await assert.rejects(connecting, message)
    assert.deepEqual(closes.map(({ method, keepalive, body }) => ({ method, keepalive, body })), [{ method: 'POST', keepalive: true, body: '{"ended":false}' }])
    assert.equal(pagehide.size, 0)

    assert.equal((await coach.offer('offer-retry', (await coach.begin()).body.id)).status, 200)
    assert.equal(coach.upstream.peak, 1)
  })
}

test('20 秒沒收到 session.started 時也通知伺服器結束', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const starting = startVoice(t, { startEvent: { type: 'session.usage.updated' } })
  const rejected = assert.rejects(starting, /did not start in time/)
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve))
  t.mock.timers.tick(20_000)
  await rejected
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [url] }) => url), ['/api/sessions/abc/connect', '/api/sessions/abc/close'])
})

async function startVoice(t, { startEvent = { type: 'session.started', session: { id: 'live_123' } } } = {}) {
  const sent = []
  const channel = { readyState: 'open', send: (data) => sent.push(JSON.parse(data)) }
  const receive = (event) => channel.onmessage({ data: JSON.stringify(event) })
  const track = { stop: t.mock.fn() }
  const microphone = { getTracks: () => [track], getAudioTracks: () => [track] }
  let peer
  class FakePeer {
    connectionState = 'connected'
    iceGatheringState = 'complete'
    localDescription = { sdp: 'offer-sdp' }
    constructor() {
      peer = this
    }
    addTrack() {}
    createDataChannel(label) {
      assert.equal(label, 'oai-events')
      return channel
    }
    async createOffer() {}
    async setLocalDescription() {}
    async setRemoteDescription(answer) {
      assert.deepEqual(answer, { type: 'answer', sdp: 'answer-sdp' })
      queueMicrotask(() => receive(startEvent))
    }
    close = t.mock.fn(() => channel.onclose())
  }
  Object.assign(globalThis, { RTCPeerConnection: FakePeer, Audio: class {} })
  t.mock.method(globalThis, 'fetch', async () => Response.json({ sdp: 'answer-sdp' }))
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => microphone } })

  const heard = []
  const onClosed = t.mock.fn()
  const voice = await connect({ id: 'abc' }, { onTranscript: (piece) => heard.push(piece), onStatus() {}, onClosed })
  return { voice, sent, heard, channel, peer, receive, track, onClosed }
}

test('adapter 收發文件裡的事件：開始、字幕、換階段、委派、結束', async (t) => {
  const { voice, sent, heard, receive, track, onClosed } = await startVoice(t)
  assert.deepEqual(sent, [])

  receive({ type: 'session.input_transcript.delta', event_id: 'event_1', delta: 'What is', start_ms: 1000, end_ms: 1200 })
  receive({ type: 'session.output_transcript.delta', event_id: 'event_2', delta: 'Sure', start_ms: 1100, end_ms: 1300 })
  assert.deepEqual(heard, [
    { role: 'user', delta: 'What is', startMs: 1000, endMs: 1200 },
    { role: 'assistant', delta: 'Sure', startMs: 1100, endMs: 1300 },
  ])

  voice.steer({ id: 'retell', steer: 'Round 1 is over.' })
  receive({ type: 'session.delegation.created', event_id: 'event_3', offset_ms: 1000, delegation: { id: 'item_9', type: 'delegation', target: 'client' } })
  assert.deepEqual(sent[0], { type: 'session.instructions.append', event_id: 'phase_retell', delegation_id: null, content: 'Round 1 is over.' })
  assert.deepEqual([sent[1].type, sent[1].delegation_id], ['session.commentary.append', 'item_9'])

  const stopped = voice.stop()
  assert.deepEqual(sent[2], { type: 'session.close' })
  assert.equal(track.stop.mock.callCount(), 0)
  receive({ type: 'session.output_transcript.delta', event_id: 'event_4', delta: ' bye', start_ms: 1400, end_ms: 1500 })
  receive({ type: 'session.closed', reason: 'close_requested', usage: { seconds: 12 } })
  await stopped
  assert.equal(heard.length, 3)
  assert.equal(track.stop.mock.callCount(), 1)
  assert.equal(onClosed.mock.callCount(), 1)
})

test('服務端提早結束或斷線時，把原因交給畫面', async (t) => {
  const closed = (reason) => ({ receive }) => receive({ type: 'session.closed', reason, usage: { seconds: 12 } })
  for (const [end, message] of [
    [closed('expired'), 'OpenAI ended the conversation: it reached the time limit.'],
    [closed('content'), 'OpenAI ended the conversation: its safety filter stopped it.'],
    [closed('connection_lost'), 'The conversation ended early: the connection to OpenAI was lost.'],
    [({ channel }) => channel.onclose(), 'The conversation ended early: the connection to OpenAI was lost.'],
    [closed('remote_hangup'), 'OpenAI ended the conversation early (remote_hangup).'],
    [closed(undefined), 'OpenAI ended the conversation early.'],
    [closed(''), 'OpenAI ended the conversation early.'],
  ]) {
    const voice = await startVoice(t)
    end(voice)
    assert.deepEqual(voice.onClosed.mock.calls.map((call) => call.arguments), [[message]])
  }
})

test('peer 進入 closed 立刻結束；disconnected 逾時才結束、切回 connected 則取消計時', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })

  const closedCase = await startVoice(t)
  closedCase.peer.connectionState = 'closed'
  closedCase.peer.onconnectionstatechange()
  assert.deepEqual(closedCase.onClosed.mock.calls.map((call) => call.arguments), [
    ['The conversation ended early: the connection to OpenAI was lost.'],
  ])

  const recoveredCase = await startVoice(t)
  recoveredCase.peer.connectionState = 'disconnected'
  recoveredCase.peer.onconnectionstatechange()
  t.mock.timers.tick(5_000)
  assert.equal(recoveredCase.onClosed.mock.callCount(), 0)
  recoveredCase.peer.connectionState = 'connected'
  recoveredCase.peer.onconnectionstatechange()
  t.mock.timers.tick(10_000)
  assert.equal(recoveredCase.onClosed.mock.callCount(), 0)

  const droppedCase = await startVoice(t)
  droppedCase.peer.connectionState = 'disconnected'
  droppedCase.peer.onconnectionstatechange()
  t.mock.timers.tick(6_000)
  assert.deepEqual(droppedCase.onClosed.mock.calls.map((call) => call.arguments), [
    ['The conversation ended early: the connection to OpenAI was lost.'],
  ])
})

test('壞 JSON 或缺少欄位（error.message / delegation.id）不會讓 adapter 崩潰', async (t) => {
  t.mock.method(console, 'error', () => {})
  const { channel, receive, sent } = await startVoice(t)

  assert.doesNotThrow(() => channel.onmessage({ data: '{bad json' }))
  assert.doesNotThrow(() => receive({ type: 'error' }))
  assert.doesNotThrow(() => receive({ type: 'session.delegation.created' }))
  assert.deepEqual(sent, [])

  await assert.rejects(startVoice(t, { startEvent: { type: 'error' } }), /Unknown error/)
})

test('data channel 未開啟時 stop() 立刻釋放資源，不再空等 15 秒', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { voice, channel, track } = await startVoice(t)
  channel.readyState = 'closing'
  let finished = false
  const stopping = voice.stop().then(() => (finished = true))
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(finished, true)
  assert.equal(track.stop.mock.callCount(), 1)
  await stopping
})

test('前端 adapter 收到伺服器 SSE expire 時，主動送 session.close 並釋放資源', async (t) => {
  const listeners = new Map()
  const closeEs = t.mock.fn()
  class FakeEventSource {
    constructor(url) {
      this.url = url
    }
    addEventListener(type, fn) {
      listeners.set(type, fn)
    }
    close() {
      closeEs()
    }
  }
  const origES = globalThis.EventSource
  globalThis.EventSource = FakeEventSource
  t.after(() => (globalThis.EventSource = origES))

  const { sent, track, peer, onClosed } = await startVoice(t)
  assert.ok(listeners.has('expire'), 'adapter should subscribe to SSE expire event')
  listeners.get('expire')({ data: JSON.stringify({ reason: 'server_time_limit' }) })

  assert.deepEqual(sent, [{ type: 'session.close' }])
  assert.equal(track.stop.mock.callCount(), 1)
  assert.equal(peer.close.mock.callCount(), 1)
  assert.equal(closeEs.mock.callCount(), 1)
  assert.deepEqual(onClosed.mock.calls.map((call) => call.arguments), [
    ['The server ended the conversation: it reached the session time limit.'],
  ])
})
