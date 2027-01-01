// @ts-check
// Starts a packaged kettu-core and has it read one log into a new database, so that a release shows
// whether the program works as it was built, signed and packed:
//
//   node tools/workflow/check-core.mjs <program>

import { spawn } from 'node:child_process'
import console from 'node:console'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const LIMIT_MS = 30_000

const program = process.argv[2]
if (!program) {
  console.error('usage: node tools/workflow/check-core.mjs <program>')
  process.exit(2)
}

const home = mkdtempSync(path.join(tmpdir(), 'kettu-core-check-'))
const logs = path.join(home, '.claude', 'projects', 'demo')
mkdirSync(logs, { recursive: true })
writeFileSync(
  path.join(logs, '8a2f6a0e-0000-4000-8000-000000000001.jsonl'),
  `${JSON.stringify({
    type: 'assistant',
    timestamp: '2026-12-20T10:00:00.000Z',
    sessionId: '8a2f6a0e-0000-4000-8000-000000000001',
    cwd: '/demo',
    message: {
      id: 'msg_1',
      model: 'claude-sonnet-4-6',
      stop_reason: 'end_turn',
      usage: { input_tokens: 120, output_tokens: 30 },
    },
  })}\n`,
)

const child = spawn(program, [], { stdio: ['pipe', 'pipe', 'inherit'] })
/** @param {object} request */
const send = (request) => child.stdin.write(`${JSON.stringify({ service: 'usage', ...request })}\n`)
/** @param {string} reason */
const fail = (reason) => {
  child.kill('SIGKILL')
  console.error(`::error::kettu-core from the package does not work: ${reason}`)
  process.exitCode = 1
}
const timer = setTimeout(() => fail(`no answer within ${LIMIT_MS / 1000} s`), LIMIT_MS)

const { version } = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8'),
)
child.on('error', (error) => fail(error.message))
child.stdin.on('error', () => {})
let answered = false
createInterface({ input: child.stdout }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.type === 'hello') {
    if (message.version !== version) fail(`it is version ${message.version}, not ${version}`)
    send({ op: 'open', file: path.join(home, 'usage.db') })
    send({ id: 1, op: 'scan', agents: ['claude-code'], envs: {}, home })
  } else if (message.type === 'ready' && message.status !== 'created') {
    fail(`its database opened as ${message.status}`)
  } else if (message.type === 'error') {
    fail(message.message)
  } else if (message.type === 'result' && message.id === 1) {
    const from = Date.UTC(2026, 11, 20)
    const sources = { 'claude-code': 'log' }
    send({ id: 2, op: 'totals', from, to: from + 86_400_000, sources })
  } else if (message.type === 'result' && message.id === 2) {
    const [total] = message.value
    answered = total?.input === 120 && total.output === 30
    if (!answered) fail(`it counted ${JSON.stringify(message.value)}`)
    child.stdin.end()
  }
})
child.on('close', (code, signal) => {
  clearTimeout(timer)
  rmSync(home, { recursive: true, force: true })
  if (process.exitCode) return
  if (answered && code === 0) console.log(`kettu-core ${version} works: ${program}`)
  else fail(`it ended with ${signal ?? `code ${code}`}`)
})
