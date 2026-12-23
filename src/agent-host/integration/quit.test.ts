// Quitting the agent host: what is stored is saved before anything is stopped, and the whole quit
// stays inside the time main and the daemon give it, whatever does not answer.

import { statSync } from 'node:fs'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { STOP_TIMEOUT_MS } from '@shared/host-stop'
import type { AgentLauncher } from '../agent-manager/deps'
import { QUIT_AGENT_STOP_MS, QUIT_KILL_WAIT_MS, QUIT_LIMITS, QUIT_TREES_WAIT_MS } from '../quit'
import { EMPTY_SESSION } from '../threads/model'
import { ThreadDb } from '../threads/db'
import { inThreadWorker } from '../testing/thread-worker'
import { inProcessLauncher, loadFakeAgent, startTestHost, type TestHost } from '../testing/harness'
import { tempFolder } from '../testing/temp'
import { UsageDb } from '../usage/db'
import type { UsageRow } from '../usage/model'

vi.setConfig({ testTimeout: 60_000 })

const HISTORY_SESSIONS = 40
const HISTORY_ENTRIES = 20
const HISTORY_ROWS = 5_000
const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

const noLog = (): void => {}
const threadsFile = (dir: string): string => path.join(dir, 'state', 'threads.db')
const usageFile = (dir: string): string => path.join(dir, 'state', 'usage.db')

const usageRow = (index: number): UsageRow => ({
  key: `history-${index}`,
  source: 'kettu',
  agentId: 'fake-agent',
  sessionId: `history-${index % HISTORY_SESSIONS}`,
  project: '/repo/history',
  model: 'model',
  at: 1_700_000_000_000 + index * 60_000,
  input: 10,
  output: 5,
  reasoning: null,
  cacheRead: 0,
  cacheWrite: 0,
  cacheWrite1h: 0,
  turn: 1,
})

/** Several megabytes of threads and usage from earlier runs, more than SQLite folds at once. */
function writeHistory(dir: string): void {
  const threads = ThreadDb.open(threadsFile(dir), noLog)
  for (let session = 0; session < HISTORY_SESSIONS; session++) {
    threads.write(`history-${session}`, {
      head: { agentId: 'fake-agent', acpSessionId: `acp-history-${session}` },
      session: EMPTY_SESSION,
      entries: Array.from({ length: HISTORY_ENTRIES }, (_, pos) => ({
        pos,
        entry: {
          kind: 'agent' as const,
          id: `entry-${pos}`,
          // Text that does not compress to nothing.
          markdown: Array.from({ length: 700 }, (__, i) => (session * pos * i).toString(36)).join(
            ' ',
          ),
          attachments: [],
          streaming: false,
        },
      })),
    })
  }
  threads.close()
  const usage = UsageDb.open(usageFile(dir), noLog)
  usage.write(Array.from({ length: HISTORY_ROWS }, (_, index) => usageRow(index)))
  usage.close()
}

/** An agent that neither stops when asked nor dies when killed; `asked` hears of the first stop. */
async function stubbornLauncher(asked: () => void): Promise<AgentLauncher> {
  const base = inProcessLauncher(await loadFakeAgent())
  const never = new Promise<never>(() => {})
  return {
    launch: (def, spec, env, output) => {
      const launched = base.launch(def, spec, env, output)
      return {
        ...launched,
        get hasExited() {
          return launched.hasExited
        },
        stop: () => {
          asked()
          return never
        },
        kill: () => never,
      }
    },
  }
}

/** Starts a session and leaves its turn running, waiting for an answer. */
async function runTurn(host: TestHost): Promise<string> {
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/permission' }],
  })
  await window.until(() => window.summary(id)?.permissionCount === 1)
  return id
}

async function timedShutdown(host: TestHost): Promise<number> {
  const started = performance.now()
  await host.host.shutdown()
  return performance.now() - started
}

const quitLogs = async (host: TestHost): Promise<string[]> =>
  (await host.host.collectDiagnostics()).log.map((entry) => entry.message)

const walSize = (file: string): number =>
  statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0

function expectHistory(dir: string, sessionId: string): void {
  const threads = ThreadDb.open(threadsFile(dir), noLog)
  try {
    expect(threads.status).toBe('ok')
    for (let session = 0; session < HISTORY_SESSIONS; session++) {
      expect(threads.load(`history-${session}`)?.entries).toHaveLength(HISTORY_ENTRIES)
    }
    const kinds = threads.load(sessionId)?.entries.map(({ entry }) => entry.kind)
    expect(kinds).toContain('user')
    expect(kinds).toContain('tool')
  } finally {
    threads.close()
  }
  const usage = UsageDb.open(usageFile(dir), noLog)
  try {
    expect(usage.status).toBe('ok')
    // Written again, a row that is there changes nothing.
    expect(usage.write(Array.from({ length: HISTORY_ROWS }, (_, i) => usageRow(i)))).toBe(0)
  } finally {
    usage.close()
  }
}

it.each(['quit', 'update restart'] as const)(
  'saves everything and ends in time on a %s while an agent does not stop',
  async (reason) => {
    const dir = await tempFolder('kettu-quit-')
    writeHistory(dir)
    let walsWhenStopping: number[] | null = null
    let databasesClosed = false
    let stoppedAfterClose: boolean | null = null
    const host = await startTestHost({
      userDataPath: dir,
      launcher: await stubbornLauncher(() => {
        walsWhenStopping ??= [walSize(threadsFile(dir)), walSize(usageFile(dir))]
        stoppedAfterClose ??= databasesClosed
      }),
      threadWorker: (data) => {
        const worker = inThreadWorker(data)
        return {
          ...worker,
          terminate: async () => {
            await worker.terminate()
            if (!data.reader) databasesClosed = true
          },
        }
      },
    })
    hosts.push(host)
    const id = await runTurn(host)
    // What main asks for ahead of a restart to update.
    if (reason === 'update restart') host.host.updateResumeSnapshot(1)

    expect(await timedShutdown(host)).toBeLessThan(STOP_TIMEOUT_MS)
    expect(host.sent.at(-1)).toEqual({ type: 'host:stopped' })
    expect(stoppedAfterClose).toBe(true)
    expect(walsWhenStopping).toEqual([0, 0])
    const late = (await quitLogs(host)).filter((line) => line.startsWith('Quit: '))
    expect(late).toEqual([
      expect.stringMatching(/^Quit: stopping agents took over \d+ ms; going on/),
    ])
    expectHistory(dir, id)

    // The turn that was cut short is told the same way on the next start.
    const next = await startTestHost({ userDataPath: dir })
    hosts.push(next)
    const window = next.connect()
    await window.request('sessions.open', { sessionId: id })
    const sessions = await window.request('sessions.list', {})
    expect(sessions.find((session) => session.id === id)?.interrupted).toBeTruthy()
  },
)

it('has limits that add up to less than the host is given', () => {
  const longest = Object.values(QUIT_LIMITS).reduce((sum, ms) => sum + ms, 0)
  expect(longest).toBeLessThanOrEqual(STOP_TIMEOUT_MS - 500)
  expect(QUIT_AGENT_STOP_MS + QUIT_KILL_WAIT_MS).toBeLessThan(QUIT_LIMITS.stopMs)
  expect(QUIT_TREES_WAIT_MS).toBeLessThan(QUIT_LIMITS.finishMs)
})

it('goes on past a step that hangs, and says which one it was', async () => {
  const dir = await tempFolder('kettu-quit-')
  writeHistory(dir)
  let agentsStopped = 0
  const base = inProcessLauncher(await loadFakeAgent())
  const host = await startTestHost({
    userDataPath: dir,
    launcher: {
      launch: (def, spec, env, output) => {
        const launched = base.launch(def, spec, env, output)
        void launched.exited.then(() => agentsStopped++)
        return launched
      },
    },
    threadWorker: (data) => {
      const worker = inThreadWorker(data)
      return {
        ...worker,
        // It commits what it is given, then hangs in the close.
        postMessage: (request) => {
          if (request.op !== 'close' || data.reader) worker.postMessage(request)
        },
      }
    },
  })
  hosts.push(host)
  const id = await runTurn(host)

  expect(await timedShutdown(host)).toBeLessThan(STOP_TIMEOUT_MS)
  expect(host.sent.at(-1)).toEqual({ type: 'host:stopped' })
  expect(agentsStopped).toBe(1)
  expect(walSize(usageFile(dir))).toBe(0)
  const late = (await quitLogs(host)).filter((line) => line.startsWith('Quit: '))
  expect(late[0]).toMatch(/^Quit: closing the thread database took over \d+ ms; going on/)
  expect(late.every((line) => line.includes('the thread database'))).toBe(true)
  // The store stops the worker that hung, which leaves the file free.
  await vi.waitFor(() => expect(walSize(threadsFile(dir))).toBe(0), 10_000)
  expectHistory(dir, id)
})
