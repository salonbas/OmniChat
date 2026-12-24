import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'

/** 用這台電腦已登入的 Claude Code 跑一次，不帶工具與個人設定。task 只用在錯誤訊息。 */
export function runClaude({ task, model, system, prompt, args = [], signal }) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'claude',
      [
        '-p', '--model', model, '--safe-mode', '--tools', '', '--no-session-persistence',
        '--output-format', 'json', '--system-prompt', system, ...args,
      ],
      // spawn 的 timeout 在指令不存在時不會清掉計時器，程序會多留到逾時，所以時限由 signal 帶進來。
      { cwd: tmpdir(), signal },
    )
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('error', (error) => {
      if (error.code === 'ENOENT') return reject(new Error('The claude command was not found. Install Claude Code first.'))
      if (error.name === 'AbortError') return reject(new Error(`Claude took too long to ${task}.`))
      reject(error)
    })
    child.on('close', (code) => {
      try {
        const output = JSON.parse(stdout)
        if (output.is_error) throw new Error(output.result)
        resolve(output)
      } catch (error) {
        reject(new Error(`Claude could not ${task} (exit ${code}): ${stderr.trim() || error.message}`))
      }
    })
    child.stdin.on('error', () => {})
    child.stdin.end(prompt)
  })
}
