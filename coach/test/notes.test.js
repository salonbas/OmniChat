import assert from 'node:assert/strict'
import { chmod, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { renderNote, writeNotes } from '../lib/notes.js'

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

const write = () => writeNotes({ writer: 'claude', topic: { goal: 'g' }, asked: [], turns, explainIn: 'English' })

test('引文不是學習者講過的就丟掉，標點與大小寫不同仍算', async () => {
  const corrections = [correction('Last weekend, I go to the mountain'), correction('What did you do'), correction('I goed home')]
  const output = JSON.stringify({ structured_output: { summary: 's', corrections, chunks: [], recycled: [] } })
  const notes = await withFakeClaude(`cat <<'JSON'\n${output}\nJSON`, write)
  assert.deepEqual(notes.corrections.map(({ said }) => said), ['Last weekend, I go to the mountain'])
})

test('Claude 失敗時把原因帶出來', async () => {
  await assert.rejects(withFakeClaude(`echo '{"is_error":true,"result":"Not logged in"}'; exit 1`, write), /exit 1.*Not logged in/)
})

test('表格內的 | 與換行不會弄壞 Markdown', () => {
  const notes = { summary: 's', corrections: [correction('I go\nthere')], chunks: [], recycled: [] }
  const markdown = renderNote({ title: 'T', startedAt: new Date(), turns, notes })
  assert.ok(markdown.includes('| I go there | I went to the mountains | past \\| tense |'))
})
