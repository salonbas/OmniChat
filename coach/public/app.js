import { createTranscript } from './transcript.js'

const STATUS = {
  connecting: 'Connecting…',
  listening: 'Your turn. Take your time.',
  learner: 'Listening to you',
  robin: 'Robin is talking. You can cut in.',
}

const $ = (selector) => document.querySelector(selector)
const form = $('#setup form')

function el(tag, content, className) {
  const node = document.createElement(tag)
  if (className) node.className = className
  node.append(...[content].flat())
  return node
}

function show(view) {
  for (const main of document.querySelectorAll('main')) main.hidden = main.id !== view
  scrollTo(0, 0)
}

async function api(path, body) {
  const response = await fetch(path, body && { method: 'POST', body: JSON.stringify(body) })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error)
  return result
}

async function openSetup() {
  const { voice, billing, topics, levels, dueCount } = await api('/api/setup')
  $('#demo').hidden = voice !== 'mock'
  const liveNotice = $('#live-notice')
  if (liveNotice) {
    liveNotice.hidden = !billing
    if (billing) {
      const parts = [
        el('strong', 'Paid live mode.'),
        ` Voice uses OpenAI ${billing.model} (${billing.rate}); ${billing.notesModel} writes your notes.`,
      ]
      if (billing.baseUrl) parts.push(' Custom OPENAI_BASE_URL: ', el('code', billing.baseUrl))
      liveNotice.replaceChildren(...parts)
    }
  }
  $('#topics').replaceChildren(
    $('#topics legend'),
    ...topics.map(({ id, title, goal }, index) => {
      const radio = Object.assign(el('input', []), { type: 'radio', name: 'topicId', value: id, checked: index === 0 })
      return el('label', [radio, el('strong', title), el('span', goal)])
    }),
  )
  form.level.replaceChildren(...levels.map((level) => el('option', level)))
  $('#due').textContent = dueCount ? `Robin will bring back ${dueCount} from your earlier notes.` : ''
  show('setup')
}

async function startTalk() {
  const { topicId, level, minutes } = Object.fromEntries(new FormData(form))
  const session = await api('/api/sessions', { topicId, level, minutes: Number(minutes) })
  const transcript = createTranscript()
  const { connect } = await import(`./voices/${session.voice}.js`)

  $('#talk h1').textContent = session.topic
  $('#talk .lead').textContent = session.goal
  $('#phases').replaceChildren(...session.phases.map(({ label }) => el('li', [label, el('time', '')])))
  $('#transcript').replaceChildren()
  $('#status').textContent = STATUS.connecting
  $('#end').disabled = false

  let voice
  let step = 0
  let endsAt = Infinity
  let timer
  let ended = false

  const enter = (index) => {
    step = index
    endsAt = Date.now() + session.phases[index].minutes * 60_000
    const next = session.phases[index + 1]
    $('#next').hidden = !next
    $('#next').textContent = next ? `Next: ${next.label}` : ''
    ;[...$('#phases').children].forEach((item, at) => {
      item.className = at < index ? 'done' : at === index ? 'current' : ''
      item.querySelector('time').textContent = ''
    })
  }
  const advance = () => {
    if (step + 1 === session.phases.length) return end()
    enter(step + 1)
    voice.steer(session.phases[step])
  }
  const tick = () => {
    const seconds = Math.ceil((endsAt - Date.now()) / 1000)
    if (seconds <= 0) return advance()
    $('#phases .current time').textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  }
  const onPageHide = () => {
    ended = true
    clearInterval(timer)
    voice?.closeNow ? voice.closeNow() : voice?.stop?.()
    fetch(`/api/sessions/${session.id}/close`, { method: 'POST', keepalive: true, body: '{}' }).catch(() => {})
  }
  const end = async (reason = '') => {
    if (ended) return
    ended = true
    $('#end').disabled = true
    clearInterval(timer)
    removeEventListener('beforeunload', keepPage)
    $('#next').hidden = true
    $('#status').textContent = 'Finishing…'
    await voice?.stop()
    removeEventListener('pagehide', onPageHide)
    await openNotes(session, transcript.turns(), reason)
  }

  voice = await connect(session, {
    onStatus: (status) => {
      if (ended) return
      $('#status').textContent = STATUS[status]
      $('#status').className = status
    },
    onTranscript: (piece) => {
      transcript.add(piece)
      $('#transcript').replaceChildren(
        ...transcript.turns().map(({ role, text }) => el('li', [el('b', role === 'user' ? 'You' : 'Robin'), el('p', text)], role)),
      )
      $('#transcript').scrollTop = $('#transcript').scrollHeight
    },
    onClosed: end,
  })
  // 連線剛啟動若已立刻收到結束事件，不可再覆蓋回 #talk 畫面或啟動計時器。
  if (ended) return
  addEventListener('beforeunload', keepPage)
  addEventListener('pagehide', onPageHide)
  enter(0)
  tick()
  timer = setInterval(tick, 500)
  $('#next').onclick = advance
  $('#end').onclick = () => end()
  show('talk')
}

// 結束前逐字稿只在這個頁面裡，誤關就沒了。
const keepPage = (event) => event.preventDefault()

async function openNotes(session, turns, reason) {
  $('#notes h1').textContent = session.topic
  $('#notes .ended').textContent = reason
  $('#notes .lead').textContent = 'Writing your notes…'
  $('#review').replaceChildren()
  $('#retry').hidden = true
  $('#again').hidden = true
  show('notes')
  try {
    const { notes, path, next } = await api(`/api/sessions/${session.id}/finish`, { turns })
    $('#notes .lead').textContent = notes.summary
    $('#review').replaceChildren(...review({ notes, path, next, asked: session.asked }))
  } catch (error) {
    $('#notes .lead').textContent = error.message
    $('#retry').hidden = !turns.some(({ role }) => role === 'user')
    $('#retry').onclick = () => openNotes(session, turns, reason)
  }
  $('#again').hidden = false
}

function review({ notes, path, next, asked }) {
  const section = (title, items) => (items.length ? [el('h2', title), el('ul', items)] : [])
  const recalled = new Set(notes.recycled.filter((entry) => entry.recalled).map((entry) => entry.id))
  return [
    ...section('Say it better', notes.corrections.map(({ said, better, why }) =>
      el('li', [el('del', said), el('strong', better), el('span', why)]))),
    ...section('Chunks to keep', notes.chunks.map(({ chunk, meaning, example }) =>
      el('li', [el('strong', chunk), el('span', meaning), el('em', example)]))),
    ...section('Brought back today', asked.map(({ id, target }) =>
      el('li', [el('strong', target), el('span', recalled.has(id) ? 'You said it on your own.' : 'Not this time. It comes back next time.')]))),
    ...section('Coming back next time', next.map(({ target }) => el('li', target))),
    el('p', ['Saved to ', el('code', path)]),
  ]
}

const guarded = (action) => async () => {
  const [button, error] = [$('#setup button'), $('#setup .error')]
  button.disabled = true
  error.textContent = ''
  try {
    await action()
  } catch (problem) {
    show('setup')
    error.textContent =
      problem.name === 'NotAllowedError' ? 'The browser blocked the microphone. Allow it for this page, then start again.' : problem.message
  } finally {
    button.disabled = false
  }
}

form.onsubmit = (event) => {
  event.preventDefault()
  guarded(startTalk)()
}
$('#again').onclick = guarded(openSetup)
guarded(openSetup)()
