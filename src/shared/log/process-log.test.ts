import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  addLogSecret,
  flushLog,
  logEnvironment,
  openProcessLog,
  removeLogSecret,
  resetProcessLogForTests,
  setLogRedactorForTests,
  writeLog,
} from './process-log'
import { createRedactor } from './redact'

const dirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  resetProcessLogForTests()
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('process log stderr forwarding and redaction (#10958)', () => {
  it('writes warn and error once to stderr with the same redaction as the log file, keeping info log-only', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-process-log-'))
    dirs.push(dir)
    const stderrLines: string[] = []
    const echoLines: string[] = []
    const token = 'secret-daemon-token-9999'
    addLogSecret(token)
    setLogRedactorForTests(createRedactor({ home: '/Users/alice', secrets: () => [token] }))

    openProcessLog({
      dir,
      name: 'daemon',
      echo: false,
      writeEcho: (line) => echoLines.push(line),
      stderrLevel: 'warn',
      writeStderr: (text) => stderrLines.push(text),
    })

    writeLog('info', 'daemon', 'ordinary startup detail')
    writeLog(
      'warn',
      'settings',
      'Moved the invalid file to /Users/alice/kettu/settings.corrupt.json',
    )
    writeLog('error', 'daemon', `Bad header Bearer ${token} for https://user:pw123@example.com`)
    await flushLog()

    removeLogSecret(token)

    expect(echoLines).toEqual([])
    expect(logEnvironment()).not.toHaveProperty('KETTU_LOG_ECHO')
    expect(stderrLines).toHaveLength(2)
    expect(stderrLines[0]).toContain('[warn] [settings]')
    expect(stderrLines[0]).toContain('~/kettu/settings.corrupt.json')
    expect(stderrLines[0]).not.toContain('/Users/alice')
    expect(stderrLines[1]).toContain('[error] [daemon]')
    expect(stderrLines[1]).not.toContain(token)
    expect(stderrLines[1]).not.toContain('pw123')
    expect(stderrLines[1]).toContain('<redacted>')

    const fileContent = await readFile(path.join(dir, 'daemon.log'), 'utf8')
    const records = fileContent
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { level: string; message: string })
    expect(records.map((record) => record.level)).toEqual(['info', 'warn', 'error'])
    expect(records[1]!.message).toContain('~/kettu/settings.corrupt.json')
    expect(records[2]!.message).not.toContain(token)
    expect(records[2]!.message).not.toContain('pw123')
  })

  it('never emits warn or error twice even when echo is also enabled', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-process-log-echo-'))
    dirs.push(dir)
    const stderrLines: string[] = []
    const echoLines: string[] = []
    setLogRedactorForTests(createRedactor({ home: '/Users/alice' }))

    openProcessLog({
      dir,
      name: 'daemon',
      echo: true,
      writeEcho: (line) => echoLines.push(line),
      stderrLevel: 'warn',
      writeStderr: (text) => stderrLines.push(text),
    })

    writeLog('info', 'daemon', 'hello info in /Users/alice/data')
    writeLog('warn', 'daemon', 'hello warn in /Users/alice/data')
    await flushLog()

    expect(echoLines).toHaveLength(1)
    expect(echoLines[0]).toContain('~/data')
    expect(echoLines[0]).not.toContain('/Users/alice')
    expect(stderrLines).toHaveLength(1)
    expect(stderrLines[0]).toContain('hello warn in ~/data')
    expect(stderrLines[0]).not.toContain('/Users/alice')
  })
})
