import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentId } from '@shared/thread'
import { inUsageWorker } from '../testing/usage-worker'
import { canonicalLocationKey, deduplicateReaderLocations } from './locations'
import { UsageManager } from './manager'
import { claudeReader, projectsFolder } from './readers/claude'
import { codexHome, codexReader } from './readers/codex'
import { UsageStore } from './store'

const dirs: string[] = []

function tempDir(prefix = 'kettu-usage-multi-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function writeClaudeLog(
  configDir: string,
  sessionId: string,
  messages: {
    id: string
    timestamp: string
    model: string
    input: number
    output: number
    cacheRead?: number
    cwd?: string
  }[],
): string {
  const dir = path.join(configDir, 'projects', 'demo-project')
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${sessionId}.jsonl`)
  const lines = messages.map((msg) =>
    JSON.stringify({
      type: 'assistant',
      timestamp: msg.timestamp,
      sessionId,
      cwd: msg.cwd ?? '/repo/demo',
      message: {
        id: msg.id,
        model: msg.model,
        stop_reason: 'end_turn',
        usage: {
          input_tokens: msg.input,
          output_tokens: msg.output,
          cache_read_input_tokens: msg.cacheRead ?? 0,
          cache_creation_input_tokens: 0,
        },
      },
    }),
  )
  writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')
  return file
}

function writeCodexRollout(
  codexHomeDir: string,
  uuid: string,
  options: {
    timestamp: string
    model: string
    input: number
    cached?: number
    output: number
    cwd?: string
  },
): string {
  const dir = path.join(codexHomeDir, 'sessions', '2026', '12', '10')
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `rollout-2026-12-10T10-00-00-${uuid}.jsonl`)
  const cached = options.cached ?? 0
  const lines = [
    JSON.stringify({
      type: 'session_meta',
      timestamp: options.timestamp,
      payload: {
        id: uuid,
        cwd: options.cwd ?? '/repo/demo',
      },
    }),
    JSON.stringify({
      type: 'turn_context',
      timestamp: options.timestamp,
      payload: {
        model: options.model,
      },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: options.timestamp,
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: options.input + cached,
            cached_input_tokens: cached,
            output_tokens: options.output,
          },
          last_token_usage: {
            input_tokens: options.input + cached,
            cached_input_tokens: cached,
            output_tokens: options.output,
          },
        },
      },
    }),
  ]
  writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')
  return file
}

function createHarness(options: {
  root: string
  home: string
  addedAgents?: readonly AgentId[]
  disabledLogAgents?: readonly AgentId[]
  envMap: () => Partial<Record<AgentId, Record<string, string | undefined>>>
}) {
  const readers = [claudeReader, codexReader]
  const dbFile = path.join(options.root, 'state', 'usage.db')
  const store = new UsageStore({
    file: dbFile,
    createWorker: (file) => inUsageWorker(file, readers),
    log: () => {},
    onChanged: () => {},
    onProgress: () => {},
    onStatus: () => {},
  })
  const manager = new UsageManager({
    store,
    readers,
    ...(options.addedAgents ? { addedAgents: options.addedAgents } : {}),
    ...(options.disabledLogAgents ? { disabledLogAgents: options.disabledLogAgents } : {}),
    fromComputer: true,
    platform: process.platform,
    home: options.home,
    env: async (agentId) => options.envMap()[agentId] ?? {},
    isScratch: () => false,
    log: () => {},
    changed: () => {},
    status: () => {},
  })
  return { store, manager }
}

describe('multi-instance local log attribution and isolation (#4113)', () => {
  it('attributes independent Claude Code and Codex added-instance logs separately without double counting Kettu turns', async () => {
    const root = tempDir()
    const home = path.join(root, 'home')
    const defaultClaude = path.join(home, '.claude')
    const sandboxClaude = path.join(root, 'sandbox-claude')
    const defaultCodex = path.join(home, '.codex')
    const workCodex = path.join(root, 'work-codex')

    const ts = '2026-12-10T10:15:00.000Z'
    const at = Date.parse(ts)
    const dayStart = Date.UTC(2026, 11, 10, 0, 0, 0)
    const dayEnd = Date.UTC(2026, 11, 11, 0, 0, 0)

    writeClaudeLog(defaultClaude, 'sess-default', [
      { id: 'msg_default_1', timestamp: ts, model: 'claude-sonnet-4-6', input: 1000, output: 200 },
    ])
    writeClaudeLog(sandboxClaude, 'sess-sandbox', [
      {
        id: 'msg_sandbox_tui',
        timestamp: ts,
        model: 'claude-sonnet-4-6',
        input: 3000,
        output: 400,
      },
      {
        id: 'msg_sandbox_kettu',
        timestamp: ts,
        model: 'claude-sonnet-4-6',
        input: 500,
        output: 100,
      },
    ])
    writeCodexRollout(defaultCodex, '11111111-1111-1111-1111-111111111111', {
      timestamp: ts,
      model: 'gpt-5.4',
      input: 2000,
      cached: 500,
      output: 300,
    })
    writeCodexRollout(workCodex, '22222222-2222-2222-2222-222222222222', {
      timestamp: ts,
      model: 'gpt-5.4',
      input: 4000,
      cached: 1000,
      output: 600,
    })

    const { store, manager } = createHarness({
      root,
      home,
      addedAgents: ['claude-code~sandbox', 'codex~work'],
      envMap: () => ({
        'claude-code': {},
        'claude-code~sandbox': { CLAUDE_CONFIG_DIR: sandboxClaude },
        codex: {},
        'codex~work': { CODEX_HOME: workCodex },
      }),
    })

    try {
      await store.ready
      // Simulate a Kettu turn recorded for the added Claude instance (same turn is also in its JSONL).
      await store.write([
        {
          key: 'ob:sess-sandbox:turn-1:claude-sonnet-4-6',
          source: 'kettu',
          agentId: 'claude-code~sandbox',
          sessionId: 'sess-sandbox',
          project: '/repo/demo',
          model: 'claude-sonnet-4-6',
          at,
          input: 500,
          output: 100,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 1,
        },
      ])

      await manager.sync()

      expect(manager.sources('computer')).toMatchObject({
        'claude-code': 'log',
        'claude-code~sandbox': 'log',
        codex: 'log',
        'codex~work': 'log',
      })

      const status = manager.status()
      expect(status.logs.map((item) => item.agentId)).toEqual([
        'claude-code',
        'claude-code~sandbox',
        'codex',
        'codex~work',
      ])
      const sandboxLog = status.logs.find((item) => item.agentId === 'claude-code~sandbox')
      expect(sandboxLog).toMatchObject({
        locations: [path.join(sandboxClaude, 'projects')],
        found: true,
        rows: 2,
      })
      expect(sandboxLog?.sharedWith).toBeUndefined()

      const workCodexLog = status.logs.find((item) => item.agentId === 'codex~work')
      expect(workCodexLog).toMatchObject({
        locations: [path.join(workCodex, 'sessions'), path.join(workCodex, 'archived_sessions')],
        found: true,
        rows: 1,
      })

      const computerSummary = await manager.summary(
        [dayStart, dayEnd],
        dayStart,
        dayEnd,
        'computer',
      )
      const byAgent = Object.fromEntries(computerSummary.days.map((d) => [d.agentId, d]))
      expect(byAgent['claude-code']).toMatchObject({ input: 1000, output: 200 })
      // Both external TUI (3000) and Kettu turn (500) come from logs once, never double-counted with kettu source.
      expect(byAgent['claude-code~sandbox']).toMatchObject({ input: 3500, output: 500 })
      expect(byAgent.codex).toMatchObject({ input: 2000, cacheRead: 500, output: 300 })
      expect(byAgent['codex~work']).toMatchObject({ input: 4000, cacheRead: 1000, output: 600 })

      const kettuSummary = await manager.summary([dayStart, dayEnd], dayStart, dayEnd, 'kettu')
      expect(kettuSummary.days).toHaveLength(1)
      expect(kettuSummary.days[0]).toMatchObject({
        agentId: 'claude-code~sandbox',
        input: 500,
        output: 100,
      })

      // Re-importing default claude-code keeps claude-code~sandbox logs intact, and vice versa.
      await manager.reimport('claude-code')
      const afterDefaultReimport = await manager.summary(
        [dayStart, dayEnd],
        dayStart,
        dayEnd,
        'computer',
      )
      const afterDefaultByAgent = Object.fromEntries(
        afterDefaultReimport.days.map((d) => [d.agentId, d]),
      )
      expect(afterDefaultByAgent['claude-code']?.input).toBe(1000)
      expect(afterDefaultByAgent['claude-code~sandbox']?.input).toBe(3500)

      await manager.reimport('claude-code~sandbox')
      const afterSandboxReimport = await manager.summary(
        [dayStart, dayEnd],
        dayStart,
        dayEnd,
        'computer',
      )
      const afterSandboxByAgent = Object.fromEntries(
        afterSandboxReimport.days.map((d) => [d.agentId, d]),
      )
      expect(afterSandboxByAgent['claude-code']?.input).toBe(1000)
      expect(afterSandboxByAgent['claude-code~sandbox']?.input).toBe(3500)

      // Re-importing default codex keeps codex~work logs intact, and vice versa.
      await manager.reimport('codex')
      const afterCodexReimport = await manager.summary(
        [dayStart, dayEnd],
        dayStart,
        dayEnd,
        'computer',
      )
      const afterCodexByAgent = Object.fromEntries(
        afterCodexReimport.days.map((d) => [d.agentId, d]),
      )
      expect(afterCodexByAgent.codex?.input).toBe(2000)
      expect(afterCodexByAgent['codex~work']?.input).toBe(4000)

      await manager.reimport('codex~work')
      const afterWorkCodexReimport = await manager.summary(
        [dayStart, dayEnd],
        dayStart,
        dayEnd,
        'computer',
      )
      const afterWorkCodexByAgent = Object.fromEntries(
        afterWorkCodexReimport.days.map((d) => [d.agentId, d]),
      )
      expect(afterWorkCodexByAgent.codex?.input).toBe(2000)
      expect(afterWorkCodexByAgent['codex~work']?.input).toBe(4000)
    } finally {
      await manager.close()
    }
  })
})

describe('canonical path normalization and cross-instance deduplication', () => {
  it('deduplicates added instances pointing to default directories via symlinks and prevents double counting', async () => {
    const root = tempDir()
    const home = path.join(root, 'home')
    const defaultClaude = path.join(home, '.claude')
    const defaultCodex = path.join(home, '.codex')
    const claudeLink = path.join(root, 'claude-symlink')
    const codexLink = path.join(root, 'codex-symlink')

    const ts = '2026-12-10T11:00:00.000Z'
    const at = Date.parse(ts)
    const dayStart = Date.UTC(2026, 11, 10, 0, 0, 0)
    const dayEnd = Date.UTC(2026, 11, 11, 0, 0, 0)

    writeClaudeLog(defaultClaude, 'sess-shared', [
      { id: 'msg_shared_1', timestamp: ts, model: 'claude-sonnet-4-6', input: 1200, output: 300 },
    ])
    writeCodexRollout(defaultCodex, '33333333-3333-3333-3333-333333333333', {
      timestamp: ts,
      model: 'gpt-5.4',
      input: 1500,
      output: 250,
    })
    symlinkSync(defaultClaude, claudeLink, 'dir')
    symlinkSync(defaultCodex, codexLink, 'dir')

    const { store, manager } = createHarness({
      root,
      home,
      addedAgents: ['claude-code~dup', 'codex~dup'],
      envMap: () => ({
        'claude-code': {},
        'claude-code~dup': { CLAUDE_CONFIG_DIR: claudeLink },
        codex: {},
        'codex~dup': { CODEX_HOME: codexLink },
      }),
    })

    try {
      await store.ready
      // Even if Kettu ran a turn using claude-code~dup (whose JSONL also landed in ~/.claude),
      // scope='computer' must not count both default log and claude-code~dup kettu.
      await store.write([
        {
          key: 'ob:sess-shared:turn-1:claude-sonnet-4-6',
          source: 'kettu',
          agentId: 'claude-code~dup',
          sessionId: 'sess-shared',
          project: '/repo/demo',
          model: 'claude-sonnet-4-6',
          at,
          input: 1200,
          output: 300,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 1,
        },
      ])

      await manager.sync()

      const status = manager.status()
      const claudeDup = status.logs.find((item) => item.agentId === 'claude-code~dup')
      const codexDup = status.logs.find((item) => item.agentId === 'codex~dup')
      expect(claudeDup?.sharedWith).toBe('claude-code')
      expect(claudeDup?.rows).toBe(0)
      expect(codexDup?.sharedWith).toBe('codex')
      expect(codexDup?.rows).toBe(0)

      const summary = await manager.summary([dayStart, dayEnd], dayStart, dayEnd, 'computer')
      const byAgent = Object.fromEntries(summary.days.map((d) => [d.agentId, d]))
      expect(Object.keys(byAgent).sort()).toEqual(['claude-code', 'codex'])
      expect(byAgent['claude-code']).toMatchObject({ input: 1200, output: 300 })
      expect(byAgent.codex).toMatchObject({ input: 1500, output: 250 })

      // Re-importing a deduplicated instance is a no-op and does not erase its owner's logs.
      await manager.reimport('claude-code~dup')
      const afterReimport = await manager.summary([dayStart, dayEnd], dayStart, dayEnd, 'computer')
      expect(afterReimport.days.find((d) => d.agentId === 'claude-code')?.input).toBe(1200)

      // syncAgents on the deduplicated instance routes to its owner so new logs are picked up.
      writeClaudeLog(defaultClaude, 'sess-shared-2', [
        { id: 'msg_shared_2', timestamp: ts, model: 'claude-sonnet-4-6', input: 800, output: 100 },
      ])
      await manager.syncAgents(['claude-code~dup'])
      const afterSyncAgents = await manager.summary(
        [dayStart, dayEnd],
        dayStart,
        dayEnd,
        'computer',
      )
      expect(afterSyncAgents.days.find((d) => d.agentId === 'claude-code')?.input).toBe(2000)
    } finally {
      await manager.close()
    }
  })

  it('normalizes Windows paths case-insensitively and resolves symlinks on missing log subfolders', async () => {
    const winA = await canonicalLocationKey(
      'C:\\Users\\Alice\\.claude\\projects',
      'C:\\Users\\Alice',
      'win32',
    )
    const winB = await canonicalLocationKey(
      'c:/users/alice/.CLAUDE/projects/',
      'C:\\Users\\Alice',
      'win32',
    )
    const winExtended = await canonicalLocationKey(
      '\\\\?\\C:\\Users\\Alice\\.claude\\projects',
      'C:\\Users\\Alice',
      'win32',
    )
    expect(winA).toBe(winB)
    expect(winA).toBe(winExtended)

    const winDedupe = await deduplicateReaderLocations(
      [
        {
          agentId: 'codex',
          locations: [
            'C:\\Users\\Alice\\.codex\\sessions',
            'C:\\Users\\Alice\\.codex\\archived_sessions',
          ],
        },
        {
          agentId: 'codex~dup',
          locations: [
            'c:/users/alice/.CODEX/sessions/',
            'c:/users/alice/.CODEX/archived_sessions/',
          ],
        },
      ],
      'C:\\Users\\Alice',
      'win32',
    )
    expect(winDedupe.sharedWith.get('codex~dup')).toBe('codex')

    // Case-insensitive env variable resolution and relative paths on Windows.
    expect(
      projectsFolder({ claude_config_dir: 'custom-claude' }, 'C:\\Users\\Alice', 'win32'),
    ).toBe('C:\\Users\\Alice\\custom-claude\\projects')
    expect(codexHome({ codex_home: 'custom-codex' }, 'C:\\Users\\Alice', 'win32')).toBe(
      'C:\\Users\\Alice\\custom-codex',
    )

    // Even when `projects/` has not been created yet, symlinks on parent configDir still deduplicate.
    const root = tempDir()
    const targetDir = path.join(root, 'target-config')
    const linkDir = path.join(root, 'link-config')
    mkdirSync(targetDir, { recursive: true })
    symlinkSync(targetDir, linkDir, 'dir')

    const ancestorDedupe = await deduplicateReaderLocations(
      [
        { agentId: 'claude-code~a', locations: [path.join(targetDir, 'projects')] },
        { agentId: 'claude-code~b', locations: [path.join(linkDir, 'projects')] },
      ],
      root,
      process.platform,
    )
    expect(ancestorDedupe.sharedWith.get('claude-code~b')).toBe('claude-code~a')
  })
})

describe('dynamic add, edit, promotion, and removal of custom instances', () => {
  it('reacts to adding, moving configDir, promoting a duplicate sibling, and removing instances', async () => {
    const root = tempDir()
    const home = path.join(root, 'home')
    mkdirSync(home, { recursive: true })
    const dirA = path.join(root, 'claude-a')
    const dirB = path.join(root, 'claude-b')
    const codexDir = path.join(root, 'codex-custom')

    const ts = '2026-12-10T12:00:00.000Z'
    const dayStart = Date.UTC(2026, 11, 10, 0, 0, 0)
    const dayEnd = Date.UTC(2026, 11, 11, 0, 0, 0)

    writeClaudeLog(dirA, 'sess-a', [
      { id: 'msg_a_1', timestamp: ts, model: 'claude-sonnet-4-6', input: 1100, output: 150 },
    ])
    writeClaudeLog(dirB, 'sess-b', [
      { id: 'msg_b_1', timestamp: ts, model: 'claude-sonnet-4-6', input: 2200, output: 250 },
    ])
    writeCodexRollout(codexDir, '44444444-4444-4444-4444-444444444444', {
      timestamp: ts,
      model: 'gpt-5.4',
      input: 3300,
      output: 350,
    })

    let envState: Partial<Record<AgentId, Record<string, string | undefined>>> = {
      'claude-code': {},
      codex: {},
    }
    const { store, manager } = createHarness({
      root,
      home,
      addedAgents: [],
      envMap: () => envState,
    })

    try {
      await store.ready
      await manager.sync()
      expect(manager.status().logs.map((l) => l.agentId)).toEqual(['claude-code', 'codex'])
      // Default dirs do not exist yet, so both are found: false.
      expect(manager.status().logs.every((l) => l.found === false)).toBe(true)

      // 1. Dynamically add claude-code~a (dirA), claude-code~b (duplicate of dirA), and codex~custom.
      envState = {
        ...envState,
        'claude-code~a': { CLAUDE_CONFIG_DIR: dirA },
        'claude-code~b': { CLAUDE_CONFIG_DIR: dirA },
        'codex~custom': { CODEX_HOME: codexDir },
      }
      await manager.syncAddedAgents(
        ['claude-code~a', 'claude-code~b', 'codex~custom'],
        ['claude-code~a', 'claude-code~b', 'codex~custom'],
      )

      const afterAddStatus = manager.status()
      expect(afterAddStatus.logs.map((l) => l.agentId)).toEqual([
        'claude-code',
        'claude-code~a',
        'claude-code~b',
        'codex',
        'codex~custom',
      ])
      expect(afterAddStatus.logs.find((l) => l.agentId === 'claude-code~b')?.sharedWith).toBe(
        'claude-code~a',
      )

      const afterAddSummary = await manager.summary(
        [dayStart, dayEnd],
        dayStart,
        dayEnd,
        'computer',
      )
      const afterAddByAgent = Object.fromEntries(afterAddSummary.days.map((d) => [d.agentId, d]))
      expect(afterAddByAgent['claude-code~a']).toMatchObject({ input: 1100, output: 150 })
      expect(afterAddByAgent['claude-code~b']).toBeUndefined()
      expect(afterAddByAgent['codex~custom']).toMatchObject({ input: 3300, output: 350 })

      // 2. Remove claude-code~a -> claude-code~b is promoted to owner of dirA and migrates rows without doubling.
      envState = {
        'claude-code': {},
        'claude-code~b': { CLAUDE_CONFIG_DIR: dirA },
        codex: {},
        'codex~custom': { CODEX_HOME: codexDir },
      }
      await manager.syncAddedAgents(['claude-code~b', 'codex~custom'])

      const afterPromoteStatus = manager.status()
      expect(afterPromoteStatus.logs.map((l) => l.agentId)).toEqual([
        'claude-code',
        'claude-code~b',
        'codex',
        'codex~custom',
      ])
      const promotedB = afterPromoteStatus.logs.find((l) => l.agentId === 'claude-code~b')
      expect(promotedB?.sharedWith).toBeUndefined()
      expect(promotedB?.found).toBe(true)

      const afterPromoteSummary = await manager.summary(
        [dayStart, dayEnd],
        dayStart,
        dayEnd,
        'computer',
      )
      const afterPromoteByAgent = Object.fromEntries(
        afterPromoteSummary.days.map((d) => [d.agentId, d]),
      )
      expect(afterPromoteByAgent['claude-code~a']).toBeUndefined()
      expect(afterPromoteByAgent['claude-code~b']).toMatchObject({ input: 1100, output: 150 })

      // 3. Edit claude-code~b configDir from dirA to dirB -> scans dirB and updates location.
      envState = {
        ...envState,
        'claude-code~b': { CLAUDE_CONFIG_DIR: dirB },
      }
      await manager.syncAddedAgents(['claude-code~b', 'codex~custom'], ['claude-code~b'])
      const movedB = manager.status().logs.find((l) => l.agentId === 'claude-code~b')
      expect(movedB?.locations).toEqual([path.join(dirB, 'projects')])
      expect(movedB?.found).toBe(true)

      const afterMoveSummary = await manager.summary(
        [dayStart, dayEnd],
        dayStart,
        dayEnd,
        'computer',
      )
      expect(afterMoveSummary.days.find((d) => d.agentId === 'claude-code~b')).toMatchObject({
        input: 3300,
        output: 400,
      })

      // 4. Remove claude-code~b completely -> disappears from status().logs, but historical log usage stays counted
      // even though default claude-code has found === false.
      envState = {
        'claude-code': {},
        codex: {},
        'codex~custom': { CODEX_HOME: codexDir },
      }
      await manager.syncAddedAgents(['codex~custom'])
      expect(manager.status().logs.map((l) => l.agentId)).toEqual([
        'claude-code',
        'codex',
        'codex~custom',
      ])
      expect(manager.sources('computer')['claude-code~b']).toBe('log')
      const afterRemoveSummary = await manager.summary(
        [dayStart, dayEnd],
        dayStart,
        dayEnd,
        'computer',
      )
      expect(afterRemoveSummary.days.find((d) => d.agentId === 'claude-code~b')).toMatchObject({
        input: 3300,
        output: 400,
      })
    } finally {
      await manager.close()
    }
  })
})

describe('disabled instances excluded from directory deduplication (#7753)', () => {
  it('lets the first enabled sibling own a shared directory when the default instance starts disabled', async () => {
    const root = tempDir()
    const home = path.join(root, 'home')
    const defaultClaude = path.join(home, '.claude')

    const ts = '2026-12-10T13:00:00.000Z'
    const at = Date.parse(ts)
    const dayStart = Date.UTC(2026, 11, 10, 0, 0, 0)
    const dayEnd = Date.UTC(2026, 11, 11, 0, 0, 0)

    writeClaudeLog(defaultClaude, 'sess-disabled-default', [
      { id: 'msg_1', timestamp: ts, model: 'claude-sonnet-4-6', input: 1400, output: 250 },
    ])

    const { store, manager } = createHarness({
      root,
      home,
      addedAgents: ['claude-code~work', 'claude-code~extra'],
      disabledLogAgents: ['claude-code'],
      envMap: () => ({
        'claude-code': {},
        'claude-code~work': {},
        'claude-code~extra': {},
      }),
    })

    try {
      await store.ready
      // A Kettu turn on the second enabled sibling must still follow the promoted owner
      // (`claude-code~work`) instead of double-counting in computer scope.
      await store.write([
        {
          key: 'ob:sess-disabled-default:turn-1:claude-sonnet-4-6',
          source: 'kettu',
          agentId: 'claude-code~extra',
          sessionId: 'sess-disabled-default',
          project: '/repo/demo',
          model: 'claude-sonnet-4-6',
          at,
          input: 1400,
          output: 250,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 1,
        },
      ])

      await manager.sync()

      const status = manager.status()
      const defaultLog = status.logs.find((item) => item.agentId === 'claude-code')
      const workLog = status.logs.find((item) => item.agentId === 'claude-code~work')
      const extraLog = status.logs.find((item) => item.agentId === 'claude-code~extra')

      expect(defaultLog?.disabled).toBe(true)
      expect(defaultLog?.sharedWith).toBeUndefined()
      expect(workLog?.disabled).toBeUndefined()
      expect(workLog?.sharedWith).toBeUndefined()
      expect(workLog?.found).toBe(true)
      expect(workLog?.rows).toBe(1)
      expect(extraLog?.sharedWith).toBe('claude-code~work')
      expect(extraLog?.rows).toBe(0)

      expect(manager.sources('computer')).toMatchObject({
        'claude-code': 'kettu',
        'claude-code~work': 'log',
        'claude-code~extra': 'log',
      })

      const summary = await manager.summary([dayStart, dayEnd], dayStart, dayEnd, 'computer')
      const byAgent = Object.fromEntries(summary.days.map((d) => [d.agentId, d]))
      expect(Object.keys(byAgent)).toEqual(['claude-code~work'])
      expect(byAgent['claude-code~work']).toMatchObject({ input: 1400, output: 250 })

      // syncAgents on the secondary sibling routes to the enabled owner (`claude-code~work`).
      writeClaudeLog(defaultClaude, 'sess-disabled-default-2', [
        { id: 'msg_2', timestamp: ts, model: 'claude-sonnet-4-6', input: 600, output: 100 },
      ])
      await manager.syncAgents(['claude-code~extra'])
      const afterSyncAgents = await manager.summary(
        [dayStart, dayEnd],
        dayStart,
        dayEnd,
        'computer',
      )
      expect(afterSyncAgents.days.find((d) => d.agentId === 'claude-code~work')).toMatchObject({
        input: 2000,
        output: 350,
      })

      // reimport on the promoted owner clears and re-imports the shared directory.
      writeClaudeLog(defaultClaude, 'sess-disabled-default', [
        { id: 'msg_1', timestamp: ts, model: 'claude-sonnet-4-6', input: 1800, output: 300 },
      ])
      await manager.reimport('claude-code~work')
      const afterReimport = await manager.summary([dayStart, dayEnd], dayStart, dayEnd, 'computer')
      expect(afterReimport.days.find((d) => d.agentId === 'claude-code~work')).toMatchObject({
        input: 2400,
        output: 400,
      })
    } finally {
      await manager.close()
    }
  })

  it('promotes an enabled sibling when the default instance is disabled via setLogOptions and restores ownership when re-enabled', async () => {
    const root = tempDir()
    const home = path.join(root, 'home')
    const defaultClaude = path.join(home, '.claude')
    const defaultCodex = path.join(home, '.codex')
    const claudeLink = path.join(root, 'claude-work-link')

    const ts = '2026-12-10T14:00:00.000Z'
    const dayStart = Date.UTC(2026, 11, 10, 0, 0, 0)
    const dayEnd = Date.UTC(2026, 11, 11, 0, 0, 0)

    writeClaudeLog(defaultClaude, 'sess-toggle', [
      { id: 'msg_toggle_1', timestamp: ts, model: 'claude-sonnet-4-6', input: 1000, output: 150 },
    ])
    writeCodexRollout(defaultCodex, '55555555-5555-5555-5555-555555555555', {
      timestamp: ts,
      model: 'gpt-5.4',
      input: 900,
      output: 120,
    })
    symlinkSync(defaultClaude, claudeLink, 'dir')

    const { store, manager } = createHarness({
      root,
      home,
      addedAgents: ['claude-code~work', 'codex~work'],
      envMap: () => ({
        'claude-code': {},
        'claude-code~work': { CLAUDE_CONFIG_DIR: claudeLink },
        codex: {},
        'codex~work': {},
      }),
    })

    try {
      await store.ready
      await manager.sync()

      expect(
        manager.status().logs.find((item) => item.agentId === 'claude-code~work')?.sharedWith,
      ).toBe('claude-code')
      expect(manager.status().logs.find((item) => item.agentId === 'codex~work')?.sharedWith).toBe(
        'codex',
      )
      const initialSummary = await manager.summary([dayStart, dayEnd], dayStart, dayEnd, 'computer')
      expect(initialSummary.days.find((d) => d.agentId === 'claude-code')).toMatchObject({
        input: 1000,
        output: 150,
      })
      expect(initialSummary.days.find((d) => d.agentId === 'codex')).toMatchObject({
        input: 900,
        output: 120,
      })

      // Disabling default instances promotes siblings and migrates rows without doubling.
      await manager.setLogOptions(['claude-code', 'codex'])

      const afterDisableStatus = manager.status()
      const defaultAfterDisable = afterDisableStatus.logs.find(
        (item) => item.agentId === 'claude-code',
      )
      const workAfterDisable = afterDisableStatus.logs.find(
        (item) => item.agentId === 'claude-code~work',
      )
      const codexWorkAfterDisable = afterDisableStatus.logs.find(
        (item) => item.agentId === 'codex~work',
      )
      expect(defaultAfterDisable?.disabled).toBe(true)
      expect(defaultAfterDisable?.sharedWith).toBeUndefined()
      expect(workAfterDisable?.sharedWith).toBeUndefined()
      expect(workAfterDisable?.found).toBe(true)
      expect(workAfterDisable?.rows).toBe(1)
      expect(codexWorkAfterDisable?.sharedWith).toBeUndefined()
      expect(codexWorkAfterDisable?.found).toBe(true)
      expect(codexWorkAfterDisable?.rows).toBe(1)
      expect(manager.sources('computer')).toMatchObject({
        'claude-code': 'kettu',
        'claude-code~work': 'log',
        codex: 'kettu',
        'codex~work': 'log',
      })

      const afterDisableSummary = await manager.summary(
        [dayStart, dayEnd],
        dayStart,
        dayEnd,
        'computer',
      )
      const afterDisableByAgent = Object.fromEntries(
        afterDisableSummary.days.map((d) => [d.agentId, d]),
      )
      expect(afterDisableByAgent['claude-code']).toBeUndefined()
      expect(afterDisableByAgent['claude-code~work']).toMatchObject({ input: 1000, output: 150 })
      expect(afterDisableByAgent.codex).toBeUndefined()
      expect(afterDisableByAgent['codex~work']).toMatchObject({ input: 900, output: 120 })

      // Re-enabling default instances restores default ownership and re-deduplicates siblings.
      await manager.setLogOptions([])

      const afterReenableStatus = manager.status()
      const defaultAfterReenable = afterReenableStatus.logs.find(
        (item) => item.agentId === 'claude-code',
      )
      const workAfterReenable = afterReenableStatus.logs.find(
        (item) => item.agentId === 'claude-code~work',
      )
      const codexAfterReenable = afterReenableStatus.logs.find((item) => item.agentId === 'codex')
      const codexWorkAfterReenable = afterReenableStatus.logs.find(
        (item) => item.agentId === 'codex~work',
      )
      expect(defaultAfterReenable?.disabled).toBeUndefined()
      expect(defaultAfterReenable?.found).toBe(true)
      expect(defaultAfterReenable?.rows).toBe(1)
      expect(workAfterReenable?.sharedWith).toBe('claude-code')
      expect(workAfterReenable?.rows).toBe(0)
      expect(codexAfterReenable?.disabled).toBeUndefined()
      expect(codexAfterReenable?.found).toBe(true)
      expect(codexAfterReenable?.rows).toBe(1)
      expect(codexWorkAfterReenable?.sharedWith).toBe('codex')
      expect(codexWorkAfterReenable?.rows).toBe(0)

      const afterReenableSummary = await manager.summary(
        [dayStart, dayEnd],
        dayStart,
        dayEnd,
        'computer',
      )
      const afterReenableByAgent = Object.fromEntries(
        afterReenableSummary.days.map((d) => [d.agentId, d]),
      )
      expect(afterReenableByAgent['claude-code']).toMatchObject({ input: 1000, output: 150 })
      expect(afterReenableByAgent['claude-code~work']).toBeUndefined()
      expect(afterReenableByAgent.codex).toMatchObject({ input: 900, output: 120 })
      expect(afterReenableByAgent['codex~work']).toBeUndefined()

      // Disabling a second time still re-attributes rows even though siblings already have cursors.
      await manager.setLogOptions(['claude-code', 'codex'])
      const afterSecondDisable = await manager.summary(
        [dayStart, dayEnd],
        dayStart,
        dayEnd,
        'computer',
      )
      const afterSecondByAgent = Object.fromEntries(
        afterSecondDisable.days.map((d) => [d.agentId, d]),
      )
      expect(afterSecondByAgent['claude-code']).toBeUndefined()
      expect(afterSecondByAgent['claude-code~work']).toMatchObject({ input: 1000, output: 150 })
      expect(afterSecondByAgent.codex).toBeUndefined()
      expect(afterSecondByAgent['codex~work']).toMatchObject({ input: 900, output: 120 })

      // Disabling both instances and re-enabling only the default instance still re-attributes rows.
      await manager.setLogOptions(['claude-code', 'claude-code~work', 'codex', 'codex~work'])
      await manager.setLogOptions(['claude-code~work', 'codex~work'])
      const afterSwapSummary = await manager.summary(
        [dayStart, dayEnd],
        dayStart,
        dayEnd,
        'computer',
      )
      const afterSwapByAgent = Object.fromEntries(afterSwapSummary.days.map((d) => [d.agentId, d]))
      expect(afterSwapByAgent['claude-code']).toMatchObject({ input: 1000, output: 150 })
      expect(afterSwapByAgent['claude-code~work']).toBeUndefined()
      expect(afterSwapByAgent.codex).toMatchObject({ input: 900, output: 120 })
      expect(afterSwapByAgent['codex~work']).toBeUndefined()
    } finally {
      await manager.close()
    }
  })
})
