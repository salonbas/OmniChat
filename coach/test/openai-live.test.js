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

async function startCoach(t, answer) {
  const requests = []
  const openai = http.createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    requests.push({ url: request.url, authorization: request.headers.authorization, body: JSON.parse(body) })
    response.writeHead(answer.status).end(JSON.stringify(answer.body))
  })
  const baseUrl = `${await listen(t, openai)}/v1`
  const origin = await listen(t, createCoach({ dir: await mkdtemp(join(tmpdir(), 'coach-')), live: { key: 'test-key', baseUrl } }))
  const post = async (path, body) => {
    const response = await fetch(origin + path, { method: 'POST', headers: { origin }, body: JSON.stringify(body) })
    return { status: response.status, body: await response.json() }
  }
  const session = await post('/api/sessions', { topicId: 'story', level: 'B1', minutes: 5 })
  return { openai, requests, session: session.body, offer: (sdp) => post(`/api/sessions/${session.body.id}/connect`, { sdp }) }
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

async function startVoice(t) {
  const sent = []
  const channel = { readyState: 'open', send: (data) => sent.push(JSON.parse(data)) }
  const receive = (event) => channel.onmessage({ data: JSON.stringify(event) })
  const track = { stop: t.mock.fn() }
  const microphone = { getTracks: () => [track], getAudioTracks: () => [track] }
  class FakePeer {
    iceGatheringState = 'complete'
    localDescription = { sdp: 'offer-sdp' }
    addTrack() {}
    createDataChannel(label) {
      assert.equal(label, 'oai-events')
      return channel
    }
    async createOffer() {}
    async setLocalDescription() {}
    async setRemoteDescription(answer) {
      assert.deepEqual(answer, { type: 'answer', sdp: 'answer-sdp' })
      queueMicrotask(() => receive({ type: 'session.started', session: { id: 'live_123' } }))
    }
    close = t.mock.fn(() => channel.onclose())
  }
  Object.assign(globalThis, { RTCPeerConnection: FakePeer, Audio: class {} })
  t.mock.method(globalThis, 'fetch', async () => Response.json({ sdp: 'answer-sdp' }))
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => microphone } })

  const heard = []
  const onClosed = t.mock.fn()
  const voice = await connect({ id: 'abc' }, { onTranscript: (piece) => heard.push(piece), onStatus() {}, onClosed })
  return { voice, sent, heard, channel, receive, track, onClosed }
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
  ]) {
    const voice = await startVoice(t)
    end(voice)
    assert.deepEqual(voice.onClosed.mock.calls.map((call) => call.arguments), [[message]])
  }
})
