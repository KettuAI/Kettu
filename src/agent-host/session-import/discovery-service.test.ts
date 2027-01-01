import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Platform } from '@shared/platform'
import type { AgentConnection, AgentInit, ListedSession } from '../connection'
import { withSessionImportBatch } from './batch-cache'
import { DEFAULT_HEAD_BYTES } from './bounded-io'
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

  it('discovers Claude forks separately when their copied history has the original session ID', async () => {
    const home = await realpath(root)
    const configDir = path.join(home, '.claude')
    const projectDir = path.join(configDir, 'projects', 'example')
    await mkdir(projectDir, { recursive: true })

    const mainId = '11111111-1111-4111-8111-111111111111'
    const forkId = '22222222-2222-4222-8222-222222222222'
    const copiedHistory = [
      {
        type: 'user',
        uuid: '33333333-3333-4333-8333-333333333333',
        sessionId: mainId,
        cwd: home,
        message: { role: 'user', content: 'Review the example project' },
      },
      {
        type: 'assistant',
        sessionId: mainId,
        message: { role: 'assistant', content: 'x'.repeat(DEFAULT_HEAD_BYTES) },
      },
    ]
    for (const [sessionId, title, reply] of [
      [mainId, 'Main session', 'Main reply'],
      [forkId, 'Forked session', 'Fork reply'],
    ] as const) {
      const lines = [
        ...copiedHistory,
        { type: 'custom-title', sessionId, customTitle: title },
        { type: 'assistant', sessionId, message: { role: 'assistant', content: reply } },
      ]
      await writeFile(
        path.join(projectDir, `${sessionId}.jsonl`),
        lines.map((line) => JSON.stringify(line) + '\n').join(''),
      )
    }

    const service = new SessionImportDiscoveryService({
      platform: process.platform as Platform,
      home,
      env: async () => ({}),
      settings: () => ({ agents: {}, addedAgents: [] }),
      listAgents: () => [],
      runningRuntime: () => null,
      isProjectRegistered: () => false,
      findImported: () => null,
    })
    const result = await service.discover({ harnessIds: ['claude-code'], includeProtocol: false })
    expect(result.sessions).toHaveLength(2)
    const byId = new Map(result.sessions.map((session) => [session.acpSessionId, session]))
    expect(byId.get(mainId)?.title).toBe('Main session')
    expect(byId.get(forkId)?.title).toBe('Forked session')

    for (const [nativeSessionId, latestReply] of [
      [mainId, 'Main reply'],
      [forkId, 'Fork reply'],
    ] as const) {
      const preview = await service.preview({
        harnessId: 'claude-code',
        configDir,
        nativeSessionId,
      })
      expect(preview).toMatchObject({ nativeSessionId, latestReply })
    }
  })

  it('reads and offers to register only config directories the host knows (#8692)', async () => {
    const home = await realpath(root)
    const seed = async (configDir: string, id: string): Promise<void> => {
      const dir = path.join(configDir, 'projects', 'slug')
      await mkdir(dir, { recursive: true })
      await writeFile(
        path.join(dir, `${id}.jsonl`),
        `${JSON.stringify({
          type: 'user',
          sessionId: id,
          cwd: home,
          timestamp: '2026-10-05T10:00:00.000Z',
          message: { role: 'user', content: `Prompt of ${id}` },
        })}\n`,
        'utf8',
      )
    }
    const isolated = path.join(home, '.claude-work')
    const added = path.join(home, 'elsewhere', 'added')
    const unknown = path.join(home, 'elsewhere', 'unknown')
    const link = path.join(home, 'elsewhere', 'link')
    await seed(isolated, 'isolated-1')
    await seed(added, 'added-1')
    await seed(unknown, 'unknown-1')
    await symlink(isolated, link, 'junction')

    const agent = (id: DiscoveryAgentInfo['id'], configDir: string | null): DiscoveryAgentInfo => ({
      id,
      harnessId: 'claude-code',
      disabled: false,
      configDir,
      protocolListSessions: true,
      protocolListAllSessions: false,
      protocolLoadSession: true,
      protocolResumeSession: true,
    })
    const service = new SessionImportDiscoveryService({
      platform: process.platform as Platform,
      home,
      env: async () => ({}),
      settings: () => ({
        agents: {},
        addedAgents: [{ id: 'claude-code~added', name: 'Added', configDir: added, created: false }],
      }),
      listAgents: () => [agent('claude-code', null), agent('claude-code~added', added)],
      runningRuntime: () => null,
      isProjectRegistered: () => false,
      findImported: () => null,
    })
    const read = async (configDir: string, nativeSessionId: string): Promise<unknown[]> => {
      const lookup = { harnessId: 'claude-code' as const, configDir, nativeSessionId }
      const preview = await service.preview(lookup)
      const candidate = await service.resolveCandidate(lookup)
      return [preview?.firstPrompt, candidate?.session.acpSessionId]
    }

    expect(await read(isolated, 'isolated-1')).toEqual(['Prompt of isolated-1', 'isolated-1'])
    expect(await read(link, 'isolated-1')).toEqual(['Prompt of isolated-1', 'isolated-1'])
    expect(await read(added, 'added-1')).toEqual(['Prompt of added-1', 'added-1'])
    expect(await read(unknown, 'unknown-1')).toEqual([undefined, undefined])

    const turns = (configDir: string, nativeSessionId: string): Promise<unknown[]> =>
      service.extractTurns({ harnessId: 'claude-code', configDir, nativeSessionId })
    expect(await turns(isolated, 'isolated-1')).toHaveLength(1)
    await expect(turns(unknown, 'unknown-1')).rejects.toMatchObject({ code: 'restricted' })

    expect(await service.findRegistrable('claude-code', isolated)).toMatchObject({
      configDir: isolated,
    })
    expect(await service.findRegistrable('claude-code', link)).toMatchObject({
      configDir: isolated,
    })
    // An agent has it already, discovery does not find it, or it is another harness's.
    expect(await service.findRegistrable('claude-code', added)).toBeNull()
    expect(await service.findRegistrable('claude-code', unknown)).toBeNull()
    expect(await service.findRegistrable('codex', isolated)).toBeNull()
  })

  it('knows default directories that do not exist and ZCode homes named by their .zcode', async () => {
    const home = await realpath(root)
    const zcodeHome = path.join(home, 'elsewhere', 'zcode-work')
    await mkdir(path.join(zcodeHome, '.zcode'), { recursive: true })
    const service = new SessionImportDiscoveryService({
      platform: process.platform as Platform,
      home,
      env: async () => ({}),
      settings: () => ({
        agents: {},
        addedAgents: [{ id: 'zcode~work', name: 'Work', configDir: zcodeHome, created: false }],
      }),
      // The host may have no agent running or listed for the harness yet.
      listAgents: () => [],
      runningRuntime: () => null,
      isProjectRegistered: () => false,
      findImported: () => null,
    })
    const turns = (harnessId: 'claude-code' | 'zcode', configDir: string | null) =>
      service.extractTurns({ harnessId, configDir, nativeSessionId: 'none' })

    const { configDir } = await service.resolveSource({ harnessId: 'claude-code' })
    expect(configDir).toBe(path.join(home, '.claude'))
    for (const dir of [null, configDir]) expect(await turns('claude-code', dir)).toEqual([])
    for (const dir of [zcodeHome, path.join(zcodeHome, '.zcode')]) {
      expect(await turns('zcode', dir)).toEqual([])
    }
    await expect(turns('zcode', path.join(home, 'elsewhere', '.zcode'))).rejects.toMatchObject({
      code: 'restricted',
    })
  })

  it('handles nanosecond, microsecond, and corrupt timestamps without failing discovery', async () => {
    const home = await realpath(root)
    const claudeDir = path.join(home, '.claude')
    const projectDir = path.join(claudeDir, 'projects', 'proj-ts')
    await mkdir(projectDir, { recursive: true })
    await writeFile(
      path.join(projectDir, 'ns-session.jsonl'),
      `${JSON.stringify({
        type: 'user',
        sessionId: 'ns-session',
        timestamp: 1.7e18,
        message: { role: 'user', content: 'nanosecond prompt' },
      })}\n`,
      'utf8',
    )
    await writeFile(
      path.join(projectDir, 'us-session.jsonl'),
      `${JSON.stringify({
        type: 'user',
        sessionId: 'us-session',
        timestamp: 1.7e15,
        message: { role: 'user', content: 'microsecond prompt' },
      })}\n`,
      'utf8',
    )
    await writeFile(
      path.join(projectDir, 'corrupt-session.jsonl'),
      `${JSON.stringify({
        type: 'user',
        sessionId: 'corrupt-session',
        timestamp: 1e25,
        message: { role: 'user', content: 'corrupt timestamp prompt' },
      })}\n`,
      'utf8',
    )

    const service = new SessionImportDiscoveryService({
      platform: process.platform as Platform,
      home,
      env: async () => ({}),
      settings: () => ({ agents: {}, addedAgents: [] }),
      listAgents: () => [],
      runningRuntime: () => null,
      isProjectRegistered: () => false,
      findImported: () => null,
    })

    const result = await service.discover({
      harnessIds: ['claude-code'],
      includeProtocol: false,
    })
    const byId = new Map(result.sessions.map((s) => [s.acpSessionId, s]))
    expect(byId.get('ns-session')?.createdAt).toBe('2023-11-14T22:13:20.000Z')
    expect(byId.get('us-session')?.createdAt).toBe('2023-11-14T22:13:20.000Z')
    expect(byId.get('corrupt-session')?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('skips a single failing session without aborting discovery of sibling sessions', async () => {
    const home = await realpath(root)
    const claudeDir = path.join(home, '.claude')
    const projectDir = path.join(claudeDir, 'projects', 'proj-skip')
    await mkdir(projectDir, { recursive: true })
    for (const id of ['broken-session', 'healthy-session']) {
      await writeFile(
        path.join(projectDir, `${id}.jsonl`),
        `${JSON.stringify({
          type: 'user',
          sessionId: id,
          timestamp: '2026-01-01T00:00:00.000Z',
          message: { role: 'user', content: `hello ${id}` },
        })}\n`,
        'utf8',
      )
    }

    const service = new SessionImportDiscoveryService({
      platform: process.platform as Platform,
      home,
      env: async () => ({}),
      settings: () => ({ agents: {}, addedAgents: [] }),
      listAgents: () => [],
      runningRuntime: () => null,
      isProjectRegistered: () => false,
      findImported: (query) => {
        if (query.nativeSessionId === 'broken-session') throw new Error('corrupt row')
        return null
      },
    })

    const result = await service.discover({
      harnessIds: ['claude-code'],
      includeProtocol: false,
    })
    expect(result.sessions.map((s) => s.acpSessionId)).toEqual(['healthy-session'])
  })

  it('scans each configDir once per import batch across misses and records internal Codex sessions (#13927)', async () => {
    const home = await realpath(root)
    const codexSessions = path.join(home, '.codex', 'sessions', '2026', '12', '29')
    const projectDir = path.join(home, 'repo')
    await mkdir(codexSessions, { recursive: true })
    await mkdir(projectDir, { recursive: true })

    const normalId = '11111111-1111-4111-8111-111111111111'
    const subagentId = '22222222-2222-4222-8222-222222222222'
    const guardianId = '33333333-3333-4333-8333-333333333333'
    const writeRollout = (id: string, meta: Record<string, unknown>, prompt: string) =>
      writeFile(
        path.join(codexSessions, `rollout-2026-12-29T00-00-00-${id}.jsonl`),
        [
          JSON.stringify({
            type: 'session_meta',
            timestamp: '2026-12-29T00:00:00.000Z',
            payload: { id, cwd: projectDir, timestamp: '2026-12-29T00:00:00.000Z', ...meta },
          }),
          JSON.stringify({
            type: 'event_msg',
            timestamp: '2026-12-29T00:00:01.000Z',
            payload: { type: 'user_message', message: prompt },
          }),
        ].join('\n') + '\n',
        'utf8',
      )

    await writeRollout(normalId, { source: 'vscode' }, 'Normal Codex task')
    await writeRollout(subagentId, { source: { subagent: 'review' } }, 'Subagent thread')
    await writeRollout(guardianId, { thread_source: 'guardian_review' }, 'Guardian review')

    const listAgents = vi.fn((): DiscoveryAgentInfo[] => [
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
    ])
    const service = new SessionImportDiscoveryService({
      platform: process.platform as Platform,
      home,
      env: async () => ({}),
      settings: () => ({ agents: {}, addedAgents: [] }),
      listAgents,
      runningRuntime: () => null,
      isProjectRegistered: () => false,
      findImported: () => null,
    })

    await withSessionImportBatch(async () => {
      // First miss scans disk once; subsequent misses and hits reuse the batch snapshot in O(1).
      expect(
        await service.resolveCandidate({ harnessId: 'codex', nativeSessionId: subagentId }),
      ).toBeNull()
      expect(
        await service.resolveCandidate({ harnessId: 'codex', nativeSessionId: guardianId }),
      ).toBeNull()
      expect(
        await service.resolveCandidate({ harnessId: 'codex', nativeSessionId: 'missing-1' }),
      ).toBeNull()
      expect(
        await service.resolveCandidate({ harnessId: 'codex', nativeSessionId: 'missing-2' }),
      ).toBeNull()
      const hit = await service.resolveCandidate({ harnessId: 'codex', nativeSessionId: normalId })
      expect(hit?.session.acpSessionId).toBe(normalId)

      const { canonicalConfigDir } = await service.resolveSource({ harnessId: 'codex' })
      expect(
        service.isKnownInternal({
          harnessId: 'codex',
          canonicalConfigDir,
          nativeSessionId: subagentId,
        }),
      ).toBe(true)
      expect(
        service.isKnownInternal({
          harnessId: 'codex',
          canonicalConfigDir,
          nativeSessionId: guardianId,
        }),
      ).toBe(true)
      expect(
        service.isKnownInternal({
          harnessId: 'codex',
          canonicalConfigDir,
          nativeSessionId: normalId,
        }),
      ).toBe(false)
      expect(
        service.isKnownInternal({
          harnessId: 'codex',
          canonicalConfigDir,
          nativeSessionId: 'missing-1',
        }),
      ).toBe(false)
    })

    // Only one disk scan ran across 5 candidate lookups (4 misses + 1 hit).
    expect(listAgents).toHaveBeenCalledTimes(1)
  })

  it('holds a hidden-session lease while collecting protocol sessions so idle stop waits (#13927)', async () => {
    const home = await realpath(root)
    let activeLeases = 0
    let leasesWhileListing = 0
    const runtime: DiscoveryRuntime = {
      init: {
        capabilities: {
          listSessions: true,
          listAllSessions: true,
          loadSession: true,
          resumeSession: true,
        },
      } as unknown as AgentInit,
      connection: {
        listSessions: vi.fn(async () => {
          leasesWhileListing = activeLeases
          return { sessions: [], nextCursor: null }
        }),
      } as unknown as AgentConnection,
      beginHiddenSession: () => {
        activeLeases += 1
        return () => {
          activeLeases -= 1
        }
      },
    }

    const service = new SessionImportDiscoveryService({
      platform: process.platform as Platform,
      home,
      env: async () => ({}),
      settings: () => ({ agents: {}, addedAgents: [] }),
      listAgents: () => [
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
      ],
      runningRuntime: () => runtime,
      isProjectRegistered: () => false,
      findImported: () => null,
    })

    await service.discover({ harnessIds: ['codex'], includeProtocol: true })
    expect(leasesWhileListing).toBe(1)
    expect(activeLeases).toBe(0)
  })
})
