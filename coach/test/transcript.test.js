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

test('對方在講到一半時應一聲，不切斷正在講的人', () => {
  const turns = group(['user', 'I missed', 0, 900], ['assistant', 'Mm-hm.', 800, 1100], ['user', ' the bus', 1000, 1900], ['user', ' yesterday', 1900, 2400])
  assert.deepEqual(turns, ['user: I missed the bus yesterday', 'assistant: Mm-hm.'])
})

test('對方問一句、馬上回答，算兩段', () => {
  const turns = group(['user', 'I went home.', 0, 3000], ['assistant', 'Why?', 3300, 3700], ['user', ' Because I was tired.', 4200, 6000])
  assert.deepEqual(turns, ['user: I went home.', 'assistant: Why?', 'user: Because I was tired.'])
})

test('短短打斷一下，AI 很快接話，仍是新的一段', () => {
  const turns = group(['assistant', 'So what did', 0, 1000], ['user', 'Wait.', 800, 1400], ['assistant', 'Sorry, go ahead.', 1700, 2500])
  assert.deepEqual(turns, ['assistant: So what did', 'user: Wait.', 'assistant: Sorry, go ahead.'])
})

test('打斷之後，AI 的下一句是新的一段', () => {
  const turns = group(['assistant', 'So what did', 0, 1000], ['user', 'Wait, I forgot.', 900, 2500], ['assistant', ' you', 1000, 1100], ['assistant', ' Go on.', 3400, 3900])
  assert.deepEqual(turns, ['assistant: So what did you', 'user: Wait, I forgot.', 'assistant: Go on.'])
})

test('學習者的文字比 AI 的回答晚到，順序仍照講話時間', () => {
  const turns = group(
    ['assistant', 'Hi?', 0, 500],
    ['assistant', ' Really?', 6000, 6500],
    ['user', 'I went', 2000, 2500],
    ['user', ' home', 2600, 3000],
  )
  assert.deepEqual(turns, ['assistant: Hi?', 'user: I went home', 'assistant: Really?'])
})
