import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { FIXES, LINES } from '../public/voices/mock-script.js'
import { createCoach } from '../server.js'

const tempDir = () => mkdtemp(join(tmpdir(), 'coach-'))

async function start(t, options) {
  const server = createCoach({ voice: 'mock', ...options }).listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  t.after(() => server.close())
  const { port } = server.address()

  // fetch 不能改 Host，所以直接用 http。
  const call = (method, path, { body, headers } = {}) =>
    new Promise((resolve, reject) => {
      const own = { host: `localhost:${port}`, origin: `http://localhost:${port}` }
      const request = http.request({ port, host: '127.0.0.1', method, path, headers: { ...own, ...headers } }, async (response) => {
        let text = ''
        for await (const chunk of response) text += chunk
        resolve({ status: response.statusCode, text, json: () => JSON.parse(text) })
      })
      request.on('error', reject)
      request.end(body && JSON.stringify(body))
    })
  const begin = async (topicId = 'story') =>
    (await call('POST', '/api/sessions', { body: { topicId, level: 'B1', minutes: 5 } })).json()
  return { call, begin }
}

const talk = (text) => [{ role: 'assistant', text: 'Hi!' }, { role: 'user', text }]

test('第一次講錯的句子寫進筆記，第二次開始就帶進對話，講出來後排到之後', async (t) => {
  const dir = await tempDir()
  const { call, begin } = await start(t, { dir })

  const first = await begin()
  assert.deepEqual(first.asked, [])
  const done = await call('POST', `/api/sessions/${first.id}/finish`, { body: { turns: talk(LINES.talk.learner[0]) } })
  const { path, next } = done.json()
  const { said, better, cue } = FIXES.corrections[0]
  assert.match(await readFile(path, 'utf8'), new RegExp(`\\| ${said} \\| ${better} \\|`))
  assert.ok(next.some((item) => item.target === better))

  const second = await begin()
  assert.ok(second.asked.some((item) => item.target === better && item.cue === cue))
  await call('POST', `/api/sessions/${second.id}/finish`, { body: { turns: talk(better) } })
  assert.ok(!(await begin()).asked.some((item) => item.target === better))
})

test('寫筆記失敗時逐字稿還在，回收清單不動，可以用同一個 session 重試', async (t) => {
  const dir = await tempDir()
  const { call, begin } = await start(t, { dir, writer: 'claude', explainIn: 'English' })
  const { id } = await begin()
  const finish = () => call('POST', `/api/sessions/${id}/finish`, { body: { turns: talk('I go there yesterday') } })

  const path = process.env.PATH
  process.env.PATH = dir
  t.after(() => (process.env.PATH = path))
  const failed = await finish()
  assert.equal(failed.status, 502)
  const saved = failed.json().error.match(/saved in (.+)\.$/)[1]
  assert.match(await readFile(saved, 'utf8'), /I go there yesterday/)
  await assert.rejects(readFile(join(dir, 'recycle.json')), { code: 'ENOENT' })

  assert.equal((await finish()).status, 502)
})

test('同一場對話同時結算兩次，只寫一次筆記、只排一次回收', async (t) => {
  const dir = await tempDir()
  await writeFile(join(dir, 'recycle.json'), JSON.stringify([{ id: 'old', target: 'worth it', cue: 'c', hits: 0, due: '2026-01-01' }]))
  const output = { structured_output: { summary: 's', corrections: [], chunks: [], recycled: [{ id: 'old', recalled: true }] } }
  await writeFile(join(dir, 'claude'), `#!/bin/sh\ncat > /dev/null\necho x >> "${dir}/calls"\nsleep 0.2\necho '${JSON.stringify(output)}'\n`)
  await chmod(join(dir, 'claude'), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${dir}${delimiter}${path}`
  t.after(() => (process.env.PATH = path))

  const { call, begin } = await start(t, { dir, writer: 'claude', explainIn: 'English' })
  const { id } = await begin()
  const finish = () => call('POST', `/api/sessions/${id}/finish`, { body: { turns: talk('It was worth it') } })
  const [one, two] = await Promise.all([finish(), finish()])
  assert.equal(await readFile(join(dir, 'calls'), 'utf8'), 'x\n')
  assert.deepEqual([one.status, two.status], [200, 200])
  assert.deepEqual(one.json(), two.json())
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'recycle.json'), 'utf8')).map(({ hits }) => hits), [1])
  assert.equal((await finish()).status, 404)
})

test('其他網站不能透過瀏覽器使用這個 server', async (t) => {
  const { call } = await start(t, { dir: await tempDir() })
  assert.equal((await call('GET', '/api/setup', { headers: { host: 'evil.example:4173' } })).status, 403)
  assert.equal((await call('POST', '/api/sessions', { headers: { origin: 'https://evil.example' }, body: {} })).status, 403)
  assert.equal((await call('GET', '/../server.js')).status, 404)
})

test('可以用自己資料夾裡的 Markdown 當主題', async (t) => {
  const topicsDir = join(await tempDir(), 'topics')
  await mkdir(topicsDir)
  await writeFile(join(topicsDir, 'day-1.md'), '# Ordering coffee\n\nCould I get a flat white?')
  const { call, begin } = await start(t, { dir: await tempDir(), topicsDir })
  assert.equal((await call('GET', '/api/setup')).json().topics[0].title, 'Ordering coffee')
  assert.equal((await begin('file:day-1.md')).topic, 'Ordering coffee')
})
