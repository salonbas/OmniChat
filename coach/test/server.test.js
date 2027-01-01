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
  const server = createCoach(options).listen(0, '127.0.0.1')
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

test('過期或超量未結算場次會被清理，但正在結算中的場次不受影響', async (t) => {
  const dir = await tempDir()
  const output = { structured_output: { summary: 's', corrections: [], chunks: [], recycled: [] } }
  await writeFile(join(dir, 'claude'), `#!/bin/sh\ncat > /dev/null\nsleep 0.2\necho '${JSON.stringify(output)}'\n`)
  await chmod(join(dir, 'claude'), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${dir}${delimiter}${path}`
  t.after(() => (process.env.PATH = path))

  let current = new Date('2026-12-25T10:00:00Z')
  const { call, begin } = await start(t, { dir, writer: 'claude', explainIn: 'English', now: () => current })

  const stale = await begin()
  const settling = await begin()
  const settlingFinish = call('POST', `/api/sessions/${settling.id}/finish`, { body: { turns: talk('Hello there') } })

  // 讓時間前進超過 2 小時後再開新場次：未結算的 stale 應被清掉，settling 仍須完成。
  current = new Date('2026-12-25T13:00:00Z')
  await begin()
  assert.equal((await call('POST', `/api/sessions/${stale.id}/finish`, { body: { turns: talk('Late') } })).status, 404)
  assert.equal((await settlingFinish).status, 200)

  // 同時間連開超過 50 場時，最舊的未結算場次應被清掉。
  const ids = []
  for (let i = 0; i < 51; i++) ids.push((await begin()).id)
  assert.equal((await call('POST', `/api/sessions/${ids[0]}/finish`, { body: { turns: talk('Old') } })).status, 404)
  assert.equal((await call('POST', `/api/sessions/${ids.at(-1)}/finish`, { body: { turns: talk('New') } })).status, 200)
})

test('兩場不同對話同秒同主題同時結算，筆記檔名不衝突且 recycle.json 保留兩場結果', async (t) => {
  const dir = await tempDir()
  const script = `#!/bin/sh
input=$(cat)
sleep 0.1
if echo "$input" | grep -q "alpha"; then
  echo '{"structured_output":{"summary":"A","corrections":[{"said":"alpha wrong","better":"alpha right","why":"w","cue":"cA"}],"chunks":[],"recycled":[]}}'
else
  echo '{"structured_output":{"summary":"B","corrections":[{"said":"beta wrong","better":"beta right","why":"w","cue":"cB"}],"chunks":[],"recycled":[]}}'
fi
`
  await writeFile(join(dir, 'claude'), script)
  await chmod(join(dir, 'claude'), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${dir}${delimiter}${path}`
  t.after(() => (process.env.PATH = path))

  const fixedNow = new Date('2026-12-25T10:00:00Z')
  const { call, begin } = await start(t, { dir, writer: 'claude', explainIn: 'English', now: () => fixedNow })
  const first = await begin('story')
  const second = await begin('story')

  const [resA, resB] = await Promise.all([
    call('POST', `/api/sessions/${first.id}/finish`, { body: { turns: talk('alpha wrong') } }),
    call('POST', `/api/sessions/${second.id}/finish`, { body: { turns: talk('beta wrong') } }),
  ])
  assert.deepEqual([resA.status, resB.status], [200, 200])
  const bodyA = resA.json()
  const bodyB = resB.json()
  assert.notEqual(bodyA.path, bodyB.path)
  assert.match(await readFile(bodyA.path, 'utf8'), /alpha right/)
  assert.match(await readFile(bodyB.path, 'utf8'), /beta right/)

  const targets = JSON.parse(await readFile(join(dir, 'recycle.json'), 'utf8')).map((item) => item.target).sort()
  assert.deepEqual(targets, ['alpha right', 'beta right'])
})

test('CLI 預設為示範模式（即使有 OPENAI_API_KEY），必須明確加 --live 才啟用付費模式', async (t) => {
  const { spawn } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const serverFile = fileURLToPath(new URL('../server.js', import.meta.url))
  const emptyHome = await tempDir()

  const freePort = () =>
    new Promise((resolve, reject) => {
      const probe = http.createServer()
      probe.once('error', reject)
      probe.listen(0, '127.0.0.1', () => {
        const { port } = probe.address()
        probe.close(() => resolve(String(port)))
      })
    })

  const runCli = (args, extraEnv) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [serverFile, ...args], {
        env: { ...process.env, HOME: emptyHome, OPENAI_API_KEY: '', OPENAI_BASE_URL: '', ...extraEnv },
      })
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        stdout += chunk
        const match = stdout.match(/Open (http:\/\/localhost:\d+)/)
        if (match) resolve({ url: match[1], stdout, stderr, child })
      })
      child.stderr.on('data', (chunk) => (stderr += chunk))
      child.on('error', reject)
      child.on('exit', (code) => resolve({ code, stdout, stderr, child }))
    })

  // 1) 環境有 OPENAI_API_KEY 但未加 --live：必須維持示範模式
  const demoRun = await runCli(['--port', await freePort(), '--dir', await tempDir()], { OPENAI_API_KEY: 'sk-should-stay-demo' })
  t.after(() => demoRun.child.kill())
  assert.ok(demoRun.url, `expected server URL, got exit=${demoRun.code} stderr=${demoRun.stderr}`)
  assert.match(demoRun.stdout, /\(demo\)/)
  const demoSetup = await (await fetch(`${demoRun.url}/api/setup`)).json()
  assert.equal(demoSetup.voice, 'mock')
  assert.equal(demoSetup.billing, null)
  demoRun.child.kill()

  // 2) 加 --live 但沒有 OPENAI_API_KEY：必須失敗退出
  const missingKey = await runCli(['--live', '--port', await freePort(), '--dir', await tempDir()], { OPENAI_API_KEY: '' })
  assert.notEqual(missingKey.code, 0)
  assert.match(missingKey.stderr, /OPENAI_API_KEY/)

  // 3) 加 --live 且有 OPENAI_API_KEY 與自訂 OPENAI_BASE_URL：啟用付費模式並在 /api/setup 回傳費率與自訂 baseUrl（不含 key）
  const liveRun = await runCli(['--live', '--port', await freePort(), '--dir', await tempDir()], {
    OPENAI_API_KEY: 'sk-live-secret-999',
    OPENAI_BASE_URL: 'https://proxy.example/v1/',
  })
  t.after(() => liveRun.child.kill())
  assert.ok(liveRun.url, `expected server URL, got exit=${liveRun.code} stderr=${liveRun.stderr}`)
  assert.doesNotMatch(liveRun.stdout, /sk-live-secret-999/)
  assert.match(liveRun.stdout, /LIVE/)
  const liveSetup = await (await fetch(`${liveRun.url}/api/setup`)).json()
  assert.equal(liveSetup.voice, 'openai-live')
  assert.deepEqual(liveSetup.billing, {
    mode: 'paid',
    model: 'gpt-live-1.2',
    rate: '$0.05/min',
    notesModel: 'claude-opus-5-6',
    baseUrl: 'https://proxy.example/v1',
  })
  assert.doesNotMatch(JSON.stringify(liveSetup), /sk-live-secret-999/)
  liveRun.child.kill()
})
