const START_TIMEOUT_MS = 20_000
const CLOSE_TIMEOUT_MS = 15_000
const DISCONNECT_GRACE_MS = 6_000
const QUIET_MS = 1_200
const SPEAKERS = {
  'session.input_transcript.delta': { role: 'user', status: 'learner' },
  'session.output_transcript.delta': { role: 'assistant', status: 'robin' },
}

// https://developers.openai.com/api/docs/guides/live-conversations#usage-and-graceful-close
const ENDED = {
  expired: 'OpenAI ended the conversation: it reached the time limit.',
  content: 'OpenAI ended the conversation: its safety filter stopped it.',
  connection_lost: 'The conversation ended early: the connection to OpenAI was lost.',
  server_time_limit: 'The server ended the conversation: it reached the session time limit.',
}

function within(promise, ms, message) {
  let timer
  const timeout = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(message)), ms)))
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/** https://developers.openai.com/api/docs/guides/voice-webrtc?api=live */
export async function connect(session, { onTranscript, onStatus, onClosed }) {
  const microphone = await navigator.mediaDevices.getUserMedia({ audio: true })
  const peer = new RTCPeerConnection()
  const speaker = Object.assign(new Audio(), { autoplay: true })
  const started = Promise.withResolvers()
  const closed = Promise.withResolvers()
  let isStarted = false
  let released = false
  let connectRequested = false
  let quiet
  let disconnectTimer
  let serverEvents

  // 每條收尾都會經過這裡，所以只在這裡通知伺服器；漏掉的話那邊會一直當作還在計費。
  const release = ({ ended = false } = {}) => {
    if (released) return
    released = true
    clearTimeout(quiet)
    clearTimeout(disconnectTimer)
    serverEvents?.close()
    serverEvents = undefined
    microphone.getTracks().forEach((track) => track.stop())
    peer.close()
    speaker.srcObject = null
    if (connectRequested) {
      fetch(`/api/sessions/${session.id}/close`, { method: 'POST', keepalive: true, body: JSON.stringify({ ended }) }).catch(() => {})
    }
    closed.resolve()
  }
  const endedMessage = (reason) =>
    ENDED[reason] ?? (reason ? `OpenAI ended the conversation early (${reason}).` : 'OpenAI ended the conversation early.')
  // 沒收到 session.closed 就斷線時也要收尾，否則畫面會停在對話中。
  const lost = (reason, { ended } = {}) => {
    if (released) return
    release({ ended })
    if (isStarted) onClosed(endedMessage(reason))
    else started.reject(new Error('The voice connection closed before it started.'))
  }

  peer.ontrack = ({ track }) => {
    speaker.srcObject = new MediaStream([track])
  }
  peer.onconnectionstatechange = () => {
    const state = peer.connectionState
    if (state === 'connected') {
      clearTimeout(disconnectTimer)
      disconnectTimer = undefined
    } else if (state === 'disconnected') {
      disconnectTimer ??= setTimeout(() => lost('connection_lost'), DISCONNECT_GRACE_MS)
    } else if (state === 'failed' || state === 'closed') {
      lost('connection_lost')
    }
  }
  for (const track of microphone.getAudioTracks()) peer.addTrack(track, microphone)

  const events = peer.createDataChannel('oai-events')
  const send = (event) => events.readyState === 'open' && events.send(JSON.stringify(event))
  events.onclose = () => lost('connection_lost')
  events.onmessage = ({ data }) => {
    let event
    try {
      event = JSON.parse(data)
    } catch {
      console.error('OpenAI: invalid JSON event')
      return
    }
    if (!event || typeof event !== 'object') return
    const speaking = SPEAKERS[event.type]
    if (speaking) {
      onTranscript({ role: speaking.role, delta: event.delta, startMs: event.start_ms, endMs: event.end_ms })
      onStatus(speaking.status)
      clearTimeout(quiet)
      quiet = setTimeout(() => onStatus('listening'), QUIET_MS)
    } else if (event.type === 'session.started') {
      isStarted = true
      started.resolve()
    } else if (event.type === 'session.closed') {
      lost(event.reason, { ended: true })
    } else if (event.type === 'session.delegation.created') {
      const delegationId = event.delegation?.id
      if (!delegationId) return
      // 指示已要求不要委派。萬一還是發生，不回覆的話它會一直等結果。
      send({
        type: 'session.commentary.append',
        event_id: `no_backend_${delegationId}`,
        delegation_id: delegationId,
        content: 'There is no backend to look things up. Carry on with the conversation using what you already know.',
      })
    } else if (event.type === 'error') {
      const message = event.error?.message ?? 'Unknown error'
      console.error('OpenAI:', message)
      if (!isStarted) started.reject(new Error(message))
    }
  }

  // pagehide 時不能等 async 回覆，須同步送關閉事件並立刻釋放連線。
  const closeNow = () => {
    if (released) return
    send({ type: 'session.close' })
    release()
    started.reject(new Error('The page was closed before the conversation started.'))
  }
  started.promise.catch(() => {})
  globalThis.addEventListener?.('pagehide', closeNow)

  try {
    await peer.setLocalDescription(await peer.createOffer())
    const gathered = new Promise((resolve) => {
      const check = () => peer.iceGatheringState === 'complete' && resolve()
      peer.onicegatheringstatechange = check
      check()
    })
    await within(gathered, START_TIMEOUT_MS, 'The browser could not prepare the voice connection.')
    if (released) await started.promise
    connectRequested = true
    const response = await fetch(`/api/sessions/${session.id}/connect`, {
      method: 'POST',
      body: JSON.stringify({ sdp: peer.localDescription.sdp }),
    })
    const { sdp, error } = await response.json()
    if (!response.ok) {
      connectRequested = false
      throw new Error(error)
    }
    if (typeof EventSource === 'function') {
      serverEvents = new EventSource(`/api/sessions/${session.id}/events`)
      serverEvents.addEventListener('expire', (event) => {
        let reason = 'server_time_limit'
        try {
          reason = JSON.parse(event.data)?.reason || reason
        } catch {}
        send({ type: 'session.close' })
        lost(reason)
      })
    }
    await peer.setRemoteDescription({ type: 'answer', sdp })
    await within(started.promise, START_TIMEOUT_MS, 'The voice session did not start in time.')
  } catch (error) {
    release()
    throw error
  } finally {
    globalThis.removeEventListener?.('pagehide', closeNow)
  }
  onStatus('listening')

  return {
    // 沒收到 session.closed 之前要留著連線，最後幾個字的字幕還會進來。
    async stop() {
      if (released) return
      if (events.readyState !== 'open') {
        release()
        return
      }
      send({ type: 'session.close' })
      const timer = setTimeout(release, CLOSE_TIMEOUT_MS)
      await closed.promise
      clearTimeout(timer)
    },
    closeNow,
    steer({ id, steer }) {
      send({ type: 'session.instructions.append', event_id: `phase_${id}`, delegation_id: null, content: steer })
    },
  }
}
