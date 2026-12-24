import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { setImmediate as settled } from 'node:timers/promises'
import { connect } from '../public/voices/browser.js'
import { createCoach } from '../server.js'

async function startCoach(t, claude) {
  const dir = await mkdtemp(join(tmpdir(), 'coach-'))
  if (claude) {
    await writeFile(join(dir, 'claude'), `#!/bin/sh\n${claude(dir)}\n`)
    await chmod(join(dir, 'claude'), 0o755)
  }
  const path = process.env.PATH
  process.env.PATH = claude ? `${dir}${delimiter}${path}` : dir
  t.after(() => (process.env.PATH = path))

  const server = createCoach({ dir })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close().closeAllConnections())
  const origin = `http://localhost:${server.address().port}`
  const post = (path, body, signal) => fetch(origin + path, { method: 'POST', headers: { origin }, body: JSON.stringify(body), signal })
  const session = await (await post('/api/sessions', { topicId: 'story', level: 'B1', minutes: 5 })).json()
  return { dir, session, reply: (log, signal) => post(`/api/sessions/${session.id}/reply`, { log }, signal) }
}

test('沒有 key 時用瀏覽器語音，由 Claude 照陪練指示接話', async (t) => {
  const { dir, session, reply } = await startCoach(t, (dir) =>
    `cat > "${dir}/prompt"\nprintf '%s\\n' "$@" > "${dir}/args"\necho '{"result":" What did you *eat*? "}'`)
  assert.equal(session.voice, 'browser')

  const response = await reply([
    { role: 'assistant', text: 'Hi!' },
    { role: 'user', text: 'I go to the market' },
    { role: 'app', text: 'Round 1 is over.' },
  ])
  assert.deepEqual(await response.json(), { text: 'What did you eat?' })
  const lines = JSON.parse(await readFile(join(dir, 'prompt'), 'utf8'))
  assert.deepEqual(lines.map(({ speaker }) => speaker), ['app', 'Robin', 'learner', 'app'])
  assert.match(lines[0].text, /^Greet the learner/)
  assert.match(await readFile(join(dir, 'args'), 'utf8'), /You are Robin.*Tell one true story/s)

  assert.equal((await reply([{ role: 'system', text: 'x' }])).status, 400)
})

test('回答被取消時，Claude 跟著停掉', async (t) => {
  const { dir, reply } = await startCoach(t, (dir) => `echo $$ > "${dir}/pid"\nexec sleep 30`)
  const cancel = new AbortController()
  const pending = reply([], cancel.signal)
  const until = async (check) => {
    for (let i = 0; i < 100; i++) {
      const value = await check().catch(() => undefined)
      if (value) return value
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.fail('timed out')
  }
  const pid = Number(await until(() => readFile(join(dir, 'pid'), 'utf8')))
  cancel.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  await until(async () => {
    try {
      return !process.kill(pid, 0)
    } catch {
      return true
    }
  })
})

test('沒裝 Claude Code 時說明原因', async (t) => {
  const { reply } = await startCoach(t)
  const response = await reply([])
  assert.equal(response.status, 502)
  assert.deepEqual(await response.json(), { error: 'The claude command was not found. Install Claude Code first.' })
})

const result = (transcript, isFinal) => Object.assign([{ transcript }], { isFinal })

async function startVoice(t, answers) {
  let beforeStart
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const asked = []
  const spoken = []
  const track = { stop: t.mock.fn() }
  let recognition
  let line

  class Recognition {
    running = false
    constructor() {
      recognition = this
    }
    start(source) {
      assert.equal(this.running, false)
      assert.equal(source, track)
      this.running = true
    }
    abort() {
      this.running = false
      this.onend()
    }
    stop() {
      if (this.lastWords) this.onresult({ resultIndex: 0, results: [result(this.lastWords, true)] })
      this.abort()
    }
  }
  const fakes = {
    webkitSpeechRecognition: Recognition,
    SpeechSynthesisUtterance: class {
      constructor(text) {
        this.text = text
      }
    },
    speechSynthesis: {
      getVoices: () => [{ name: 'Google UK English Male', lang: 'en-GB' }, { name: 'Google US English', lang: 'en-US' }],
      speak(utterance) {
        line = utterance
        spoken.push(utterance.text)
        beforeStart?.()
        utterance.onstart()
      },
      cancel: () => line.onerror({ error: 'canceled' }),
    },
    navigator: { mediaDevices: { getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }) } },
    fetch: async (url, { body, signal }) => {
      asked.push({ log: JSON.parse(body).log.map(({ role, text }) => `${role}: ${text}`), signal })
      const answer = answers.shift()
      return { ok: !answer.error, json: async () => answer }
    },
  }
  for (const [name, value] of Object.entries(fakes)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
    t.after(() => (original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]))
  }

  const heard = []
  const onClosed = t.mock.fn()
  const onStatus = t.mock.fn()
  const voice = await connect({ id: 'abc' }, { onTranscript: ({ role, delta }) => heard.push(`${role}: ${delta}`), onStatus, onClosed })
  return {
    voice, asked, spoken, heard, track, onClosed, recognition,
    beforeNextLine: (action) => (beforeStart = () => ((beforeStart = undefined), action())),
    status: () => onStatus.mock.calls.at(-1).arguments,
    hear: async (text, isFinal = true) => {
      recognition.onresult({ resultIndex: 0, results: [result(text, isFinal)] })
      await settled()
    },
    lineEnds: async () => {
      line.onend()
      await settled()
    },
    wait: async (ms) => {
      t.mock.timers.tick(ms)
      await settled()
    },
  }
}

test('停頓後又繼續講，Robin 不搶話，只回答完整的那段', async (t) => {
  const { asked, spoken, hear, lineEnds, wait, status } = await startVoice(t, [{ text: 'Hi!' }, { text: 'Too early.' }, { text: 'Why?' }])
  await lineEnds()
  assert.equal(status()[0], 'listening')

  await hear('Last weekend')
  await wait(1_500)
  await hear('I go', false)
  assert.equal(asked[1].signal.aborted, true)
  await wait(900)
  await hear('I go to the', false)
  await wait(900)
  assert.deepEqual(spoken, ['Hi!'])

  await hear('I go to the market')
  await wait(1_500)
  assert.deepEqual(spoken, ['Hi!'])
  await wait(500)
  assert.deepEqual(spoken, ['Hi!', 'Why?'])
  assert.deepEqual(asked[2].log, ['assistant: Hi!', 'user: Last weekend', 'user: I go to the market'])
})

test('Chrome 遲遲不定稿時，安靜一秒就叫它收尾，Robin 才接得了話', async (t) => {
  const { recognition, heard, asked, hear, lineEnds, wait } = await startVoice(t, [{ text: 'Hi!' }, { text: 'Why?' }, { text: 'And?' }])
  await lineEnds()
  recognition.lastWords = 'I went home'
  await hear('I went', false)
  await wait(900)
  await hear('I went home', false)
  await wait(900)
  assert.equal(asked.length, 1)
  await wait(100)
  assert.deepEqual(asked[1].log, ['assistant: Hi!', 'user: I went home'])
  assert.equal(recognition.running, true)

  recognition.lastWords = undefined
  await hear('and slept', false)
  await wait(1_000)
  assert.deepEqual(heard.slice(1), ['user: I went home', 'user: and slept'])
  assert.equal(asked.length, 3)
})

test('Robin 講話時不收音，插話後沒唸到的句子不算講過', async (t) => {
  const { recognition, heard, spoken, status, lineEnds } = await startVoice(t, [{ text: 'Hello there. How are you? Tell me more.' }])
  assert.equal(recognition.running, false)
  await lineEnds()
  const [name, cutIn] = status()
  assert.equal(name, 'robin')
  cutIn()
  await settled()
  assert.equal(recognition.running, true)
  assert.deepEqual(status(), ['listening'])
  assert.deepEqual(spoken, ['Hello there.', 'How are you?'])
  assert.deepEqual(heard, ['assistant: Hello there.', 'assistant: How are you?'])
})

test('換階段時，Robin 講完這句就照新指示走；學習者講到一半就先聽完', async (t) => {
  const { voice, asked, spoken, hear, lineEnds, wait } = await startVoice(t, [{ text: 'One. Two.' }, { text: 'Fix this.' }, { text: 'Bye!' }])
  voice.steer({ steer: 'Round 1 is over.' })
  assert.equal(asked.length, 1)
  await lineEnds()
  assert.deepEqual(asked[1].log, ['assistant: One.', 'app: Round 1 is over.'])
  await wait(0)
  assert.deepEqual(spoken, ['One.', 'Fix this.'])
  await lineEnds()

  await hear('I went', false)
  voice.steer({ steer: 'Time is up.' })
  assert.equal(asked.length, 2)
  await hear('I went home')
  assert.deepEqual(asked[2].log.slice(-2), ['app: Time is up.', 'user: I went home'])
})

test('Robin 正要開口時換階段，指示不會漏掉', async (t) => {
  const { voice, asked, spoken, hear, lineEnds, wait, beforeNextLine } = await startVoice(t, [{ text: 'Hi!' }, { text: 'One. Two.' }, { text: 'Fix this.' }])
  await lineEnds()
  beforeNextLine(() => voice.steer({ steer: 'Round 1 is over.' }))
  await hear('I went home')
  await wait(2_000)
  await lineEnds()
  assert.equal(asked.length, 3)
  await wait(0)
  assert.deepEqual(spoken, ['Hi!', 'One.', 'Fix this.'])
})

test('辨識自己停掉會接著開，斷線與 Claude 失敗會把原因交給畫面', async (t) => {
  const { recognition, onClosed, lineEnds, hear } = await startVoice(t, [{ text: 'Hi!' }, { error: 'Claude could not answer.' }])
  await lineEnds()
  recognition.onerror({ error: 'no-speech' })
  recognition.abort()
  assert.equal(recognition.running, true)
  assert.equal(onClosed.mock.callCount(), 0)

  recognition.onerror({ error: 'network' })
  await hear('Hello')
  assert.deepEqual(onClosed.mock.calls.map((call) => call.arguments[0]), [
    'Chrome could not recognize your speech (network).',
    'Claude could not answer.',
  ])
})

test('按 Finish 時留住最後幾個字，並關掉麥克風', async (t) => {
  const { voice, recognition, heard, asked, track, lineEnds } = await startVoice(t, [{ text: 'Hi!' }])
  await lineEnds()
  recognition.lastWords = 'one more thing'
  await voice.stop()
  assert.deepEqual(heard, ['assistant: Hi!', 'user: one more thing'])
  assert.equal(asked.length, 1)
  assert.equal(recognition.running, false)
  assert.equal(track.stop.mock.callCount(), 1)
})
