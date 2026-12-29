import assert from 'node:assert/strict'
import { chmod, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { renderNote, writeNotes } from '../lib/notes.js'
import { reschedule } from '../lib/recycle.js'
import { FIXES, LINES } from '../public/voices/mock-script.js'

const turns = [
  { role: 'assistant', text: 'What did you do?' },
  { role: 'user', text: 'Um, last weekend I go to the mountain.' },
]
const correction = (said) => ({ said, better: 'I went to the mountains', why: 'past | tense', cue: 'What did you do?' })

async function withFakeClaude(script, run) {
  const dir = await mkdtemp(join(tmpdir(), 'claude-'))
  await writeFile(join(dir, 'claude'), `#!/bin/sh\ncat > "${dir}/stdin"\n${script}\n`)
  await chmod(join(dir, 'claude'), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${dir}${delimiter}${path}`
  try {
    return await run(dir)
  } finally {
    process.env.PATH = path
  }
}

const write = (transcript = turns) =>
  writeNotes({ writer: 'claude', topic: { goal: 'g' }, asked: [], turns: transcript, explainIn: 'English' })

async function quoted(quotes, transcript) {
  const output = JSON.stringify({ structured_output: { summary: 's', corrections: quotes.map(correction), chunks: [], recycled: [] } })
  return (await withFakeClaude(`cat <<'JSON'\n${output}\nJSON`, () => write(transcript))).corrections
}

test('引文略過 um 與連續重複的字，仍算學習者講過', async () => {
  const transcript = [
    { role: 'user', text: 'Um, last weekend I, um, I go to the the mountain.' },
    { role: 'user', text: 'I want to, uh, I want to see the summer view.' },
  ]
  const quotes = [
    'Last weekend, I go to the mountain',
    'Last weekend I, um, I go',
    'the mountain. I want to see the summer view',
    'want to, uh, I want to see',
  ]
  assert.deepEqual((await quoted(quotes, transcript)).map(({ said }) => said), quotes)
})

test('對不到原句的糾錯照樣顯示並標明，但不排進回收', async () => {
  const corrections = await quoted(['I go to the mountain', 'I go to mountain', 'What did you do'])
  const note = '(not your exact words)'
  assert.deepEqual(
    corrections.map(({ said }) => said),
    ['I go to the mountain', `I go to mountain ${note}`, `What did you do ${note}`],
  )

  const notes = { summary: 's', corrections: corrections.map((entry, i) => ({ ...entry, better: `better ${i}` })), chunks: [], recycled: [] }
  const markdown = renderNote({ title: 'T', startedAt: new Date(), turns, notes })
  assert.ok(markdown.includes(`| I go to mountain ${note} | better 1 |`))
  assert.deepEqual(reschedule({ items: [], asked: [], notes, now: new Date() }).map(({ target }) => target), ['better 0'])
})

test('示範筆記只列學習者講到的台詞', async () => {
  const { corrections } = await writeNotes({ writer: 'demo', topic: { goal: 'g' }, asked: [], turns: [{ role: 'user', text: LINES.talk.learner[0] }] })
  assert.deepEqual(corrections, [FIXES.corrections[0]])
})

test('Claude 失敗時把原因帶出來', async () => {
  await assert.rejects(withFakeClaude(`echo '{"is_error":true,"result":"Not logged in"}'; exit 1`, () => write()), /exit 1.*Not logged in/)
})

test('表格內的 | 與換行不會弄壞 Markdown', () => {
  const notes = { summary: 's', corrections: [correction('I go\nthere')], chunks: [], recycled: [] }
  const markdown = renderNote({ title: 'T', startedAt: new Date(), turns, notes })
  assert.ok(markdown.includes('| I go there | I went to the mountains | past \\| tense |'))
})

test('呼叫 claude 子行程時不傳入 OPENAI_API_KEY', async (t) => {
  const previous = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = 'sk-should-not-leak'
  t.after(() => {
    if (previous === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = previous
  })
  const output = JSON.stringify({ structured_output: { summary: 's', corrections: [], chunks: [], recycled: [] } })
  const leaked = await withFakeClaude(
    `printf '%s' "$OPENAI_API_KEY" > "$(dirname "$0")/leaked"\ncat <<'JSON'\n${output}\nJSON`,
    async (dir) => {
      await write()
      const { readFile } = await import('node:fs/promises')
      return readFile(join(dir, 'leaked'), 'utf8')
    },
  )
  assert.equal(leaked, '')
})
