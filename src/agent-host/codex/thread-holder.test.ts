// The log says who holds a Codex thread by kind only, and nothing is ever ended to find out.

import { describe, expect, it, vi } from 'vitest'
import { AgentTrees } from '../agent-trees'
import type { ProcessControl, ProcessRow } from '../process-tree'
import type { AgentProcessesFile, JsonFile } from '../storage'
import { FakeAppServer, FakeRpcError } from '../testing/fake-app-server'
import { CodexConnection } from './connection'
import { holderText, threadHolder, type HolderContext } from './thread-holder'

const THREAD = '01a2a997-e6be-7961-bfd6-924133b751fb'
const SELF = 100
const ASKER = 110
const AT = 1_000_000_000
const APP_SERVER = '/Users/someone/bin/codex app-server'
const HELPER =
  '/Applications/Kettu.app/Contents/Frameworks/Kettu Helper.app/Contents/MacOS/Kettu Helper --type=utility'

const row = (pid: number, ppid: number, command: string, startedAt = AT): ProcessRow => ({
  pid,
  ppid,
  pgid: pid,
  startedAt,
  command,
})

const BASE = [
  row(1, 0, '/sbin/launchd'),
  row(90, 1, '/Applications/Kettu.app/Contents/MacOS/Kettu'),
  row(SELF, 90, HELPER),
  row(ASKER, SELF, APP_SERVER),
]

async function setUp(rows: ProcessRow[], recorded: { pid: number; startedAt: number }[] = []) {
  const control = {
    platform: 'darwin',
    list: vi.fn(async () => rows),
    listWithCommand: vi.fn(async () => rows),
    kill: vi.fn(),
    taskkill: vi.fn(async () => {}),
    delay: async () => {},
  } satisfies ProcessControl
  const file = {
    load: async () => ({ version: 1, processes: recorded }),
    save: () => {},
    flush: async () => {},
  } as unknown as JsonFile<AgentProcessesFile>
  const trees = new AgentTrees({ file, control, graceMs: 0, log: () => {} })
  await trees.load()
  const find = (openedBy: number[], extra: Partial<HolderContext> = {}) =>
    threadHolder('/home/someone/.codex', THREAD, {
      trees,
      asker: ASKER,
      self: SELF,
      openedBy: async () => openedBy,
      ...extra,
    })
  return { trees, control, find }
}

describe('threadHolder', () => {
  it('names a process this run started, also one whose launcher is gone', async () => {
    const { trees, find } = await setUp([
      ...BASE,
      row(120, SELF, 'node /usr/local/bin/codex app-server'),
      row(121, 120, APP_SERVER),
      row(130, 1, APP_SERVER),
    ])
    expect(await find([ASKER, 121])).toBe('this-run')
    // The one refused is the only one that has it open.
    expect(await find([ASKER])).toBe('this-run')
    expect(await find([130])).toBe('unknown')
    trees.launched({ pid: 130, startedAt: AT })
    expect(await find([130])).toBe('this-run')
  })

  it('names what the last run left, by pid and start time', async () => {
    const rows = [...BASE, row(200, 1, APP_SERVER), row(201, 1, APP_SERVER, AT + 60_000)]
    const recorded = [200, 201].map((pid) => ({ pid, startedAt: AT }))
    const { trees, find } = await setUp(rows, recorded)
    expect(await find([200])).toBe('last-run')
    // A later process that took the pid.
    expect(await find([201])).toBe('unknown')
    await trees.stopLeftovers()
    expect(await find([200])).toBe('last-run')
  })

  it.each([
    HELPER.replace('/Applications/', '/Users/someone/Applications/'),
    '/x/Electron Helper --type=utility --user-data-dir=/Users/someone/Library/Kettu Dev --lang=en',
    '/home/someone/.local/share/kettu/node/bin/node /home/someone/kettu/daemon/agent-host.cjs',
  ])('names another Kettu: %s', async (host) => {
    const { find } = await setUp([...BASE, row(300, 1, host), row(301, 300, APP_SERVER)])
    expect(await find([301])).toBe('other-kettu')
  })

  it.each([
    ['the Codex app', '/Applications/Codex.app/Contents/MacOS/Codex', APP_SERVER],
    ['a terminal', '-zsh', '/opt/homebrew/bin/codex'],
    ['a folder named kettu', '/bin/zsh /work/kettu/run.sh', APP_SERVER],
  ])('names a program outside Kettu: %s', async (_name, starter, command) => {
    const { find } = await setUp([...BASE, row(400, 1, starter), row(401, 400, command)])
    expect(await find([401])).toBe('external')
  })

  it("names a terminal's Codex outside, also in this Kettu's terminal", async () => {
    const { find } = await setUp([
      ...BASE,
      row(95, 90, HELPER),
      row(96, 95, '-zsh'),
      row(97, 96, '/opt/homebrew/bin/codex'),
    ])
    expect(await find([97])).toBe('external')
  })

  it('says unknown when nothing tells, on Windows and past its time', async () => {
    const { control, find } = await setUp(BASE)
    expect(await find([])).toBe('unknown')
    expect(await find([999])).toBe('unknown')
    const fails = () => Promise.reject(new Error('no lsof'))
    expect(await find([], { openedBy: fails })).toBe('unknown')
    expect(await find([], { openedBy: () => new Promise(() => {}), waitMs: 5 })).toBe('unknown')
    const openedBy = vi.fn(async () => [ASKER])
    control.platform = 'win32' as 'darwin'
    expect(await find([], { openedBy })).toBe('unknown')
    expect(openedBy).not.toHaveBeenCalled()
  })

  it('ends no process and says no path, command or pid', async () => {
    const { control, find } = await setUp([...BASE, row(400, 1, '-zsh'), row(401, 400, APP_SERVER)])
    const text = holderText(THREAD, await find([401]))
    expect(text).toBe(`Codex thread ${THREAD} is held by a program outside Kettu (external)`)
    expect(control.kill).not.toHaveBeenCalled()
    expect(control.taskkill).not.toHaveBeenCalled()
  })
})

describe('a resume Codex refuses for another writer', () => {
  it('reports the thread once a minute and fails as before', async () => {
    const server = new FakeAppServer()
    const threadHeld = vi.fn()
    const connection = new CodexConnection(server.transport, {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      threadHeld,
    })
    server.on('initialize', () => ({ userAgent: 'Kettu/0.180.0 (test)', codexHome: '/codex' }))
    server.on('thread/resume', () => {
      throw new FakeRpcError(-32600, `thread ${THREAD} already has an active writer`)
    })
    await connection.initialize('1.0.0')
    for (let i = 0; i < 2; i++) {
      await expect(connection.resumeSession(THREAD, '/tmp/work')).rejects.toThrow(
        /open in another Codex/i,
      )
    }
    expect(threadHeld.mock.calls).toEqual([[THREAD, '/codex']])
    connection.close()
  })
})
