import assert from 'node:assert/strict'
import test from 'node:test'
import { createTranscript } from '../public/transcript.js'

function group(...deltas) {
  const transcript = createTranscript()
  for (const [role, delta, startMs, endMs] of deltas) transcript.add({ role, delta, startMs, endMs })
  return transcript.turns().map(({ role, text }) => `${role}: ${text}`)
}

test('停下來想很久再接著講，仍是同一段', () => {
  assert.deepEqual(group(['user', 'I went', 0, 500], ['user', ' home', 9000, 9400]), ['user: I went home'])
})

test('對方中途應一聲，不切斷正在講的人', () => {
  const turns = group(['user', 'I missed', 0, 900], ['assistant', 'Mm-hm.', 1000, 1300], ['user', ' the bus', 1400, 1900])
  assert.deepEqual(turns, ['user: I missed the bus', 'assistant: Mm-hm.'])
})

test('學習者的文字比 AI 的回答晚到，順序仍照講話時間', () => {
  const turns = group(
    ['assistant', 'Hi?', 0, 500],
    ['assistant', ' Really?', 6000, 6500],
    ['user', 'I went', 2000, 2500],
    ['user', ' home', 2600, 3000],
  )
  assert.deepEqual(turns, ['assistant: Hi?', 'user: I went home', 'assistant:  Really?'])
})
