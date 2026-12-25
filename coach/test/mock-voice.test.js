import assert from 'node:assert/strict'
import test from 'node:test'
import { connect } from '../public/voices/mock.js'

function setupAudioEnv(t, { state = 'running', fftSize = 64, failOn = null, sampleValue = 0 } = {}) {
  const track = { stop: t.mock.fn() }
  const microphone = { getTracks: () => [track] }
  const resume = t.mock.fn(async () => {
    context.state = 'running'
  })
  const close = t.mock.fn(async () => {})
  let currentTime = 0
  let context
  class FakeAudioContext {
    state = state
    destination = {}
    constructor() {
      context = this
      if (failOn === 'constructor') throw new Error('AudioContext failed')
    }
    get currentTime() {
      return currentTime
    }
    resume = resume
    close = close
    createAnalyser() {
      return {
        fftSize,
        getFloatTimeDomainData(buf) {
          buf.fill(sampleValue)
        },
      }
    }
    createMediaStreamSource() {
      if (failOn === 'source') throw new Error('Source failed')
      return { connect() {} }
    }
    createOscillator() {
      return {
        frequency: { value: 0 },
        connect() {
          return { connect() {} }
        },
        start() {},
      }
    }
    createGain() {
      return { gain: { value: 0 } }
    }
  }
  Object.assign(globalThis, { AudioContext: FakeAudioContext })
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => microphone } })
  return {
    track,
    resume,
    close,
    advanceTime: (sec) => {
      currentTime += sec
    },
  }
}

test('getUserMedia 後初始化失敗時，停止 microphone tracks', async (t) => {
  const { track } = setupAudioEnv(t, { failOn: 'source' })
  await assert.rejects(connect({ asked: [] }, { onTranscript() {}, onStatus() {} }), /Source failed/)
  assert.equal(track.stop.mock.callCount(), 1)
})

test('AudioContext 為 suspended 時呼叫 resume()', async (t) => {
  const { resume } = setupAudioEnv(t, { state: 'suspended' })
  const voice = await connect({ asked: [] }, { onTranscript() {}, onStatus() {} })
  try {
    assert.equal(resume.mock.callCount(), 1)
  } finally {
    await voice.stop()
  }
})

test('大尺寸音訊樣本計算音量不會堆疊溢位，且能偵測到說話', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { advanceTime } = setupAudioEnv(t, { fftSize: 200_000, sampleValue: 0.1 })
  const statuses = []
  const voice = await connect({ asked: [] }, { onTranscript() {}, onStatus: (s) => statuses.push(s) })
  try {
    advanceTime(0.05)
    t.mock.timers.tick(40)
    advanceTime(0.2)
    t.mock.timers.tick(40)
    assert.ok(statuses.includes('learner'))
  } finally {
    await voice.stop()
  }
})
