// 沒有 key，所以沒連過真的服務。事件與欄位照官方文件：
// https://developers.openai.com/api/docs/guides/voice-webrtc?api=live
// https://developers.openai.com/api/docs/guides/live-conversations
import assert from 'node:assert/strict'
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

async function startCoach(t, answer, { baseSuffix = '/v1', key = 'test-key', coachOptions = {} } = {}) {
  const requests = []
  const openai = http.createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    requests.push({ url: request.url, authorization: request.headers.authorization, body: JSON.parse(body) })
    response.writeHead(answer.status).end(JSON.stringify(answer.body))
  })
  const baseUrl = `${await listen(t, openai)}${baseSuffix}`
  const origin = await listen(
    t,
    createCoach({ dir: await mkdtemp(join(tmpdir(), 'coach-')), live: { key, baseUrl }, ...coachOptions }),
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

test('伺服器端時長上限到期時，主動透過 SSE 推送 expire 並釋放全域連線', async (t) => {
  const { origin, requests, begin, offer, session } = await startCoach(
    t,
    {
      status: 201,
      body: { session: { id: 'live_123' }, transport: { type: 'webrtc', sdp: 'answer-sdp' } },
    },
    { coachOptions: { maxLiveMs: 80 } },
  )

  assert.equal((await offer('offer-sdp')).status, 200)

  // 訂閱 SSE，等待伺服器端主動推送 expire 事件
  const sseRes = await fetch(`${origin}/api/sessions/${session.id}/events`)
  assert.equal(sseRes.status, 200)
  const sseText = await sseRes.text()
  assert.match(sseText, /event: expire/)
  assert.match(sseText, /server_time_limit/)

  // 到期後全域鎖已釋放，新場次可以直接 connect
  const next = (await begin()).body
  assert.equal((await offer('offer-next', next.id)).status, 200)
  assert.equal(requests.length, 2)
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
