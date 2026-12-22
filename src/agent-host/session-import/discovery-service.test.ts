import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentConnection, AgentInit, ListedSession } from '../connection'
import {
  SessionImportDiscoveryService,
  type DiscoveryAgentInfo,
  type DiscoveryRuntime,
} from './discovery-service'

let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kettu-discovery-service-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function createLinkedWorktree(base: string): Promise<{ mainRepo: string; worktree: string }> {
  const mainRepo = path.join(base, 'main-repo')
  const worktree = path.join(base, 'wt-feature')
  const wtGitDir = path.join(mainRepo, '.git', 'worktrees', 'wt-feature')
  await mkdir(path.join(mainRepo, '.git', 'refs', 'heads'), { recursive: true })
  await mkdir(wtGitDir, { recursive: true })
  await mkdir(worktree, { recursive: true })
  await writeFile(path.join(mainRepo, '.git', 'HEAD'), 'ref: refs/heads/dev\n', 'utf8')
  await writeFile(path.join(wtGitDir, 'commondir'), '../..\n', 'utf8')
  await writeFile(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/feat/import\n', 'utf8')
  await writeFile(path.join(mainRepo, '.git', 'refs', 'heads', 'feat-oid'), 'a'.repeat(40), 'utf8')
  await writeFile(path.join(worktree, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8')
  return { mainRepo: await realpath(mainRepo), worktree: await realpath(worktree) }
}

function fakeRuntime(sessions: ListedSession[], listAllSessions = true): DiscoveryRuntime {
  const init: AgentInit = {
    capabilities: {
      listSessions: true,
      listAllSessions,
      loadSession: true,
      resumeSession: true,
    },
  } as unknown as AgentInit
  const connection = {
    listSessions: vi.fn(async () => ({ sessions, nextCursor: null })),
  } as unknown as AgentConnection
  return { init, connection }
}

describe('SessionImportDiscoveryService', () => {
  it('merges disk + protocol via canonical dedupeKey without cold spawns, attributes external worktrees, and detects unregistered configDirs', async () => {
    const home = await realpath(root)
    const { mainRepo, worktree } = await createLinkedWorktree(home)

    // 1. Default Claude Code dir with a session executed inside the external linked worktree.
    const defaultClaude = path.join(home, '.claude')
    const defaultProj = path.join(defaultClaude, 'projects', 'wt-slug')
    await mkdir(defaultProj, { recursive: true })
    await writeFile(
      path.join(defaultProj, 'sess-shared-1.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          sessionId: 'sess-shared-1',
          cwd: worktree,
          timestamp: '2026-10-05T10:00:00.000Z',
          message: { role: 'user', content: 'Refactor external worktree import' },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'sess-shared-1',
          cwd: worktree,
          timestamp: '2026-10-05T10:02:00.000Z',
          message: { role: 'assistant', model: 'claude-sonnet-4-6', content: 'Done refactoring.' },
        }),
      ].join('\n'),
      'utf8',
    )

    // 2. Unregistered isolated Claude Code config dir `~/.claude-work`.
    const isolatedClaude = path.join(home, '.claude-work')
    const isolatedProj = path.join(isolatedClaude, 'projects', 'main-slug')
    await mkdir(isolatedProj, { recursive: true })
    await writeFile(
      path.join(isolatedProj, 'sess-isolated-2.jsonl'),
      `${JSON.stringify({
        type: 'user',
        sessionId: 'sess-isolated-2',
        cwd: mainRepo,
        timestamp: '2026-10-05T09:00:00.000Z',
        message: { role: 'user', content: 'Isolated profile session' },
      })}\n`,
      'utf8',
    )

    // 3. Running Claude runtime returns the SAME `sess-shared-1` plus a protocol-only session.
    const runningClaude = fakeRuntime([
      {
        sessionId: 'sess-shared-1',
        cwd: worktree,
        title: 'Protocol title for shared session',
        updatedAt: '2026-10-05T10:03:00.000Z',
      },
      {
        sessionId: 'sess-proto-only',
        cwd: mainRepo,
        title: 'Live in-memory protocol session',
        updatedAt: '2026-10-05T10:04:00.000Z',
      },
    ])
    // 4. Protocol-only harness (`auggie` has no local disk reader) uses `ensureRuntime` fallback.
    const protocolOnlyRuntime = fakeRuntime([
      {
        sessionId: 'aug-1',
        cwd: mainRepo,
        title: 'Remote Auggie session',
        updatedAt: '2026-10-05T08:00:00.000Z',
      },
    ])
    const ensureRuntime = vi.fn(async (agentId: string) => {
      if (agentId === 'auggie') return protocolOnlyRuntime
      throw new Error(`Unexpected cold spawn for disk-backed agent ${agentId}`)
    })

    const agents: DiscoveryAgentInfo[] = [
      {
        id: 'claude-code',
        harnessId: 'claude-code',
        disabled: false,
        configDir: null,
        protocolListSessions: true,
        protocolListAllSessions: false,
        protocolLoadSession: true,
        protocolResumeSession: true,
      },
      {
        id: 'codex',
        harnessId: 'codex',
        disabled: false,
        configDir: null,
        protocolListSessions: true,
        protocolListAllSessions: true,
        protocolLoadSession: true,
        protocolResumeSession: true,
      },
      {
        id: 'auggie',
        harnessId: 'auggie',
        disabled: false,
        configDir: null,
        protocolListSessions: true,
        protocolListAllSessions: true,
        protocolLoadSession: true,
        protocolResumeSession: true,
      },
    ]

    const service = new SessionImportDiscoveryService({
      platform: 'darwin',
      home,
      env: async () => ({}),
      settings: () => ({ agents: {}, addedAgents: [] }),
      listAgents: () => agents,
      runningRuntime: (id) => (id === 'claude-code' ? runningClaude : null),
      ensureRuntime,
      isProjectRegistered: (p) => p === mainRepo,
      findImported: () => null,
    })

    const result = await service.discover({})

    // Disk-backed `codex` was NEVER cold-spawned; only protocol-only `auggie` called ensureRuntime.
    expect(ensureRuntime).toHaveBeenCalledTimes(1)
    expect(ensureRuntime).toHaveBeenCalledWith('auggie')

    // Deduplication merged disk + protocol `sess-shared-1` into a single item with channel 'merged'.
    const sharedMatches = result.sessions.filter((s) => s.acpSessionId === 'sess-shared-1')
    expect(sharedMatches).toHaveLength(1)
    expect(sharedMatches[0]).toMatchObject({
      channel: 'merged',
      cwd: worktree,
      worktreePath: worktree,
      worktreeBranch: 'feat/import',
      attributedProjectPath: mainRepo,
      externalWorktree: true,
      tier: 'native',
      unregisteredConfigDir: false,
    })

    // External worktree session is grouped under mainRepo in `projects`.
    const mainGroup = result.projects.find((p) => p.path === mainRepo)
    expect(mainGroup).toBeDefined()
    expect(mainGroup?.registered).toBe(true)
    expect(mainGroup?.worktrees).toHaveLength(1)
    expect(mainGroup?.worktrees[0]?.path).toBe(worktree)
    expect(mainGroup?.sessionCount).toBe(4)

    // Unregistered isolated `~/.claude-work` is detected and surfaced cleanly.
    expect(result.unregisteredConfigDirs).toHaveLength(1)
    expect(result.unregisteredConfigDirs[0]).toMatchObject({
      harnessId: 'claude-code',
      configDir: isolatedClaude,
      canRegister: true,
      sessionCount: 1,
    })
    const isolatedItem = result.sessions.find((s) => s.acpSessionId === 'sess-isolated-2')
    expect(isolatedItem).toMatchObject({
      unregisteredConfigDir: true,
      canRegisterConfigDir: true,
      tier: 'replica',
    })

    // Resume command query lookup finds the exact session.
    const byCmd = await service.discover({ query: 'claude --resume sess-shared-1' })
    expect(byCmd.sessions.map((s) => s.acpSessionId)).toEqual(['sess-shared-1'])

    // On-demand preview is strictly read-only and returns turns + metadata without writing files.
    const entriesBefore = (await readdir(defaultProj)).sort()
    const preview = await service.preview({
      harnessId: 'claude-code',
      agentId: 'claude-code',
      configDir: defaultClaude,
      nativeSessionId: 'sess-shared-1',
    })
    const entriesAfter = (await readdir(defaultProj)).sort()
    expect(entriesAfter).toEqual(entriesBefore)
    expect(preview).toMatchObject({
      nativeSessionId: 'sess-shared-1',
      firstPrompt: 'Refactor external worktree import',
      latestReply: 'Done refactoring.',
      attributedProjectPath: mainRepo,
      cwd: worktree,
      externalWorktree: true,
      tier: 'native',
    })
    expect(preview?.recentTurns).toHaveLength(2)
  })
})
