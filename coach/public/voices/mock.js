import { LINES } from './mock-script.js'

const SPEECH_LEVEL = 0.015
const SPEECH_STARTS_MS = 120
const SPEECH_ENDS_MS = 900
const TICK_MS = 40
const WORD_MS = { user: 260, assistant: 230 }
const OUT_OF_LINES = 'That was my last demo line for this part. Use the button below to move on.'

function rms(samples) {
  let sum = 0
  for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i]
  return samples.length ? Math.sqrt(sum / samples.length) : 0
}

/** 只聽得出有沒有人在講話。字幕是固定台詞，不是辨識結果。 */
export async function connect({ asked }, { onTranscript, onStatus }) {
  const microphone = await navigator.mediaDevices.getUserMedia({ audio: true })
  let audio
  let analyser
  let samples
  let volume
  try {
    audio = new AudioContext()
    if (audio.state === 'suspended') await audio.resume()
    analyser = audio.createAnalyser()
    audio.createMediaStreamSource(microphone).connect(analyser)
    samples = new Float32Array(analyser.fftSize)

    const hum = audio.createOscillator()
    volume = audio.createGain()
    hum.frequency.value = 180
    volume.gain.value = 0
    hum.connect(volume).connect(audio.destination)
    hum.start()
  } catch (error) {
    microphone.getTracks().forEach((track) => track.stop())
    await audio?.close().catch(() => {})
    throw error
  }

  let phase = 'talk'
  let turn = 0
  let line = null
  let talking = false
  let changedAt = 0

  const linesFor = (role) => {
    const recycled = phase === 'talk' && turn === 0 && asked[0]
    if (recycled) return role === 'user' ? recycled.target : recycled.cue
    const scripted = LINES[phase][role === 'user' ? 'learner' : 'robin'][turn]
    return scripted ?? (role === 'assistant' && phase !== 'wrap' ? OUT_OF_LINES : '')
  }
  const setLine = (role) => {
    line = { role, words: linesFor(role).split(' ').filter(Boolean), nextAt: audio.currentTime * 1000 }
    volume.gain.value = role === 'assistant' && line.words.length ? 0.03 : 0
    onStatus(role === 'user' ? 'learner' : 'robin')
  }
  const say = (text) => {
    const now = audio.currentTime * 1000
    onTranscript({ role: line.role, delta: text, startMs: now, endMs: now + WORD_MS[line.role] })
  }
  const endLine = () => {
    volume.gain.value = 0
    line = null
  }

  const learnerStarts = () => {
    if (line?.words.length) say('—')
    setLine('user')
  }
  const learnerStops = () => {
    if (line.words.length) say(`${line.words.join(' ')} `)
    turn += 1
    setLine('assistant')
  }

  const timer = setInterval(() => {
    const now = audio.currentTime * 1000
    analyser.getFloatTimeDomainData(samples)
    const loud = rms(samples) > SPEECH_LEVEL
    if (loud === talking) changedAt = now
    else if (now - changedAt > (loud ? SPEECH_STARTS_MS : SPEECH_ENDS_MS)) {
      talking = loud
      changedAt = now
      if (talking) learnerStarts()
      else learnerStops()
    }

    if (line?.words.length && now >= line.nextAt) {
      say(`${line.words.shift()} `)
      line.nextAt = now + WORD_MS[line.role]
    } else if (line?.role === 'assistant' && !line.words.length) {
      endLine()
      onStatus('listening')
    }
  }, TICK_MS)

  setLine('assistant')

  return {
    steer({ id }) {
      phase = id
      turn = 0
      if (!talking) setLine('assistant')
      else turn = -1
    },
    async stop() {
      clearInterval(timer)
      microphone.getTracks().forEach((track) => track.stop())
      await audio.close()
    },
  }
}
