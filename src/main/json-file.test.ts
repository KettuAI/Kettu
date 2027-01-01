import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushBeforeExit, JsonFileWriter, readJsonFile, writeFileAtomic } from './json-file'
import type { Logger } from './log'
import { inspectSettingsFile, SettingsStore } from './settings'

interface RecordedLog {
  errors: Array<{ message: string; error: unknown }>
  logger: Logger
}

function makeLogger(): RecordedLog {
  const errors: Array<{ message: string; error: unknown }> = []
  return {
    errors,
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (message, error) => {
        errors.push({ message, error })
      },
    },
  }
}

const canEnforceDirPermissions =
  process.platform !== 'win32' && (typeof process.getuid !== 'function' || process.getuid() !== 0)

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kettu-json-file-'))
})

afterEach(async () => {
  await chmod(dir, 0o755).catch(() => {})
  await rm(dir, { recursive: true, force: true })
})

describe('JsonFileWriter.flush() error propagation and retries (#7525)', () => {
  it.runIf(canEnforceDirPermissions)(
    'rejects flush() on EACCES, keeps the pending value and unref retry timer, and succeeds once permissions recover',
    async () => {
      const file = join(dir, 'settings.json')
      await writeFile(file, `${JSON.stringify({ theme: 'light' })}\n`, 'utf8')
      const { logger, errors } = makeLogger()
      const writer = new JsonFileWriter(file, logger)

      writer.schedule({ theme: 'dark' })
      expect(writer.hasPending).toBe(true)
      await chmod(dir, 0o555)

      await expect(writer.flush()).rejects.toMatchObject({ code: 'EACCES' })
      expect(errors).toHaveLength(1)
      expect(writer.hasPending).toBe(true)
      const retryTimer = (writer as unknown as { retryTimer: NodeJS.Timeout | null }).retryTimer
      expect(retryTimer).not.toBeNull()
      expect(retryTimer?.hasRef()).toBe(false)

      await chmod(dir, 0o755)
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ theme: 'light' })

      await writer.flush()
      expect(writer.hasPending).toBe(false)
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ theme: 'dark' })
    },
  )

  it('rejects flush() when atomic write is blocked on disk and persists once unblocked', async () => {
    const file = join(dir, 'settings.json')
    await writeFile(file, `${JSON.stringify({ theme: 'light' })}\n`, 'utf8')
    const { logger, errors } = makeLogger()
    const writer = new JsonFileWriter(file, logger, 500, 60_000)

    await chmod(dir, 0o555)
    writer.schedule({ theme: 'dark' })

    await expect(writer.flush()).rejects.toThrow()
    expect(errors).toHaveLength(1)
    expect(writer.hasPending).toBe(true)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ theme: 'light' })

    await chmod(dir, 0o755)
    await writer.flush()
    expect(writer.hasPending).toBe(false)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ theme: 'dark' })
  })

  it('retries within the configured retry budget and resolves once a transient failure recovers', async () => {
    const file = join(dir, 'settings.json')
    const { logger, errors } = makeLogger()
    let attempts = 0
    const writer = new JsonFileWriter(file, logger, 500, 60_000, async (target, data) => {
      attempts++
      if (attempts < 3) {
        throw Object.assign(new Error('transient lock'), { code: 'EBUSY' })
      }
      await writeFileAtomic(target, data)
    })

    writer.schedule({ theme: 'dark' })
    await writer.flush({ retries: 3, retryDelayMs: 5, timeoutMs: 2_000 })

    expect(attempts).toBe(3)
    expect(errors).toHaveLength(2)
    expect(writer.hasPending).toBe(false)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ theme: 'dark' })
  })

  it('stops retrying when retries or timeoutMs are exhausted, rejects, and retains pending data', async () => {
    const file = join(dir, 'settings.json')
    const { logger } = makeLogger()
    let attempts = 0
    let fail = true
    const writer = new JsonFileWriter(file, logger, 500, 60_000, async (target, data) => {
      attempts++
      if (fail) {
        throw Object.assign(new Error(`disk full #${attempts}`), { code: 'ENOSPC' })
      }
      await writeFileAtomic(target, data)
    })

    writer.schedule({ theme: 'dark' })
    await expect(writer.flush({ retries: 2, retryDelayMs: 5, timeoutMs: 2_000 })).rejects.toThrow(
      'disk full #3',
    )
    expect(attempts).toBe(3)
    expect(writer.hasPending).toBe(true)

    // With timeoutMs = 0, flush makes one attempt and rejects without sleeping for retries.
    await expect(writer.flush({ retries: 5, retryDelayMs: 50, timeoutMs: 0 })).rejects.toThrow(
      'disk full #4',
    )
    expect(attempts).toBe(4)

    fail = false
    await writer.flush()
    expect(writer.hasPending).toBe(false)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ theme: 'dark' })
  })

  it('drains a concurrent schedule() arriving during flush() and rejects if that follow-up write fails', async () => {
    const file = join(dir, 'settings.json')
    const { logger } = makeLogger()
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let markFirstStarted!: () => void
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve
    })

    const attempted: Array<{ theme: string }> = []
    let failSecond = true
    const writer = new JsonFileWriter(file, logger, 60_000, 60_000, async (target, data) => {
      const parsed = JSON.parse(data) as { theme: string }
      attempted.push(parsed)
      if (parsed.theme === 'v1') {
        markFirstStarted()
        await firstGate
        await writeFileAtomic(target, data)
        return
      }
      if (failSecond) {
        throw Object.assign(new Error('second write failed'), { code: 'EACCES' })
      }
      await writeFileAtomic(target, data)
    })

    writer.schedule({ theme: 'v1' })
    const flushing = writer.flush()
    await firstStarted

    // Concurrent newer change arrives while v1 is being written (sets a long debounce timer).
    writer.schedule({ theme: 'v2' })
    releaseFirst()

    // flush() must clear v2's debounce timer, attempt v2, and reject with v2's error.
    await expect(flushing).rejects.toThrow('second write failed')
    expect(attempted).toEqual([{ theme: 'v1' }, { theme: 'v2' }])
    expect(writer.hasPending).toBe(true)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ theme: 'v1' })

    // Once storage recovers, retrying flush() lands v2.
    failSecond = false
    await writer.flush()
    expect(writer.hasPending).toBe(false)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ theme: 'v2' })
  })

  it('resolves flush() when an older write fails but a concurrent newer write succeeds, without rolling back', async () => {
    const file = join(dir, 'settings.json')
    const { logger } = makeLogger()
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let markFirstStarted!: () => void
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve
    })

    const attempted: Array<{ theme: string }> = []
    const writer = new JsonFileWriter(file, logger, 60_000, 15, async (target, data) => {
      const parsed = JSON.parse(data) as { theme: string }
      attempted.push(parsed)
      if (parsed.theme === 'v1') {
        markFirstStarted()
        await firstGate
        throw Object.assign(new Error('stale write failed'), { code: 'EBUSY' })
      }
      await writeFileAtomic(target, data)
    })

    writer.schedule({ theme: 'v1' })
    const flushing = writer.flush()
    await firstStarted

    writer.schedule({ theme: 'v2' })
    releaseFirst()

    await expect(flushing).resolves.toBeUndefined()
    expect(writer.hasPending).toBe(false)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ theme: 'v2' })

    // Wait past retryMs to confirm stale v1 is never retried over v2.
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(attempted).toEqual([{ theme: 'v1' }, { theme: 'v2' }])
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ theme: 'v2' })
  })

  it('retains only the latest value when both an in-flight write and a concurrent newer write fail', async () => {
    const file = join(dir, 'settings.json')
    const { logger } = makeLogger()
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let markFirstStarted!: () => void
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve
    })

    const attempted: Array<{ theme: string }> = []
    let failWrites = true
    const writer = new JsonFileWriter(file, logger, 60_000, 60_000, async (target, data) => {
      const parsed = JSON.parse(data) as { theme: string }
      attempted.push(parsed)
      if (attempted.length === 1) {
        markFirstStarted()
        await firstGate
      }
      if (failWrites) {
        throw Object.assign(new Error(`failed ${parsed.theme}`), { code: 'EACCES' })
      }
      await writeFileAtomic(target, data)
    })

    writer.schedule({ theme: 'v1' })
    const flushing = writer.flush()
    await firstStarted

    writer.schedule({ theme: 'v2' })
    releaseFirst()

    await expect(flushing).rejects.toThrow('failed v2')
    expect(writer.hasPending).toBe(true)

    failWrites = false
    await writer.flush()
    expect(attempted).toEqual([{ theme: 'v1' }, { theme: 'v2' }, { theme: 'v2' }])
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ theme: 'v2' })
  })

  it('rejects all concurrent flush() callers sharing one failed in-flight write without duplicating writes', async () => {
    const file = join(dir, 'settings.json')
    const { logger } = makeLogger()
    let releaseWrite!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseWrite = resolve
    })
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })

    let attempts = 0
    const writer = new JsonFileWriter(file, logger, 60_000, 60_000, async () => {
      attempts++
      markStarted()
      await gate
      throw Object.assign(new Error('shared write failed'), { code: 'EIO' })
    })

    writer.schedule({ theme: 'dark' })
    const first = writer.flush()
    await started
    const second = writer.flush()

    releaseWrite()
    const [r1, r2] = await Promise.allSettled([first, second])
    expect(r1.status).toBe('rejected')
    expect(r2.status).toBe('rejected')
    expect((r1 as PromiseRejectedResult).reason).toMatchObject({ message: 'shared write failed' })
    expect((r2 as PromiseRejectedResult).reason).toMatchObject({ message: 'shared write failed' })
    expect(attempts).toBe(1)
    expect(writer.hasPending).toBe(true)
  })

  it('preserves background retry backoff during normal runtime without unhandled rejections', async () => {
    const file = join(dir, 'settings.json')
    const { logger, errors } = makeLogger()
    let fail = true
    const writer = new JsonFileWriter(file, logger, 5, 15, async (target, data) => {
      if (fail) throw Object.assign(new Error('temporary error'), { code: 'EBUSY' })
      await writeFileAtomic(target, data)
    })

    writer.schedule({ theme: 'dark' })
    await vi.waitFor(() => expect(errors.length).toBeGreaterThanOrEqual(1), {
      timeout: 10_000,
      interval: 5,
    })
    expect(writer.hasPending).toBe(true)

    fail = false
    await vi.waitFor(
      async () => {
        expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ theme: 'dark' })
      },
      { timeout: 10_000, interval: 10 },
    )
    expect(writer.hasPending).toBe(false)
  })

  it('rejects flush() immediately when a value cannot be serialized to JSON', async () => {
    const file = join(dir, 'settings.json')
    const { logger, errors } = makeLogger()
    const writer = new JsonFileWriter(file, logger, 500, 60_000)

    const circular: Record<string, unknown> = {}
    circular.self = circular
    writer.schedule(circular)

    await expect(writer.flush({ retries: 3, retryDelayMs: 5 })).rejects.toThrow(TypeError)
    expect(errors).toHaveLength(1)
    expect(writer.hasPending).toBe(false)
  })
})

describe('flushBeforeExit', () => {
  it('awaits every target even when one rejects, logs each failure, and throws AggregateError', async () => {
    const { logger, errors } = makeLogger()
    let slowFinished = false

    const errA = new Error('settings write failed')
    const errB = new Error('sharing write failed')

    let caught: unknown = null
    try {
      await flushBeforeExit(
        [
          {
            name: 'settings',
            flush: async () => {
              throw errA
            },
          },
          {
            name: 'window-state',
            flush: async () => {
              await new Promise((resolve) => setTimeout(resolve, 25))
              slowFinished = true
            },
          },
          {
            name: 'sharing',
            flush: () => {
              throw errB
            },
          },
        ],
        logger,
      )
    } catch (error) {
      caught = error
    }

    expect(slowFinished).toBe(true)
    expect(caught).toBeInstanceOf(AggregateError)
    const agg = caught as AggregateError
    expect(agg.message).toContain('settings')
    expect(agg.message).toContain('sharing')
    expect(agg.errors).toEqual([errA, errB])
    expect(errors).toEqual([
      { message: 'Could not flush settings before exit', error: errA },
      { message: 'Could not flush sharing before exit', error: errB },
    ])
  })

  it('resolves without errors when all targets flush cleanly', async () => {
    const { logger, errors } = makeLogger()
    await expect(
      flushBeforeExit(
        [
          { name: 'settings', flush: async () => {} },
          { name: 'app-state', flush: async () => {} },
        ],
        logger,
      ),
    ).resolves.toBeUndefined()
    expect(errors).toEqual([])
  })
})

describe('UTF-8 BOM JSON reading (#13436)', () => {
  const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf])

  it('readJsonFile parses valid JSON prefixed with a UTF-8 BOM and rejects corrupt or double-BOM JSON', async () => {
    const validFile = join(dir, 'bom-valid.json')
    await writeFile(
      validFile,
      Buffer.concat([UTF8_BOM, Buffer.from('{"language":"zh-CN","count":2}\n', 'utf8')]),
    )
    expect(await readJsonFile(validFile)).toEqual({
      kind: 'ok',
      value: { language: 'zh-CN', count: 2 },
    })

    const corruptFile = join(dir, 'bom-corrupt.json')
    await writeFile(corruptFile, Buffer.concat([UTF8_BOM, Buffer.from('{bad json', 'utf8')]))
    expect((await readJsonFile(corruptFile)).kind).toBe('unreadable')

    const doubleBomFile = join(dir, 'double-bom.json')
    await writeFile(
      doubleBomFile,
      Buffer.concat([UTF8_BOM, UTF8_BOM, Buffer.from('{"ok":true}', 'utf8')]),
    )
    expect((await readJsonFile(doubleBomFile)).kind).toBe('unreadable')
  })

  it('SettingsStore.load and inspectSettingsFile preserve settings.json with UTF-8 BOM without quarantining', async () => {
    const settingsFile = join(dir, 'settings.json')
    const raw = JSON.stringify({
      version: 1,
      general: { language: 'zh-CN' },
      agentRegistrationVersion: 1,
      remoteDirectVersion: 1,
      usageLogsVersion: 1,
      closeSidePanelWithLastTabVersion: 1,
      startedSessionsLimitsVersion: 1,
      initialSetup: { done: true },
      onboarding: { done: true, step: 'welcome' },
    })
    await writeFile(settingsFile, Buffer.concat([UTF8_BOM, Buffer.from(raw, 'utf8')]))

    const inspected = await inspectSettingsFile(dir)
    expect(inspected.kind).toBe('ok')
    expect(inspected.settings.general.language).toBe('zh-CN')

    const store = await SettingsStore.load(dir)
    expect(store.get().general.language).toBe('zh-CN')
    await store.flush()

    const entries = await readdir(dir)
    expect(entries.filter((name) => name.includes('.corrupt-'))).toEqual([])

    const reloaded = await SettingsStore.load(dir)
    expect(reloaded.get().general.language).toBe('zh-CN')
  })

  it('SettingsStore.load still quarantines genuinely corrupt JSON that also has a UTF-8 BOM', async () => {
    const settingsFile = join(dir, 'settings.json')
    await writeFile(
      settingsFile,
      Buffer.concat([UTF8_BOM, Buffer.from('{"version":1,"general":', 'utf8')]),
    )

    const inspected = await inspectSettingsFile(dir)
    expect(inspected.kind).toBe('corrupt')

    const store = await SettingsStore.load(dir)
    await store.flush()

    const entries = await readdir(dir)
    expect(entries.some((name) => /^settings\.corrupt-\d+\.json$/.test(name))).toBe(true)
    expect(store.get().general.language).toBe('system')
  })
})
