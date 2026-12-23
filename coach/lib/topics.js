import { readdir, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

const BUILT_IN = [
  {
    id: 'story',
    title: 'Tell a story',
    goal: 'Tell one true story from the past month, with a beginning, a problem and an ending.',
    partner: 'A friend who has not heard this story and wants the details.',
  },
  {
    id: 'recommend',
    title: 'Recommend a place',
    goal: 'Convince your partner to visit one place you know well.',
    partner: 'A traveller with two free days who is hard to impress.',
  },
  {
    id: 'plan',
    title: 'Make a plan',
    goal: 'Agree on what to do this Saturday: the time, the place and who brings what.',
    partner: 'A friend who wants to meet but is busy in the morning and short on money.',
  },
  {
    id: 'disagree',
    title: 'Disagree politely',
    goal: 'Defend your opinion, then find something you can both accept.',
    partner: 'A colleague who thinks every meeting should be replaced by a written message.',
  },
  {
    id: 'explain',
    title: 'Explain your work',
    goal: 'Explain one thing you are working on until your partner can repeat it back correctly.',
    partner: 'A curious person from a completely different field.',
  },
  {
    id: 'fix',
    title: 'Fix a problem',
    goal: 'Get a refund or a replacement for an order that arrived wrong.',
    partner: 'A polite shop assistant who needs clear facts before helping.',
  },
]

// GPT-Live 的 instructions 上限是 16,384 tokens，中文大約一字一 token，留空間給其他規則。
const REFERENCE_CHARS = 12_000

export async function loadTopics(dir) {
  if (!dir) return BUILT_IN
  const files = (await readdir(dir)).filter((name) => name.endsWith('.md')).sort()
  const own = await Promise.all(
    files.map(async (name) => {
      const text = await readFile(join(dir, name), 'utf8')
      return {
        id: `file:${name}`,
        title: text.match(/^#\s+(.+)$/m)?.[1].trim() ?? basename(name, '.md'),
        goal: 'Use the language from the reference notes in a real conversation about this topic.',
        partner: 'A friend who is interested in this topic.',
        reference: text.slice(0, REFERENCE_CHARS),
      }
    }),
  )
  return [...own, ...BUILT_IN]
}
