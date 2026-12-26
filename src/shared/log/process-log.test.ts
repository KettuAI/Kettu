import { EventEmitter } from 'node:events'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createOutputErrorRecorder,
  ignoreOutputErrors,
  writeOutputSafely,
} from '../../daemon/closed-output'
import {
  addLogSecret,
  flushLog,
  logEnvironment,
  logLevel,
  logProcessFailures,
  openProcessLog,
  openProcessLogFromEnv,
  removeLogSecret,
  resetProcessLogForTests,
  setLogRedactorForTests,
  sideLog,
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

  it('keeps writing to the log file without throwing when stderr writes fail with EIO, ENOSPC, or EPIPE', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-process-log-stderr-err-'))
    dirs.push(dir)
    const codes = ['EIO', 'ENOSPC', 'EPIPE'] as const
    let nextCode: (typeof codes)[number] = 'EIO'

    openProcessLog({
      dir,
      name: 'daemon',
      echo: false,
      stderrLevel: 'warn',
      writeStderr: () => {
        throw Object.assign(new Error(`write ${nextCode}`), { code: nextCode })
      },
    })

    for (const code of codes) {
      nextCode = code
      expect(() => writeLog('warn', 'daemon', `warning during ${code}`)).not.toThrow()
    }
    await flushLog()

    const fileContent = await readFile(path.join(dir, 'daemon.log'), 'utf8')
    const records = fileContent
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { level: string; message: string })
    expect(records.map((record) => record.message)).toEqual([
      'warning during EIO',
      'warning during ENOSPC',
      'warning during EPIPE',
    ])
  })

  it('does not echo back to stderr from uncaughtExceptionMonitor in logProcessFailures', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-process-log-failures-'))
    dirs.push(dir)
    const stderrLines: string[] = []
    openProcessLog({
      dir,
      name: 'daemon',
      echo: false,
      stderrLevel: 'warn',
      writeStderr: (text) => stderrLines.push(text),
    })

    const before = new Set(process.listeners('uncaughtExceptionMonitor'))
    logProcessFailures({ rejections: false })
    const added = process
      .listeners('uncaughtExceptionMonitor')
      .filter((listener) => !before.has(listener))
    try {
      expect(added).toHaveLength(1)
      ;(added[0] as (error: Error, origin: NodeJS.UncaughtExceptionOrigin) => void)(
        new Error('fatal boom'),
        'uncaughtException',
      )
    } finally {
      for (const listener of added) {
        process.off('uncaughtExceptionMonitor', listener)
      }
    }

    expect(stderrLines).toEqual([])
    const fileContent = await readFile(path.join(dir, 'daemon.log'), 'utf8')
    expect(fileContent).toContain('uncaughtException: Error: fatal boom')
  })

  it('handles async stdout/stderr stream errors (EIO, ENOSPC, EPIPE) without exiting or looping back to stderr', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-process-log-stream-err-'))
    dirs.push(dir)
    const codes = ['EIO', 'ENOSPC', 'EPIPE'] as const
    let stderrWriteCount = 0
    let currentCode: (typeof codes)[number] = 'EIO'

    const stdout = Object.assign(new EventEmitter(), {
      write: () => {
        stdout.emit(
          'error',
          Object.assign(new Error(`stdout ${currentCode}`), { code: currentCode }),
        )
        return false
      },
    })
    const stderr = Object.assign(new EventEmitter(), {
      write: () => {
        stderrWriteCount++
        stderr.emit(
          'error',
          Object.assign(new Error(`stderr ${currentCode}`), { code: currentCode }),
        )
        return false
      },
    })
    const target = { stdout, stderr, exit: vi.fn() }
    const recordOutputError = createOutputErrorRecorder((stream, detail) => {
      writeLog('warn', 'daemon', `Could not write daemon ${stream} output (${detail})`, undefined, {
        fileOnly: true,
      })
    })
    ignoreOutputErrors(target as never, recordOutputError)

    openProcessLog({
      dir,
      name: 'daemon',
      echo: false,
      stderrLevel: 'warn',
      writeStderr: (text) =>
        void writeOutputSafely(stderr, text, (error) => recordOutputError('stderr', error)),
      onStderrError: (error) => recordOutputError('stderr', error),
    })

    for (const code of codes) {
      currentCode = code
      writeOutputSafely(stdout, `start ${code}\n`, (error) => recordOutputError('stdout', error))
      writeLog('warn', 'daemon', `daemon warning on ${code}`)
    }
    await flushLog()

    expect(target.exit).not.toHaveBeenCalled()
    // File-only output error logs must never loop back into stderr writes.
    expect(stderrWriteCount).toBe(codes.length)

    const fileContent = await readFile(path.join(dir, 'daemon.log'), 'utf8')
    const records = fileContent
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { level: string; message: string })
    for (const code of codes) {
      expect(records.some((record) => record.message === `daemon warning on ${code}`)).toBe(true)
      expect(
        records.some(
          (record) => record.message === `Could not write daemon stdout output (${code})`,
        ),
      ).toBe(true)
      expect(
        records.some(
          (record) => record.message === `Could not write daemon stderr output (${code})`,
        ),
      ).toBe(true)
    }
  })

  it('runs onPrune at open and on interval while keeping pruneExclude files from being unlinked', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-process-log-prune-'))
    dirs.push(dir)
    const protectedLog = path.join(dir, 'service-output.log')
    const staleLog = path.join(dir, 'stale.log')
    await writeFile(protectedLog, 'service output\n', 'utf8')
    await writeFile(staleLog, 'old log\n', 'utf8')
    await utimes(protectedLog, new Date(0), new Date(0))
    await utimes(staleLog, new Date(0), new Date(0))

    let pruneCalls = 0
    openProcessLog({
      dir,
      name: 'daemon',
      echo: false,
      prune: true,
      pruneExclude: [protectedLog],
      onPrune: () => {
        pruneCalls++
      },
      pruneIntervalMs: 25,
    })

    await vi.waitFor(() => {
      expect(pruneCalls).toBeGreaterThanOrEqual(2)
    })

    expect(await readFile(protectedLog, 'utf8')).toBe('service output\n')
    await expect(readFile(staleLog, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.skipIf(process.platform === 'win32')(
    'tightens existing log folder and regular log/verbose files on startup without modifying parent folders or symlinks',
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'kettu-process-log-perm-'))
      dirs.push(root)
      const sharedParent = path.join(root, 'shared-parent')
      const logDir = path.join(sharedParent, 'logs')
      const outsideDir = path.join(root, 'outside')
      await mkdir(logDir, { recursive: true, mode: 0o755 })
      await mkdir(outsideDir, { mode: 0o755 })
      await chmod(sharedParent, 0o755)
      await chmod(logDir, 0o755)
      await chmod(outsideDir, 0o755)

      const existingMain = path.join(logDir, 'daemon.log')
      const existingRotated = path.join(logDir, 'daemon.1.log')
      const existingVerbose = path.join(logDir, 'verbose-agent-claude.log')
      const outsideFile = path.join(outsideDir, 'keep-mode.log')
      const linkedLog = path.join(logDir, 'linked.log')
      for (const file of [existingMain, existingRotated, existingVerbose, outsideFile]) {
        await writeFile(file, 'old\n', 'utf8')
        await chmod(file, 0o644)
      }
      await symlink(outsideFile, linkedLog)

      openProcessLog({
        dir: logDir,
        name: 'daemon',
        verbose: true,
        echo: false,
        prune: true,
      })
      writeLog('info', 'daemon', 'started')
      sideLog('verbose', 'agent-new').write('traffic', 'prompt detail')
      await flushLog()

      expect((await stat(sharedParent)).mode & 0o777).toBe(0o755)
      expect((await stat(logDir)).mode & 0o777).toBe(0o700)
      expect((await stat(existingMain)).mode & 0o777).toBe(0o600)
      expect((await stat(existingRotated)).mode & 0o777).toBe(0o600)
      expect((await stat(existingVerbose)).mode & 0o777).toBe(0o600)
      expect((await stat(path.join(logDir, 'verbose-agent-new.log'))).mode & 0o777).toBe(0o600)
      // Symlink target outside the log directory must not be modified.
      expect((await lstat(linkedLog)).isSymbolicLink()).toBe(true)
      expect((await stat(outsideFile)).mode & 0o777).toBe(0o644)
    },
  )

  it('falls back to info for Object.prototype keys in KETTU_LOG_LEVEL while accepting valid levels', async () => {
    for (const bogus of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      resetProcessLogForTests()
      const dir = await mkdtemp(path.join(tmpdir(), 'kettu-process-log-level-'))
      dirs.push(dir)
      process.env.KETTU_LOG_DIR = dir
      process.env.KETTU_LOG_LEVEL = bogus

      openProcessLogFromEnv('daemon')
      expect(logLevel(), bogus).toBe('info')
      expect(logEnvironment().KETTU_LOG_LEVEL, bogus).toBe('info')

      writeLog('debug', 'daemon', 'should be filtered out')
      writeLog('info', 'daemon', 'should be written')
      await flushLog()

      const records = (await readFile(path.join(dir, 'daemon.log'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { level: string; message: string })
      expect(records.map((record) => record.level)).toEqual(['info'])
    }

    for (const valid of ['debug', 'info', 'warn', 'error'] as const) {
      resetProcessLogForTests()
      const dir = await mkdtemp(path.join(tmpdir(), `kettu-process-log-${valid}-`))
      dirs.push(dir)
      process.env.KETTU_LOG_DIR = dir
      process.env.KETTU_LOG_LEVEL = valid

      openProcessLogFromEnv('daemon')
      expect(logLevel(), valid).toBe(valid)
      expect(logEnvironment().KETTU_LOG_LEVEL, valid).toBe(valid)
    }
  })
})
