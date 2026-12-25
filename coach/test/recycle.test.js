import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pickDue, reschedule } from '../lib/recycle.js'
import { openStore } from '../lib/store.js'

const day = (date) => new Date(`2026-12-${date}T22:30:00`)
const item = (id, due, hits = 0) => ({ id, target: `target ${id}`, cue: `cue ${id}`, hits, due })
const notes = (partial) => ({ corrections: [], chunks: [], recycled: [], ...partial })

test('只帶到期的項目，最舊的先，一次最多 4 個', () => {
  const items = [item('f', '2026-12-25'), ...['e', 'd', 'c', 'b', 'a'].map((id, i) => item(id, `2026-12-1${5 - i}`))]
  assert.deepEqual(pickDue(items, day(24)).map(({ id }) => id), ['a', 'b', 'c', 'd'])
})

test('講得出來就拉長間隔，講不出來下次再問，連續成功後畢業', () => {
  const items = [item('first', '2026-12-24'), item('missed', '2026-12-20', 2), item('last', '2026-12-24', 4), item('later', '2026-12-30', 1)]
  const next = reschedule({
    items,
    asked: items.slice(0, 3),
    notes: notes({ recycled: [{ id: 'first', recalled: true }, { id: 'missed', recalled: false }, { id: 'last', recalled: true }] }),
    now: day(24),
  })
  assert.deepEqual(
    next.map(({ id, hits, due }) => [id, hits, due]),
    [['first', 1, '2026-12-27'], ['missed', 0, '2026-12-24'], ['later', 1, '2026-12-30']],
  )
})

test('沒被問到的項目，就算模型說講得出來也不動', () => {
  const items = [item('a', '2026-12-30', 1)]
  assert.deepEqual(reschedule({ items, asked: [], notes: notes({ recycled: [{ id: 'a', recalled: true }] }), now: day(24) }), items)
})

test('新項目當天就到期，每類最多 3 個，已經有的不重複加', () => {
  const corrections = ['Target A', 'one', 'two', 'three'].map((better) => ({ better, cue: `cue ${better}` }))
  const next = reschedule({ items: [item('a', '2026-12-30')], asked: [], notes: notes({ corrections, chunks: [{ chunk: 'ONE', cue: 'x' }] }), now: day(24) })
  assert.deepEqual(next.map(({ target, due }) => [target, due]), [['target a', '2026-12-30'], ['one', '2026-12-24'], ['two', '2026-12-24']])
})

test('回收清單壞掉時報錯，不當成空清單蓋掉', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'coach-'))
  const store = openStore(dir)
  assert.deepEqual(await store.readItems(), [])
  await writeFile(join(dir, 'recycle.json'), '[{"id": ')
  await assert.rejects(store.readItems(), /recycle\.json/)
})

test('併發呼叫 writeItems 不會因共用暫存檔名互相競態失敗', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'coach-'))
  const store = openStore(dir)
  await Promise.all(Array.from({ length: 20 }, (_, i) => store.writeItems([item(`k${i}`, '2026-12-25')])))
  const saved = await store.readItems()
  assert.equal(saved.length, 1)
  assert.match(saved[0].id, /^k\d+$/)
})
