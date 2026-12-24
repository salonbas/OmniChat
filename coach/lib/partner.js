import { runClaude } from './claude.js'

const MODEL = 'claude-sonnet-5-6'
const TIMEOUT_MS = 30_000
const SPEAKERS = { app: 'app', user: 'learner', assistant: 'Robin' }

const SPOKEN = `

# Your output
You get the conversation so far as JSON. Write what Robin says next, and nothing else. A speech engine reads it aloud, so use plain sentences: no name label, Markdown, emoji or stage directions.
You take turns. It is your turn now, even if the learner's last line looks cut off, so never answer with only "mm-hm" or silence.
Lines from "app" are instructions for you. Follow the latest one, and never mention the app.
Lines from "learner" come from speech recognition. Ignore punctuation, capital letters and words that look misheard.`

/** 沒有即時語音服務時，由 Claude 用文字接 Robin 的下一句。 */
export async function nextLine({ plan, log, signal }) {
  const lines = [{ role: 'app', text: plan.greeting }, ...log]
  const { result } = await runClaude({
    task: 'answer',
    model: MODEL,
    system: plan.instructions + SPOKEN,
    prompt: JSON.stringify(lines.map(({ role, text }) => ({ speaker: SPEAKERS[role], text }))),
    args: ['--effort', 'low'],
    signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
  })
  // 要求過不用 Markdown 仍偶爾出現，星號會被唸出來。
  const text = result.replaceAll('*', '').trim()
  if (!text) throw new Error('Claude did not say anything.')
  return text
}
