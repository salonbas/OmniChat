import assert from 'node:assert/strict'
import test from 'node:test'

function createElement(tag, id = '') {
  const node = {
    tagName: tag.toUpperCase(),
    id,
    hidden: false,
    disabled: false,
    className: '',
    textContent: '',
    scrollTop: 0,
    scrollHeight: 0,
    children: [],
    append(...items) {
      this.children.push(...items)
    },
    replaceChildren(...items) {
      this.children = [...items]
    },
    querySelector(selector) {
      if (selector === 'time') return this.children.find((child) => child?.tagName === 'TIME') ?? null
      return null
    },
  }
  return node
}

test('end() 立即停用 Finish 按鈕且結束階段不讓 onStatus 覆蓋 Finishing…，新場次重啟按鈕', async (t) => {
  const mains = ['setup', 'talk', 'notes'].map((id) => createElement('main', id))
  const nodes = {
    '#setup form': Object.assign(createElement('form'), { level: createElement('select') }),
    '#setup button': createElement('button'),
    '#setup .error': createElement('p'),
    '#demo': createElement('p'),
    '#live-notice': createElement('p'),
    '#topics': createElement('fieldset'),
    '#topics legend': createElement('legend'),
    '#due': createElement('p'),
    '#talk h1': createElement('h1'),
    '#talk .lead': createElement('p'),
    '#phases': createElement('ol'),
    '#transcript': createElement('ol'),
    '#status': createElement('p'),
    '#next': createElement('button'),
    '#end': createElement('button'),
    '#notes h1': createElement('h1'),
    '#notes .ended': createElement('p'),
    '#notes .lead': createElement('p'),
    '#review': createElement('div'),
    '#retry': createElement('button'),
    '#again': createElement('button'),
  }
  const querySelector = (selector) => {
    if (selector === '#phases .current time') {
      const current = nodes['#phases'].children.find((item) => item.className === 'current')
      return current?.querySelector('time') ?? null
    }
    return nodes[selector] ?? null
  }
  globalThis.document = {
    querySelector,
    querySelectorAll: (selector) => (selector === 'main' ? mains : []),
    createElement: (tag) => createElement(tag),
  }
  globalThis.scrollTo = () => {}
  globalThis.addEventListener = () => {}
  globalThis.removeEventListener = () => {}
  globalThis.FormData = class {
    [Symbol.iterator]() {
      return [
        ['topicId', 'story'],
        ['level', 'B1'],
        ['minutes', '5'],
      ][Symbol.iterator]()
    }
  }

  let channel
  let sessionCount = 0
  class FakePeer {
    iceGatheringState = 'complete'
    localDescription = { sdp: 'offer-sdp' }
    addTrack() {}
    createDataChannel() {
      channel = { readyState: 'open', send() {}, onclose() {}, onmessage() {} }
      return channel
    }
    async createOffer() {}
    async setLocalDescription() {}
    async setRemoteDescription() {
      queueMicrotask(() => channel.onmessage({ data: JSON.stringify({ type: 'session.started' }) }))
    }
    close() {
      channel?.onclose()
    }
  }
  globalThis.RTCPeerConnection = FakePeer
  globalThis.Audio = class {}
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: async () => ({
        getTracks: () => [{ stop() {} }],
        getAudioTracks: () => [{ stop() {} }],
      }),
    },
  })

  t.mock.method(globalThis, 'fetch', async (path) => {
    if (path === '/api/setup') {
      return Response.json({
        voice: 'openai-live',
        topics: [{ id: 'story', title: 'Story', goal: 'Tell a story' }],
        levels: ['B1'],
        dueCount: 0,
      })
    }
    if (path === '/api/sessions') {
      sessionCount += 1
      return Response.json({
        id: `sess-${sessionCount}`,
        voice: 'openai-live',
        topic: 'Story',
        goal: 'Tell a story',
        phases: [{ id: 'talk', label: 'Talk', minutes: 5, steer: 'Go' }],
        asked: [],
      })
    }
    if (path.endsWith('/connect')) return Response.json({ sdp: 'answer-sdp' })
    if (path.endsWith('/finish')) {
      return Response.json({
        notes: { summary: 'Done', corrections: [], chunks: [], recycled: [] },
        path: '/tmp/note.md',
        next: [],
      })
    }
    throw new Error(`Unexpected fetch: ${path}`)
  })

  await import('../public/app.js')
  await new Promise((resolve) => setTimeout(resolve, 20))

  // 啟動第一場對話
  nodes['#setup form'].onsubmit({ preventDefault() {} })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(nodes['#end'].disabled, false)

  // 按 Finish，進入 Finishing…，此時尚未收到 session.closed
  const finishing = nodes['#end'].onclick()
  assert.equal(nodes['#end'].disabled, true)
  assert.equal(nodes['#status'].textContent, 'Finishing…')

  // 結束階段仍有字幕 delta 進來，不可覆蓋 Finishing…
  channel.onmessage({
    data: JSON.stringify({ type: 'session.output_transcript.delta', delta: 'bye', start_ms: 100, end_ms: 200 }),
  })
  assert.equal(nodes['#status'].textContent, 'Finishing…')

  // 完成第一場
  channel.onmessage({ data: JSON.stringify({ type: 'session.closed', reason: 'close_requested' }) })
  await finishing

  // 開啟第二場時 Finish 按鈕應恢復可用
  nodes['#setup form'].onsubmit({ preventDefault() {} })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(nodes['#end'].disabled, false)

  // 清理第二場 timer 與連線
  const cleanup = nodes['#end'].onclick()
  channel.onmessage({ data: JSON.stringify({ type: 'session.closed', reason: 'close_requested' }) })
  await cleanup
})

function setupDomEnv(t) {
  const mains = ['setup', 'talk', 'notes'].map((id) => createElement('main', id))
  const nodes = {
    '#setup form': Object.assign(createElement('form'), { level: createElement('select') }),
    '#setup button': createElement('button'),
    '#setup .error': createElement('p'),
    '#demo': createElement('p'),
    '#live-notice': createElement('p'),
    '#topics': createElement('fieldset'),
    '#topics legend': createElement('legend'),
    '#due': createElement('p'),
    '#talk h1': createElement('h1'),
    '#talk .lead': createElement('p'),
    '#phases': createElement('ol'),
    '#transcript': createElement('ol'),
    '#status': createElement('p'),
    '#next': createElement('button'),
    '#end': createElement('button'),
    '#notes h1': createElement('h1'),
    '#notes .ended': createElement('p'),
    '#notes .lead': createElement('p'),
    '#review': createElement('div'),
    '#retry': createElement('button'),
    '#again': createElement('button'),
  }
  const listeners = new Map()
  globalThis.document = {
    querySelector: (selector) => {
      if (selector === '#phases .current time') {
        const current = nodes['#phases'].children.find((item) => item.className === 'current')
        return current?.querySelector('time') ?? null
      }
      return nodes[selector] ?? null
    },
    querySelectorAll: (selector) => (selector === 'main' ? mains : []),
    createElement: (tag) => createElement(tag),
  }
  globalThis.scrollTo = () => {}
  globalThis.addEventListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, new Set())
    listeners.get(type).add(fn)
  }
  globalThis.removeEventListener = (type, fn) => listeners.get(type)?.delete(fn)
  globalThis.FormData = class {
    [Symbol.iterator]() {
      return [
        ['topicId', 'story'],
        ['level', 'B1'],
        ['minutes', '5'],
      ][Symbol.iterator]()
    }
  }
  const intervals = new Set()
  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  globalThis.setInterval = (fn, ms) => {
    const id = origSetInterval(fn, ms)
    intervals.add(id)
    return id
  }
  globalThis.clearInterval = (id) => {
    intervals.delete(id)
    return origClearInterval(id)
  }
  t.after(() => {
    for (const id of intervals) origClearInterval(id)
    globalThis.setInterval = origSetInterval
    globalThis.clearInterval = origClearInterval
  })
  const textOf = (node) =>
    typeof node === 'string' ? node : (node.textContent || '') + (node.children || []).map(textOf).join('')
  return { mains, nodes, listeners, intervals, textOf }
}

test('啟動瞬間收到 session.closed 時不會蓋回 #talk 畫面或留下背景 timer', async (t) => {
  const { mains, nodes, listeners, intervals } = setupDomEnv(t)

  let channel
  class RacePeer {
    iceGatheringState = 'complete'
    localDescription = { sdp: 'offer-sdp' }
    addTrack() {}
    createDataChannel() {
      channel = { readyState: 'open', send() {}, onclose() {}, onmessage() {} }
      return channel
    }
    async createOffer() {}
    async setLocalDescription() {}
    async setRemoteDescription() {
      queueMicrotask(() => {
        channel.onmessage({ data: JSON.stringify({ type: 'session.started' }) })
        channel.onmessage({ data: JSON.stringify({ type: 'session.closed', reason: 'content' }) })
      })
    }
    close() {
      channel?.onclose()
    }
  }
  globalThis.RTCPeerConnection = RacePeer
  globalThis.Audio = class {}
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: async () => ({
        getTracks: () => [{ stop() {} }],
        getAudioTracks: () => [{ stop() {} }],
      }),
    },
  })

  t.mock.method(globalThis, 'fetch', async (path) => {
    if (path === '/api/setup') {
      return Response.json({
        voice: 'openai-live',
        topics: [{ id: 'story', title: 'Story', goal: 'Tell a story' }],
        levels: ['B1'],
        dueCount: 0,
        billing: { model: 'gpt-live-1.2', rate: '$0.05/min', notesModel: 'claude-opus-5-6', baseUrl: null },
      })
    }
    if (path === '/api/sessions') {
      return Response.json({
        id: 'sess-race',
        voice: 'openai-live',
        topic: 'Story',
        goal: 'Tell a story',
        phases: [{ id: 'talk', label: 'Talk', minutes: 5, steer: 'Go' }],
        asked: [],
      })
    }
    if (path.endsWith('/connect')) return Response.json({ sdp: 'answer-sdp' })
    if (path.endsWith('/finish')) return Response.json({ error: 'You did not say anything.' }, { status: 422 })
    throw new Error(`Unexpected fetch: ${path}`)
  })

  await import('../public/app.js?case=startup-race')
  await new Promise((resolve) => setTimeout(resolve, 20))

  nodes['#setup form'].onsubmit({ preventDefault() {} })
  await new Promise((resolve) => setTimeout(resolve, 40))

  const talkView = mains.find((m) => m.id === 'talk')
  const notesView = mains.find((m) => m.id === 'notes')
  assert.equal(notesView.hidden, false)
  assert.equal(talkView.hidden, true)
  assert.match(nodes['#notes .ended'].textContent, /safety filter/)
  assert.equal(intervals.size, 0)
  assert.equal(listeners.get('beforeunload')?.size ?? 0, 0)
})

test('付費模式畫面顯示費率與自訂 base URL，示範模式隱藏付費提示', async (t) => {
  const { nodes, textOf } = setupDomEnv(t)
  let setupPayload = {
    voice: 'openai-live',
    topics: [{ id: 'story', title: 'Story', goal: 'Tell a story' }],
    levels: ['B1'],
    dueCount: 0,
    billing: {
      model: 'gpt-live-1.2',
      rate: '$0.05/min',
      notesModel: 'claude-opus-5-6',
      baseUrl: 'https://proxy.example/v1',
    },
    liveWarning: 'The last conversation may still be billing.',
  }
  t.mock.method(globalThis, 'fetch', async (path) => {
    if (path === '/api/setup') return Response.json(setupPayload)
    throw new Error(`Unexpected fetch: ${path}`)
  })

  await import('../public/app.js?case=billing-banner')
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.equal(nodes['#demo'].hidden, true)
  assert.equal(nodes['#live-notice'].hidden, false)
  const noticeText = textOf(nodes['#live-notice'])
  assert.match(noticeText, /paid/i)
  assert.match(noticeText, /\$0\.05\/min/)
  assert.match(noticeText, /https:\/\/proxy\.example\/v1/)
  assert.match(noticeText, /may still be billing/)

  setupPayload = {
    voice: 'mock',
    topics: [{ id: 'story', title: 'Story', goal: 'Tell a story' }],
    levels: ['B1'],
    dueCount: 0,
    billing: null,
  }
  await nodes['#again'].onclick()
  assert.equal(nodes['#demo'].hidden, false)
  assert.equal(nodes['#live-notice'].hidden, true)
})

test('pagehide 時同步送出 session.close、停麥克風並通知 server 關閉連線', async (t) => {
  const { nodes, listeners } = setupDomEnv(t)
  const sent = []
  const fetchCalls = []
  const trackStop = t.mock.fn()
  const peerClose = t.mock.fn()
  let channel

  class HidePeer {
    iceGatheringState = 'complete'
    localDescription = { sdp: 'offer-sdp' }
    addTrack() {}
    createDataChannel() {
      channel = {
        readyState: 'open',
        send: (data) => sent.push(JSON.parse(data)),
        onclose() {},
        onmessage() {},
      }
      return channel
    }
    async createOffer() {}
    async setLocalDescription() {}
    async setRemoteDescription() {
      queueMicrotask(() => channel.onmessage({ data: JSON.stringify({ type: 'session.started' }) }))
    }
    close() {
      peerClose()
      channel?.onclose()
    }
  }
  globalThis.RTCPeerConnection = HidePeer
  globalThis.Audio = class {}
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: async () => ({
        getTracks: () => [{ stop: trackStop }],
        getAudioTracks: () => [{ stop: trackStop }],
      }),
    },
  })

  t.mock.method(globalThis, 'fetch', async (path, init) => {
    fetchCalls.push({ path, init })
    if (path === '/api/setup') {
      return Response.json({
        voice: 'openai-live',
        topics: [{ id: 'story', title: 'Story', goal: 'Tell a story' }],
        levels: ['B1'],
        dueCount: 0,
        billing: { model: 'gpt-live-1.2', rate: '$0.05/min', notesModel: 'claude-opus-5-6', baseUrl: null },
      })
    }
    if (path === '/api/sessions') {
      return Response.json({
        id: 'sess-hide',
        voice: 'openai-live',
        topic: 'Story',
        goal: 'Tell a story',
        phases: [{ id: 'talk', label: 'Talk', minutes: 5, steer: 'Go' }],
        asked: [],
      })
    }
    if (path.endsWith('/connect')) return Response.json({ sdp: 'answer-sdp' })
    if (path.endsWith('/close')) return Response.json({ ok: true })
    throw new Error(`Unexpected fetch: ${path}`)
  })

  await import('../public/app.js?case=pagehide')
  await new Promise((resolve) => setTimeout(resolve, 20))

  nodes['#setup form'].onsubmit({ preventDefault() {} })
  await new Promise((resolve) => setTimeout(resolve, 30))

  const pagehideHandlers = [...(listeners.get('pagehide') ?? [])]
  assert.equal(pagehideHandlers.length, 1)
  pagehideHandlers[0]()

  assert.deepEqual(sent, [{ type: 'session.close' }])
  assert.equal(trackStop.mock.callCount(), 1)
  assert.equal(peerClose.mock.callCount(), 1)
  const closeCall = fetchCalls.find((call) => call.path === '/api/sessions/sess-hide/close')
  assert.ok(closeCall)
  assert.equal(closeCall.init?.keepalive, true)
})
