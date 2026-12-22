import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import type { ProgramOptions, ProgramRun } from '../adapter-install'
import { antigravityTokenFile, antigravityUsageProbeHome } from '../antigravity-token'
import { readAntigravityUsage, type AntigravityUsageDeps } from '../antigravity-usage'
import { TextRing } from '../ring'
import { tempFolder } from '../testing/temp'
import { inUsageWorker } from '../testing/usage-worker'
import type { FileCursor, LogReader, ScanContext, UsageRow } from './model'
import { UsageManager } from './manager'
import { ompReader } from './readers/omp'
import { piReader } from './readers/pi'
import { UsageStore } from './store'

const PLATFORM = process.platform as Platform

async function writeLogs(dir: string): Promise<void> {
  const log = (id: string, titled: boolean): string =>
    [
      ...(titled ? [{ type: 'title', v: 1, title: 'Task' }] : []),
      { type: 'session', version: 3, id, cwd: '/repo' },
      {
        type: 'message',
        id: `${id}-m1`,
        timestamp: '2026-12-20T10:00:05Z',
        message: { role: 'assistant', model: 'm', usage: { input: 10, output: 5 } },
      },
    ]
      .map((record) => `${JSON.stringify(record)}\n`)
      .join('')
  const project = path.join(dir, '--repo--')
  await mkdir(project, { recursive: true })
  await writeFile(path.join(project, '2026-12-20T10-00-00Z_omp-1.jsonl'), log('omp-1', true))
  await writeFile(path.join(project, '2026-12-20T10-01-00Z_pi-1.jsonl'), log('pi-1', false))
}

async function sessionsRead(
  reader: LogReader,
  options: Pick<ScanContext, 'home'> & Partial<ScanContext>,
): Promise<(string | null)[]> {
  const rows: UsageRow[] = []
  const cursors = new Map<string, FileCursor>()
  await reader.scan({
    env: {},
    platform: PLATFORM,
    signal: new AbortController().signal,
    cursor: (id) => cursors.get(id) ?? null,
    commit: (batch, cursor) => {
      rows.push(...batch)
      cursors.set(cursor.id, cursor)
    },
    plan: () => {},
    done: () => {},
    log: () => {},
    ...options,
  })
  return rows.map((row) => row.sessionId).sort()
}

describe('Pi and Oh My Pi shared log folders (#8814)', () => {
  it('splits a folder both read through extra paths', async () => {
    const home = await tempFolder('kettu-usage-shared-')
    const shared = path.join(home, 'shared')
    await writeLogs(shared)
    const context = { home, extraPaths: [shared], peerPaths: [shared] }

    expect(await sessionsRead(ompReader, context)).toEqual(['omp-1'])
    expect(await sessionsRead(piReader, context)).toEqual(['pi-1'])
  })

  it('splits files when one folder lies inside the other', async () => {
    const home = await tempFolder('kettu-usage-nested-')
    const outer = path.join(home, 'outer')
    const inner = path.join(outer, 'inner')
    await writeLogs(inner)

    expect(
      await sessionsRead(ompReader, { home, extraPaths: [inner], peerPaths: [outer] }),
    ).toEqual(['omp-1'])
    expect(await sessionsRead(piReader, { home, extraPaths: [outer], peerPaths: [inner] })).toEqual(
      ['pi-1'],
    )
  })

  it('keeps every file of a folder only one of them reads', async () => {
    const home = await tempFolder('kettu-usage-own-')
    const own = path.join(home, 'own')
    await writeLogs(own)
    const context = { home, extraPaths: [own], peerPaths: [path.join(home, 'other')] }

    expect(await sessionsRead(ompReader, context)).toEqual(['omp-1', 'pi-1'])
    expect(await sessionsRead(piReader, context)).toEqual(['omp-1', 'pi-1'])
  })

  // Windows paths need its own path rules, which this host may not have.
  it.skipIf(process.platform === 'win32')('ignores letter case on macOS', async () => {
    const home = await tempFolder('kettu-usage-case-')
    const shared = path.join(home, 'Shared')
    await writeLogs(shared)
    const context = {
      home,
      platform: 'darwin' as const,
      extraPaths: [shared],
      peerPaths: [path.join(home, 'sHARED')],
    }

    expect(await sessionsRead(ompReader, context)).toEqual(['omp-1'])
    expect(await sessionsRead(piReader, context)).toEqual(['pi-1'])
  })
})

describe('Pi and Oh My Pi logs that change owner (#9113)', () => {
  it('moves the rows and totals with the files when a shared folder changes', async () => {
    const home = await tempFolder('kettu-usage-owner-')
    const shared = path.join(home, 'shared')
    const project = path.join(shared, '--repo--')
    await writeLogs(shared)
    const message = (id: string): string =>
      `${JSON.stringify({
        type: 'message',
        id,
        timestamp: '2026-12-20T10:00:05Z',
        message: { role: 'assistant', model: 'm', usage: { input: 10, output: 5 } },
      })}\n`
    const titled = (text: string): string => `{"type":"title","title":"Task"}\n${text}`
    // A Pi log that carries a request of the Oh My Pi one, and one gone before the folder changes.
    await writeFile(path.join(project, 'copied.jsonl'), message('omp-1-m1') + message('own'))
    await writeFile(path.join(project, 'titled.jsonl'), titled(message('titled')))
    const gone = path.join(project, 'gone.jsonl')
    await writeFile(gone, titled(message('gone')))

    const readers = [piReader, ompReader]
    const store = new UsageStore({
      file: path.join(home, 'state', 'usage.db'),
      createWorker: (file) => inUsageWorker(file, readers),
      log: () => {},
      onChanged: () => {},
      onProgress: () => {},
      onStatus: () => {},
    })
    const manager = new UsageManager({
      store,
      readers,
      fromComputer: true,
      customLogPaths: { pi: [shared] },
      platform: PLATFORM,
      home,
      env: async () => ({}),
      isScratch: () => false,
      log: () => {},
      changed: () => {},
      status: () => {},
      timings: { enableWatcher: false },
    })
    const day = Date.UTC(2026, 11, 20)
    const totals = async (): Promise<Record<string, [rows: number, input: number]>> => {
      const summary = await store.summary([day, day + 86_400_000], day, day + 86_400_000, {
        pi: 'log',
        omp: 'log',
      })
      const input = new Map<string, number>()
      for (const entry of summary.days) {
        input.set(entry.agentId, (input.get(entry.agentId) ?? 0) + entry.input)
      }
      return Object.fromEntries(
        (await store.stats()).map((s) => [s.agentId, [s.rows, input.get(s.agentId) ?? 0]]),
      )
    }

    try {
      await store.ready
      await manager.sync()
      expect(await totals()).toEqual({ pi: [5, 50] })
      await rm(gone)

      await manager.setLogOptions([], { pi: [shared], omp: [shared] })
      expect(await totals()).toEqual({ pi: [4, 40], omp: [2, 20] })

      await manager.setLogOptions([], { omp: [shared] })
      expect(await totals()).toEqual({ pi: [1, 10], omp: [4, 40] })

      await manager.setLogOptions([], {})
      expect(await totals()).toEqual({ pi: [1, 10], omp: [4, 40] })
    } finally {
      await manager.close()
      await store.close()
    }
  })
})

describe('Antigravity quota read budget and token copies (#8464)', () => {
  const TOKEN = JSON.stringify({ token: { access_token: 'access', refresh_token: 'refresh' } })
  const USAGE = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-5h',
                window: '5h',
                remaining_fraction: 0.75,
                reset_time: '2099-01-01T05:00:00Z',
              },
            ],
          },
        ],
      },
    },
  })

  function programRun(text: string, run: Partial<ProgramRun> = {}): ProgramRun {
    const output = new TextRing(4096)
    output.push(text)
    return { code: 0, signal: null, timedOut: false, aborted: false, output, stdout: text, ...run }
  }
  const transient = (): ProgramRun =>
    programRun(
      'Error: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF\n',
      { code: 1, stdout: '' },
    )

  async function account(): Promise<{
    probeToken: string
    read(options: Partial<AntigravityUsageDeps>): ReturnType<typeof readAntigravityUsage>
    home: string
  }> {
    const home = await tempFolder('kettu-agy-budget-')
    const token = antigravityTokenFile(home, PLATFORM)
    await mkdir(path.dirname(token), { recursive: true })
    await writeFile(token, TOKEN)
    return {
      home,
      probeToken: antigravityTokenFile(antigravityUsageProbeHome(home, PLATFORM), PLATFORM),
      read: (options) =>
        readAntigravityUsage(
          {
            name: 'agy',
            program: path.join(home, 'agy.exe'),
            args: [],
            env: { HOME: home, USERPROFILE: home },
            cwd: home,
            platform: PLATFORM,
            timeoutMs: 30_000,
            version: '1.6.1',
            isolatedTokenHome: home,
            random: () => 0.5,
            ...options,
          },
          Date.now(),
        ),
    }
  }

  const gone = (file: string): Promise<void> =>
    expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })

  it('removes the token copy after a read that succeeds', async () => {
    const { read, probeToken } = await account()
    const usage = await read({
      run: async () => {
        expect(await readFile(probeToken, 'utf8')).toBe(TOKEN)
        return programRun(USAGE)
      },
    })
    expect(usage.limits).toHaveLength(1)
    await gone(probeToken)
  })

  it('stops retrying at the total budget and removes the token copy', async () => {
    const { read, probeToken } = await account()
    const timeouts: number[] = []
    await expect(
      read({
        totalTimeoutMs: 5_000,
        retryDelaysMs: [0, 60_000],
        run: async (options: ProgramOptions) => {
          timeouts.push(options.timeoutMs)
          return transient()
        },
      }),
    ).rejects.toThrow('EOF')
    expect(timeouts).toHaveLength(2)
    expect(Math.max(...timeouts)).toBeLessThanOrEqual(5_000)
    await gone(probeToken)
  })

  it('removes the token copy when preparing the probe home fails halfway', async () => {
    const { read, probeToken, home } = await account()
    const settings = path.join('.gemini', 'antigravity-cli', 'settings.json')
    await writeFile(path.join(home, settings), '{}')
    // A folder where the copied settings go makes that write fail after the token is copied.
    await mkdir(path.join(antigravityUsageProbeHome(home, PLATFORM), settings), { recursive: true })
    let runs = 0
    await expect(
      read({
        run: async () => {
          runs++
          return programRun(USAGE)
        },
      }),
    ).rejects.toThrow()
    expect(runs).toBe(0)
    await gone(probeToken)
  })

  it('ends an attempt and a retry wait on abort and removes the token copy', async () => {
    const running = await account()
    const whileRunning = new AbortController()
    await expect(
      running.read({
        signal: whileRunning.signal,
        run: (options: ProgramOptions) =>
          new Promise((resolve) => {
            options.signal?.addEventListener('abort', () =>
              resolve(programRun('', { code: null, aborted: true })),
            )
            whileRunning.abort()
          }),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    await gone(running.probeToken)

    const waiting = await account()
    const whileWaiting = new AbortController()
    let runs = 0
    await expect(
      waiting.read({
        signal: whileWaiting.signal,
        retryDelaysMs: [20_000],
        run: async () => {
          runs++
          setTimeout(() => whileWaiting.abort(), 10)
          return transient()
        },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(runs).toBe(1)
    await gone(waiting.probeToken)
  })
})
