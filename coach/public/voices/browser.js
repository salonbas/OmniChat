// 停這麼久才算講完。學習者常停下來想，所以比一般語音助理長。
const PATIENCE_MS = 2_000
const QUIET_MS = 1_000
const VOICES_TIMEOUT_MS = 2_000
const LAST_WORDS_TIMEOUT_MS = 2_000
const PREFERRED_VOICE = 'Google US English'
const HARMLESS = ['no-speech', 'aborted']

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const sentences = (text) => [...new Intl.Segmenter('en', { granularity: 'sentence' }).segment(text)].map(({ segment }) => segment.trim())

async function englishVoice() {
  const find = () => {
    const voices = speechSynthesis.getVoices().filter(({ lang }) => lang.startsWith('en'))
    return voices.find(({ name }) => name === PREFERRED_VOICE) ?? voices.find((voice) => voice.default) ?? voices[0]
  }
  // Chrome 第一次問時清單常是空的，載入後才發事件。
  if (!find()) await Promise.race([new Promise((resolve) => (speechSynthesis.onvoiceschanged = resolve)), sleep(VOICES_TIMEOUT_MS)])
  const voice = find()
  if (!voice) throw new Error('This browser has no English voice. Use Chrome.')
  return voice
}

/**
 * 不需要 key：Chrome 辨識與朗讀，Claude 想 Robin 的下一句。
 * Robin 講話時不收音，否則會把喇叭的聲音當成學習者講的。要插話就按按鈕。
 */
export async function connect(session, { onTranscript, onStatus, onClosed }) {
  const Recognition = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition
  if (!Recognition) throw new Error('This browser cannot recognize speech. Use Chrome.')
  const voice = await englishVoice()
  const microphone = await navigator.mediaDevices.getUserMedia({ audio: true })
  const recognition = Object.assign(new Recognition(), { lang: 'en-US', continuous: true, interimResults: true })

  const log = []
  let turn = new AbortController()
  let speaking = true
  let steered = false
  let recognizing = false
  let unfinished = ''
  let quiet
  let closed = false
  let ended

  const add = (role, text) => {
    const now = performance.now()
    log.push({ role, text })
    onTranscript({ role, delta: text, startMs: now, endMs: now })
  }
  const fail = (reason) => closed || onClosed(reason)

  const ask = async (signal) => {
    const response = await fetch(`/api/sessions/${session.id}/reply`, { method: 'POST', body: JSON.stringify({ log }), signal })
    const { text, error } = await response.json()
    if (!response.ok) throw new Error(error)
    return text
  }
  const say = (text, signal) =>
    new Promise((resolve, reject) => {
      const line = Object.assign(new SpeechSynthesisUtterance(text), { voice, lang: voice.lang })
      line.onstart = () => add('assistant', text)
      line.onend = resolve
      line.onerror = ({ error }) => (signal.aborted ? resolve() : reject(new Error(`The browser could not read Robin's line aloud (${error}).`)))
      signal.addEventListener('abort', () => speechSynthesis.cancel(), { once: true })
      speechSynthesis.speak(line)
    })

  const recognize = () => {
    recognizing = true
    recognition.start(microphone.getAudioTracks()[0])
  }
  const listen = () => {
    speaking = false
    onStatus('listening')
    if (!recognizing) recognize()
  }
  const cutIn = () => {
    turn.abort()
    listen()
  }
  const speak = async (text, signal) => {
    speaking = true
    recognition.abort()
    onStatus('robin', cutIn)
    // 一句一句唸：被打斷時，逐字稿與 Claude 看到的都只有唸出來的部分。
    for (const sentence of sentences(text)) {
      await say(sentence, signal)
      if (signal.aborted) return
      if (steered) return answer()
    }
    listen()
  }
  /** 學習者一停頓就先問 Claude，但至少等到 notBefore 才開口。期間他又繼續講，這次的回答就作廢。 */
  const answer = async (notBefore = 0) => {
    turn.abort()
    turn = new AbortController()
    steered = false
    const { signal } = turn
    try {
      const text = await ask(signal)
      await sleep(notBefore - performance.now())
      if (!signal.aborted) await speak(text, signal)
    } catch (error) {
      if (!signal.aborted) fail(error.message)
    }
  }

  recognition.onresult = ({ resultIndex, results }) => {
    if (speaking) return
    turn.abort()
    clearTimeout(quiet)
    onStatus('learner')
    const fresh = [...results].slice(resultIndex)
    const heard = (isFinal) => fresh.filter((result) => result.isFinal === isFinal).map(([best]) => best.transcript).join(' ').trim()
    if (heard(true)) add('user', heard(true))
    unfinished = heard(false)
    // 講完很久 Chrome 仍可能只給暫時的字，不送出定稿。
    if (unfinished) quiet = setTimeout(() => recognition.stop(), QUIET_MS)
    if (!closed && !unfinished && log.at(-1).role !== 'assistant') answer(performance.now() + PATIENCE_MS)
  }
  recognition.onerror = ({ error }) => HARMLESS.includes(error) || fail(`Chrome could not recognize your speech (${error}).`)
  // Chrome 每隔一陣子或太久沒聲音就會自己停，還在聽的話要接著開。
  recognition.onend = () => {
    recognizing = false
    clearTimeout(quiet)
    if (!speaking && unfinished) {
      add('user', unfinished)
      if (!closed) answer(performance.now() + PATIENCE_MS)
    }
    unfinished = ''
    ended?.()
    if (!speaking && !closed) recognize()
  }

  const release = () => microphone.getTracks().forEach((track) => track.stop())
  try {
    const greeting = await ask(turn.signal)
    speak(greeting, turn.signal).catch((error) => fail(error.message))
  } catch (error) {
    release()
    throw error
  }

  return {
    steer({ steer }) {
      log.push({ role: 'app', text: steer })
      steered = true
      if (!speaking && !unfinished) answer()
    },
    // stop() 之後辨識還會送出最後幾個字，等它結束再關麥克風。
    async stop() {
      closed = true
      turn.abort()
      if (recognizing && !speaking) {
        const lastWords = new Promise((resolve) => (ended = resolve))
        recognition.stop()
        await Promise.race([lastWords, sleep(LAST_WORDS_TIMEOUT_MS)])
      }
      release()
    },
  }
}
