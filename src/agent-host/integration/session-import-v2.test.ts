import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentConnection, SessionOptions } from '../connection'
import type { HostedDriver } from '../driver'
import { startTestHost, type TestHost } from '../testing/harness'
import { WorktreeManager } from '../worktrees/manager'
import { zcodeDbFile, zcodeLazySessionsFile } from '../session-import/zcode-reader'

const hosts: TestHost[] = []

afterEach(async () => {
  while (hosts.length > 0) {
    await hosts.pop()!.stop()
  }
})

async function makeLinkedExternalWorktree(
  base: string,
  name = 'ext-wt',
): Promise<{ mainRepo: string; worktree: string }> {
  const mainRepo = path.join(base, 'main-project')
  const worktree = path.join(base, name)
  const wtGitDir = path.join(mainRepo, '.git', 'worktrees', name)
  await mkdir(path.join(mainRepo, '.git', 'refs', 'heads'), { recursive: true })
  await mkdir(wtGitDir, { recursive: true })
  await mkdir(worktree, { recursive: true })
  await writeFile(path.join(mainRepo, '.git', 'HEAD'), 'ref: refs/heads/dev\n', 'utf8')
  await writeFile(path.join(wtGitDir, 'commondir'), '../..\n', 'utf8')
  await writeFile(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/feat/ext-import\n', 'utf8')
  await writeFile(path.join(worktree, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8')
  await writeFile(path.join(worktree, 'sentinel.txt'), 'keep-external-worktree\n', 'utf8')
  return { mainRepo: await realpath(mainRepo), worktree: await realpath(worktree) }
}

async function seedClaudeSession(
  configDir: string,
  slug: string,
  sessionId: string,
  cwd: string,
  userText: string,
  assistantText: string,
  timestampMs = Date.now() - 10_000,
): Promise<string> {
  const dir = path.join(configDir, 'projects', slug)
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, `${sessionId}.jsonl`)
  const iso1 = new Date(timestampMs - 5_000).toISOString()
  const iso2 = new Date(timestampMs).toISOString()
  await writeFile(
    file,
    [
      JSON.stringify({
        type: 'user',
        sessionId,
        cwd,
        timestamp: iso1,
        message: { role: 'user', content: userText },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId,
        cwd,
        timestamp: iso2,
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: assistantText }],
          usage: {
            input_tokens: 100,
            cache_creation_input_tokens: 800,
            cache_creation: { ephemeral_5m_input_tokens: 800, ephemeral_1h_input_tokens: 0 },
          },
        },
      }),
    ].join('\n'),
    'utf8',
  )
  return file
}

async function fileContains(rootDir: string, needle: string): Promise<boolean> {
  const stack = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      // Skip the external source CLI folder itself.
      if (entry.name.startsWith('.claude') || entry.name.startsWith('.zcode')) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile()) {
        const buf = await readFile(full).catch(() => null)
        if (buf && buf.includes(needle)) return true
      }
    }
  }
  return false
}

describe('Session Import 2.0 host engine (#8559 + #8300)', () => {
  it('supports Tier A native import with external worktree attribution, never-auto-cleaned invariant, active holder guard & fork copy', async () => {
    const testHost = await startTestHost({ fakeAs: ['claude-code'] })
    hosts.push(testHost)
    const port = testHost.connect()
    const home = await realpath(testHost.dir)
    const { mainRepo, worktree } = await makeLinkedExternalWorktree(home)
    const claudeDir = path.join(home, '.claude')

    await seedClaudeSession(
      claudeDir,
      'ext-wt-slug',
      'claude-ext-1',
      worktree,
      'Fix worktree guard',
      'Added read-only attribution.',
    )

    // Discover via RPC without spawning any agent process.
    const discovered = await port.request('sessions.discoverImportable', {
      harnessIds: ['claude-code'],
    })
    expect('launches' in testHost.launcher && testHost.launcher.launches).toBe(0)
    const item = discovered.sessions.find((s) => s.acpSessionId === 'claude-ext-1')
    expect(item).toMatchObject({
      attributedProjectPath: mainRepo,
      cwd: worktree,
      worktreePath: worktree,
      worktreeBranch: 'feat/ext-import',
      externalWorktree: true,
      tier: 'native',
    })

    // Import Tier A natively: grouped under mainRepo with explicit externalWorktree: true.
    const imported = await port.request('sessions.import', {
      agentId: 'claude-code',
      acpSessionId: 'claude-ext-1',
      projectPath: mainRepo,
    })
    expect(imported.projectPath).toBe(mainRepo)
    expect(imported.externalWorktree).toBe(true)
    expect(imported.worktree).toMatchObject({
      path: worktree,
      branch: 'feat/ext-import',
      externalWorktree: true,
    })
    expect(imported.importInfo).toMatchObject({
      tier: 'native',
      sourceHarness: 'claude-code',
      sourceSessionId: 'claude-ext-1',
      externalWorktree: true,
    })
    expect(imported.cache?.ttl).toBe(300_000)

    // External worktree MUST NEVER be removed, modified, or cleaned up via worktree/archive/delete RPCs.
    await expect(
      port.request('worktrees.remove', {
        sessionId: imported.id,
        branch: 'keep',
        expected: {
          exists: true,
          branchExists: true,
          head: null,
          uncommitted: 0,
          unpushed: 0,
          merged: true,
        },
      }),
    ).rejects.toMatchObject({ code: 'restricted' })
    await expect(
      port.request('worktrees.retrySetup', { sessionId: imported.id }),
    ).rejects.toMatchObject({ code: 'restricted' })
    await expect(
      port.request('worktrees.skipSetup', { sessionId: imported.id }),
    ).rejects.toMatchObject({ code: 'restricted' })

    // Archive and delete the session; the external worktree folder & sentinel file remain intact.
    await port.request('sessions.archive', { sessionId: imported.id })
    await port.request('sessions.delete', { sessionId: imported.id })
    expect((await stat(path.join(worktree, 'sentinel.txt'))).isFile()).toBe(true)

    // Defense-in-depth: WorktreeManager itself refuses remove/recreate/prune on externalWorktree.
    const gitPruneSpy = vi.fn(async () => {})
    const manager = new WorktreeManager({
      git: { prune: gitPruneSpy } as unknown as ConstructorParameters<
        typeof WorktreeManager
      >[0]['git'],
      platform: process.platform,
      settings: () => ({
        branchTemplate: 'kettu/{name}',
        copy: [],
        setup: null,
        waitForSetup: false,
      }),
      root: () => path.join(home, 'kettu-worktrees'),
      env: async () => ({}),
      log: () => {},
    })
    const extRecord = {
      path: worktree,
      branch: 'feat/ext-import',
      base: '',
      baseOid: '',
      externalWorktree: true as const,
    }
    await expect(
      manager.remove(mainRepo, extRecord, {
        branch: 'keep',
        expected: {
          exists: true,
          branchExists: true,
          head: null,
          uncommitted: 0,
          unpushed: 0,
          merged: true,
        },
      }),
    ).rejects.toThrow(/external Git worktree/i)
    await expect(manager.recreate(mainRepo, extRecord)).rejects.toThrow(/external Git worktree/i)
    await manager.prune(mainRepo, extRecord)
    expect(gitPruneSpy).not.toHaveBeenCalled()
    expect((await stat(path.join(worktree, 'sentinel.txt'))).isFile()).toBe(true)

    // Active external holder check: refuse non-fork import with held_outside, allow fork copy.
    const sessionsDir = path.join(claudeDir, 'sessions')
    await mkdir(sessionsDir, { recursive: true })
    await seedClaudeSession(
      claudeDir,
      'held-slug',
      'claude-held-1',
      mainRepo,
      'Active terminal session',
      'Working in terminal.',
    )
    await writeFile(
      path.join(sessionsDir, `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, sessionId: 'claude-held-1', entrypoint: 'cli' }),
      'utf8',
    )

    const heldBatch = await port.request('sessions.importBatch', {
      items: [{ agentId: 'claude-code', acpSessionId: 'claude-held-1', projectPath: mainRepo }],
    })
    expect(heldBatch.failedCount).toBe(1)
    expect(heldBatch.results[0]?.error?.code).toBe('held_outside')

    // With a copySession-capable driver, fork: true imports a safe copy while held outside.
    const copySessionSpy = vi.fn(async (id: string) => `${id}-forked`)
    const forkDriver: HostedDriver = {
      kind: 'hosted',
      connect: () =>
        ({
          closed: new Promise<void>(() => {}),
          initialize: async () => ({
            agentInfo: { name: 'Claude Code', version: '1.0.0' },
            capabilities: { listSessions: true, loadSession: true, resumeSession: true },
            prompt: { image: false, audio: false, embeddedContext: false },
            authMethods: [],
          }),
          register: () => {},
          unregister: () => {},
          listSessions: async () => ({ sessions: [], nextCursor: null }),
          newSession: async () => ({ sessionId: 'new-1', config: [] }),
          resumeSession: async () => ({ config: [] }),
          loadSession: async () => ({ config: [] }),
          copySession: copySessionSpy,
          prompt: async () => ({ stopReason: 'end_turn' }),
          cancel: async () => {},
          close: () => {},
          reopen: () => {},
          setConfig: async () => [],
        }) as unknown as AgentConnection,
    }
    const forkHost = await startTestHost({
      fakeAs: ['claude-code'],
      protocols: { 'claude-code': 'claude-sdk' },
      userDataPath: testHost.dir,
      drivers: { 'claude-sdk': forkDriver },
    })
    hosts.push(forkHost)
    const forkPort = forkHost.connect()
    const forked = await forkPort.request('sessions.import', {
      agentId: 'claude-code',
      acpSessionId: 'claude-held-1',
      projectPath: mainRepo,
      fork: true,
    })
    expect(copySessionSpy).toHaveBeenCalledWith('claude-held-1', mainRepo)
    expect(forked.acpSessionId).toBe('claude-held-1-forked')
    expect(forked.importInfo?.tier).toBe('native')
  })

  it('implements Tier B ZCode (#8300) disk discovery, placeholder open, and --resume handoff on next message', async () => {
    const resumeCalls: { sessionId: string; cwd: string; options?: SessionOptions }[] = []
    const promptCalls: { sessionId: string }[] = []

    const zcodeDriver: HostedDriver = {
      kind: 'hosted',
      connect: () =>
        ({
          closed: new Promise<void>(() => {}),
          initialize: async () => ({
            agentInfo: { name: 'ZCode', version: '1.0.0' },
            capabilities: {
              listSessions: false,
              listAllSessions: false,
              loadSession: false,
              resumeSession: true,
            },
            prompt: { image: false, audio: false, embeddedContext: false },
            authMethods: [],
          }),
          register: () => {},
          unregister: () => {},
          listSessions: async () => ({ sessions: [], nextCursor: null }),
          newSession: async () => ({ sessionId: 'zcode-new', config: [] }),
          resumeSession: async (sessionId: string, cwd: string, options?: SessionOptions) => {
            resumeCalls.push({ sessionId, cwd, options })
            return { config: [] }
          },
          loadSession: async () => {
            throw new Error('Tier B ZCode must not call loadSession')
          },
          prompt: async (sessionId: string) => {
            promptCalls.push({ sessionId })
            return { stopReason: 'end_turn' }
          },
          cancel: async () => {},
          close: () => {},
          reopen: () => {},
          setConfig: async () => [],
        }) as unknown as AgentConnection,
    }
    const testHost = await startTestHost({
      fakeAs: ['zcode'],
      protocols: { zcode: 'zcode-cli' },
      drivers: { 'zcode-cli': zcodeDriver },
    })
    hosts.push(testHost)
    const port = testHost.connect()
    const home = await realpath(testHost.dir)
    const project = testHost.project

    // Seed both ~/.zcode/cli/db/db.sqlite and ~/.zcode/v2/acp-lazy-sessions.json.
    const zcodeDir = path.join(home, '.zcode')
    const dbFile = zcodeDbFile(zcodeDir, process.platform)
    const lazyFile = zcodeLazySessionsFile(zcodeDir, process.platform)
    await mkdir(path.dirname(dbFile), { recursive: true })
    await mkdir(path.dirname(lazyFile), { recursive: true })
    const db = new DatabaseSync(dbFile)
    db.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        remote_session_id TEXT,
        directory TEXT,
        title TEXT,
        time_created INTEGER,
        time_updated INTEGER
      );
    `)
    db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)').run(
      'z-local-42',
      'zcode-remote-42',
      project,
      'ZCode remote task',
      1_750_000_000_000,
      1_750_000_050_000,
    )
    db.close()
    await writeFile(
      lazyFile,
      JSON.stringify([
        {
          sessionId: 'z-local-42',
          zcodeSid: 'zcode-remote-42',
          cwd: project,
          modelChoice: 'glm-5-pro',
          updatedAt: 1_750_000_060_000,
        },
      ]),
      'utf8',
    )

    // 1. Agent capabilities advertise diskDiscovery & diskListAllSessions for ZCode.
    const agents = await port.request('agents.list', undefined)
    const zcodeAgent = agents.find((a) => a.id === 'zcode')
    expect(zcodeAgent?.capabilities.diskDiscovery).toBe(true)
    expect(zcodeAgent?.capabilities.diskListAllSessions).toBe(true)

    // 2. Both new `sessions.discoverImportable` and legacy `agents.listSessions` discover ZCode on disk with zero launches.
    const discovered = await port.request('sessions.discoverImportable', {
      harnessIds: ['zcode'],
    })
    expect(discovered.sessions).toHaveLength(1)
    expect(discovered.sessions[0]).toMatchObject({
      harnessId: 'zcode',
      acpSessionId: 'zcode-remote-42',
      remoteSessionId: 'zcode-remote-42',
      tier: 'resumable',
      historyInOriginalTool: true,
    })

    const legacyListed = await port.request('agents.listSessions', {
      agentId: 'zcode',
      projectPath: project,
      allFolders: true,
    })
    expect(legacyListed.sessions).toHaveLength(1)
    expect(legacyListed.sessions[0]?.acpSessionId).toBe('zcode-remote-42')
    expect('launches' in testHost.launcher && testHost.launcher.launches).toBe(0)

    // 3. Import Tier B ZCode placeholder and verify zero WAL/SHM sidecars created in ZCode's DB folder.
    const imported = await port.request('sessions.import', {
      agentId: 'zcode',
      acpSessionId: 'zcode-remote-42',
      projectPath: project,
    })
    expect((await readdir(path.dirname(dbFile))).sort()).toEqual(['db.sqlite'])
    expect(imported.acpSessionId).toBe('zcode-remote-42')
    expect(imported.importInfo).toMatchObject({
      tier: 'resumable',
      sourceHarness: 'zcode',
      historyInOriginalTool: true,
    })

    // 4. Opening the imported Tier B session displays the seeded placeholder notice without spawning ZCode.
    const snap = await port.open(imported.id)
    expect(snap.entries.some((e) => e.kind === 'notice' && e.cause === 'imported_resumable')).toBe(
      true,
    )
    expect(snap.session.importInfo?.historyInOriginalTool).toBe(true)
    expect(resumeCalls).toHaveLength(0)

    // 5. Sending the next message resumes seamlessly in place via `--resume zcode-remote-42`.
    await port.request('sessions.prompt', {
      sessionId: imported.id,
      content: [{ type: 'text', text: 'Continue where we left off' }],
    })
    await port.untilStatus(imported.id, 'ready')
    expect(resumeCalls).toHaveLength(1)
    expect(resumeCalls[0]?.sessionId).toBe('zcode-remote-42')
    expect(resumeCalls[0]?.options?.importedRemoteSessionId).toBe('zcode-remote-42')
    expect(promptCalls).toEqual([{ sessionId: 'zcode-remote-42' }])
  })

  it('supports Tier C replica + switch-agent continuation, batch import with overrideCwd + autoAddProject, unregistered configDir registration, and strictly ephemeral preview', async () => {
    const testHost = await startTestHost({ fakeAs: ['claude-code'] })
    hosts.push(testHost)
    const port = testHost.connect()
    const home = await realpath(testHost.dir)
    const project = testHost.project
    const claudeDir = path.join(home, '.claude')

    const previewSecret = 'EPHEMERAL_PREVIEW_SENTINEL_987654321'
    await seedClaudeSession(
      claudeDir,
      'preview-slug',
      'claude-prev-1',
      project,
      `Explain ${previewSecret}`,
      `Reply mentioning ${previewSecret}`,
    )

    // 1. Strictly ephemeral on-demand preview: returns content, persists/logs NOTHING.
    const preview = await port.request('sessions.previewImportable', {
      harnessId: 'claude-code',
      agentId: 'claude-code',
      configDir: claudeDir,
      nativeSessionId: 'claude-prev-1',
    })
    expect(preview.firstPrompt).toContain(previewSecret)
    expect(preview.latestReply).toContain(previewSecret)
    expect(preview.turnCount).toBe(1)
    expect(await fileContains(home, previewSecret)).toBe(false)

    // 2. Tier C switch-agent continuation: import Claude session and continue with fake-agent.
    const switched = await port.request('sessions.import', {
      agentId: 'claude-code',
      acpSessionId: 'claude-prev-1',
      projectPath: project,
      continueWithAgentId: 'fake-agent',
    })
    expect(switched.agentId).toBe('fake-agent')
    expect(switched.acpSessionId).toBeNull()
    expect(switched.importInfo).toMatchObject({
      tier: 'replica',
      sourceHarness: 'claude-code',
      sourceSessionId: 'claude-prev-1',
    })
    const switchedSnap = await port.open(switched.id)
    expect(
      switchedSnap.entries.some((e) => e.kind === 'notice' && e.cause === 'imported_replica'),
    ).toBe(true)
    expect(switchedSnap.entries.some((e) => e.kind === 'takeover')).toBe(true)
    expect(switchedSnap.entries.some((e) => e.kind === 'user')).toBe(true)

    // Sending a prompt on the Tier C replica runs on fake-agent with carried context cleanly.
    await port.request('sessions.prompt', {
      sessionId: switched.id,
      content: [{ type: 'text', text: 'Next step with fake-agent' }],
    })
    await port.untilStatus(switched.id, 'ready')
    expect(port.entries(switched.id).some((e) => e.kind === 'agent')).toBe(true)

    // 3. Batch import: missing cwd returns cwd_missing + needsOverrideCwd; retry with overrideCwd + autoAddProject succeeds.
    const missingCwd = path.join(home, 'deleted-repo-xyz')
    const newProjectDir = path.join(home, 'auto-added-project')
    await mkdir(newProjectDir, { recursive: true })
    const realNewProject = await realpath(newProjectDir)

    await seedClaudeSession(
      claudeDir,
      'gone-slug',
      'claude-gone-1',
      missingCwd,
      'Old repo prompt',
      'Old repo answer',
    )
    await seedClaudeSession(
      claudeDir,
      'fresh-slug',
      'claude-fresh-2',
      realNewProject,
      'Fresh repo prompt',
      'Fresh repo answer',
    )

    const batch = await port.request('sessions.importBatch', {
      autoAddProject: true,
      concurrency: 4,
      items: [
        { agentId: 'claude-code', acpSessionId: 'claude-gone-1', clientKey: 'gone' },
        { agentId: 'claude-code', acpSessionId: 'claude-fresh-2', clientKey: 'fresh' },
        {
          agentId: 'fake-agent',
          acpSessionId: 'bundle-ext-3',
          projectPath: realNewProject,
          tier: 'replica',
          replica: {
            title: 'Standard bundle import',
            turns: [
              { role: 'user', text: 'Imported from bundle' },
              { role: 'assistant', text: 'Ready to continue.' },
            ],
          },
          clientKey: 'bundle',
        },
      ],
    })
    expect(batch.importedCount).toBe(2)
    expect(batch.failedCount).toBe(1)
    expect(batch.results[0]).toMatchObject({
      clientKey: 'gone',
      ok: false,
      error: { code: 'cwd_missing', needsOverrideCwd: true, missingCwd },
    })
    expect(batch.results[1]).toMatchObject({ clientKey: 'fresh', ok: true, tier: 'native' })
    expect(batch.results[2]).toMatchObject({ clientKey: 'bundle', ok: true, tier: 'replica' })
    expect(batch.addedProjects).toContain(realNewProject)

    // Retry missing-cwd item with overrideCwd succeeds as Tier C replica.
    const retry = await port.request('sessions.importBatch', {
      items: [
        {
          agentId: 'claude-code',
          acpSessionId: 'claude-gone-1',
          overrideCwd: realNewProject,
          tier: 'replica',
        },
      ],
    })
    expect(retry.importedCount).toBe(1)
    expect(retry.results[0]?.session?.projectPath).toBe(realNewProject)

    // 4. Unregistered isolated config directory detection, safe continuation & idempotent registration without reading/copying credentials.
    const isolatedDir = path.join(home, '.claude-work')
    await mkdir(isolatedDir, { recursive: true })
    const credFile = path.join(isolatedDir, '.credentials.json')
    const credSentinel = '{"accessToken":"NEVER_COPY_OR_READ_TOKEN"}'
    await writeFile(credFile, credSentinel, 'utf8')
    await seedClaudeSession(
      isolatedDir,
      'work-slug',
      'claude-work-1',
      project,
      'Work profile task',
      'Work profile reply',
    )

    const withIsolated = await port.request('sessions.discoverImportable', {
      harnessIds: ['claude-code'],
    })
    expect(
      withIsolated.unregisteredConfigDirs.some(
        (d) =>
          d.canonicalConfigDir === isolatedDir && d.harnessId === 'claude-code' && d.canRegister,
      ),
    ).toBe(true)

    // Native import before registration is blocked with unregistered_config_dir.
    const blocked = await port.request('sessions.importBatch', {
      items: [
        {
          harnessId: 'claude-code',
          configDir: isolatedDir,
          acpSessionId: 'claude-work-1',
          projectPath: project,
        },
      ],
    })
    expect(blocked.results[0]?.ok).toBe(false)
    expect(blocked.results[0]?.error?.code).toBe('unregistered_config_dir')

    // Tier C switch-agent continuation from an unregistered configDir works immediately.
    const replicaFromUnreg = await port.request('sessions.importBatch', {
      items: [
        {
          harnessId: 'claude-code',
          configDir: isolatedDir,
          acpSessionId: 'claude-work-1',
          projectPath: project,
          continueWithAgentId: 'fake-agent',
        },
      ],
    })
    expect(replicaFromUnreg.importedCount).toBe(1)
    expect(replicaFromUnreg.results[0]?.tier).toBe('replica')

    // Register isolated configDir as an independent Kettu Agent without touching/copying credentials.
    const registered = await port.request('sessions.registerImportConfigDir', {
      harnessId: 'claude-code',
      configDir: isolatedDir,
      name: 'Claude Work',
    })
    expect(registered.alreadyRegistered).toBe(false)
    expect(registered.agentId).toMatch(/^claude-code~/)
    expect(registered.configDir).toBe(isolatedDir)
    expect(await readFile(credFile, 'utf8')).toBe(credSentinel)
    expect(JSON.stringify(registered)).not.toContain('NEVER_COPY_OR_READ_TOKEN')
    expect(JSON.stringify(testHost.sent)).not.toContain('NEVER_COPY_OR_READ_TOKEN')

    // Repeat call is idempotent.
    const again = await port.request('sessions.registerImportConfigDir', {
      harnessId: 'claude-code',
      configDir: isolatedDir,
    })
    expect(again.alreadyRegistered).toBe(true)
    expect(again.agentId).toBe(registered.agentId)
  })

  /** A host whose default and `~/.claude-work` profiles both hold `sessionId`, the latter registered. */
  async function startWithTwoProfiles(sessionId: string) {
    const testHost = await startTestHost({ fakeAs: ['claude-code'] })
    hosts.push(testHost)
    const port = testHost.connect()
    const home = await realpath(testHost.dir)
    const project = testHost.project
    const main = path.join(home, '.claude')
    const work = path.join(home, '.claude-work')
    await seedClaudeSession(main, 'slug', sessionId, project, 'Main question', 'Main answer')
    await seedClaudeSession(work, 'slug', sessionId, project, 'Work question', 'Work answer')
    const { agentId: workAgent } = await port.request('sessions.registerImportConfigDir', {
      harnessId: 'claude-code',
      configDir: work,
      name: 'Work',
    })
    return { testHost, port, home, project, main, work, workAgent }
  }

  it('tells apart sessions with one id in two config directories', async () => {
    const { port, project, main, work, workAgent } = await startWithTwoProfiles('copied-1')
    const fromMain = { agentId: 'claude-code' as const, acpSessionId: 'copied-1', configDir: main }
    const fromWork = { agentId: workAgent, acpSessionId: 'copied-1', configDir: work }

    const nativeMain = await port.request('sessions.import', { ...fromMain, projectPath: project })
    const onlyMain = await port.request('sessions.discoverImportable', {
      harnessIds: ['claude-code'],
    })
    // The host names its default directory unresolved, and macOS has its temp folder behind a link.
    const found = await Promise.all(
      onlyMain.sessions.map(async (s) => [await realpath(s.configDir ?? ''), s.imported] as const),
    )
    expect(new Map(found)).toEqual(
      new Map([
        [main, true],
        [work, false],
      ]),
    )

    const nativeWork = await port.request('sessions.import', { ...fromWork, projectPath: project })
    expect(nativeWork.id).not.toBe(nativeMain.id)
    expect(nativeWork.agentId).toBe(workAgent)

    // The same holds for replicas another agent continues, whichever way the source is named.
    const next = { projectPath: project, continueWithAgentId: 'fake-agent' as const }
    const replicaMain = await port.request('sessions.import', { ...fromMain, ...next })
    const replicaWork = await port.request('sessions.import', { ...fromWork, ...next })
    expect(replicaWork.id).not.toBe(replicaMain.id)
    const unnamed = { agentId: workAgent, acpSessionId: 'copied-1' }
    expect((await port.request('sessions.import', { ...unnamed, ...next })).id).toBe(replicaWork.id)

    // An agent asked to continue another directory's session has the target's own id beside it.
    const crossed = await port.request('sessions.import', {
      ...fromWork,
      projectPath: project,
      continueWithAgentId: 'claude-code',
    })
    expect(crossed.id).not.toBe(nativeMain.id)
    expect(crossed.importInfo).toMatchObject({ tier: 'replica', sourceConfigDir: work })
  })

  it('imports the end of a session too large to read whole, once however often (#10807)', async () => {
    const testHost = await startTestHost({ fakeAs: ['claude-code'] })
    hosts.push(testHost)
    const port = testHost.connect()
    const home = await realpath(testHost.dir)
    const project = path.join(home, 'project')
    await mkdir(project, { recursive: true })
    const startedAt = Date.parse('2026-12-01T10:00:00.000Z')
    const file = await seedClaudeSession(
      path.join(home, '.claude'),
      'large',
      'claude-large-1',
      project,
      'The oldest prompt',
      'The oldest reply',
      startedAt,
    )
    const line = (type: string, content: unknown, model?: string): string =>
      JSON.stringify({
        type,
        sessionId: 'claude-large-1',
        timestamp: '2026-12-02T10:00:00.000Z',
        message: { role: type, content, ...(model ? { model } : {}) },
      })
    const result = line('user', [
      { type: 'tool_result', tool_use_id: 'cut-off', content: 'x'.repeat(1024 * 1024) },
    ])
    await writeFile(
      file,
      [
        '',
        ...Array.from({ length: 17 }, () => result),
        line('user', 'The newest prompt'),
        line('assistant', [{ type: 'text', text: 'The newest reply' }], 'claude-sonnet-4-6'),
      ].join('\n'),
      { flag: 'a' },
    )
    const params = {
      agentId: 'claude-code',
      acpSessionId: 'claude-large-1',
      projectPath: project,
      continueWithAgentId: 'fake-agent',
    } as const
    const imported = await port.request('sessions.import', params)
    expect(imported).toMatchObject({
      title: 'The oldest prompt',
      projectPath: project,
      createdAt: startedAt - 5_000,
      importInfo: { tier: 'replica' },
    })
    const shown = async (id: string): Promise<string[]> =>
      (await port.open(id)).entries.flatMap((entry) =>
        entry.kind === 'notice'
          ? [entry.title]
          : entry.kind === 'user'
            ? entry.content.flatMap((block) => (block.type === 'text' ? [block.text] : []))
            : entry.kind === 'agent'
              ? [entry.markdown]
              : [],
      )
    const newest = [
      expect.any(String),
      'Earlier content was not imported',
      'The newest prompt',
      'The newest reply',
    ]
    expect(await shown(imported.id)).toEqual(newest)

    // Bringing it again leaves the one there is; only after that one is deleted is it read anew.
    expect((await port.request('sessions.import', params)).id).toBe(imported.id)
    await port.request('sessions.delete', { sessionId: imported.id })
    const again = await port.request('sessions.import', params)
    expect(await shown(again.id)).toEqual(newest)
    const listed = await port.request('sessions.list', {})
    expect(listed.map((session) => session.id)).toEqual([again.id])
  })

  it('imports natively when the agent to continue with is the one that owns the config directory', async () => {
    const { port, project, main, work, workAgent } = await startWithTwoProfiles('own-1')
    for (const [agentId, configDir] of [
      ['claude-code', `${main}/`],
      [workAgent, work],
    ] as const) {
      const imported = await port.request('sessions.import', {
        agentId,
        continueWithAgentId: agentId,
        configDir,
        acpSessionId: 'own-1',
        projectPath: project,
      })
      expect(imported).toMatchObject({ agentId, acpSessionId: 'own-1' })
      expect(imported.importInfo?.tier).toBe('native')
    }
  })

  it('finds imports recorded without a config directory again in the default one only', async () => {
    const userDataPath = await mkdtemp(path.join(tmpdir(), 'kettu-import-legacy-'))
    const first = await startTestHost({ fakeAs: ['claude-code'], userDataPath })
    hosts.push(first)
    const project = first.project
    const home = await realpath(first.dir)
    const main = path.join(home, '.claude')
    const work = path.join(home, '.claude-work')
    await seedClaudeSession(main, 'slug', 'old-1', project, 'Main question', 'Main answer')
    await seedClaudeSession(work, 'slug', 'old-1', project, 'Work question', 'Work answer')
    const source = { agentId: 'claude-code' as const, acpSessionId: 'old-1', projectPath: project }
    const next = { ...source, continueWithAgentId: 'fake-agent' as const }
    const firstPort = first.connect()
    const native = await firstPort.request('sessions.import', source)
    const replica = await firstPort.request('sessions.import', next)
    await first.stop()

    const file = path.join(userDataPath, 'state', 'sessions.json')
    const stored = JSON.parse(await readFile(file, 'utf8')) as {
      sessions: { importInfo?: { sourceConfigDir?: string } }[]
    }
    expect(stored.sessions).toHaveLength(2)
    for (const record of stored.sessions) delete record.importInfo?.sourceConfigDir
    await writeFile(file, JSON.stringify(stored), 'utf8')

    const second = await startTestHost({ fakeAs: ['claude-code'], userDataPath })
    hosts.push(second)
    const port = second.connect()
    for (const configDir of [undefined, main]) {
      const dir = configDir ? { configDir } : {}
      expect((await port.request('sessions.import', { ...source, ...dir })).id).toBe(native.id)
      expect((await port.request('sessions.import', { ...next, ...dir })).id).toBe(replica.id)
    }
    const other = await port.request('sessions.import', { ...next, configDir: work })
    expect([native.id, replica.id]).not.toContain(other.id)
    await second.stop()
    await rm(userDataPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('refuses to register a config directory discovery does not find (#8692)', async () => {
    const testHost = await startTestHost({ fakeAs: ['claude-code'] })
    hosts.push(testHost)
    const port = testHost.connect()
    const home = await realpath(testHost.dir)

    // Laid out as a config directory, but nowhere discovery looks.
    const undiscovered = path.join(home, 'documents', 'notes')
    await seedClaudeSession(undiscovered, 'slug', 'other-1', testHost.project, 'Hi', 'Hello')
    const link = path.join(home, 'documents', '.claude-link')
    await symlink(undiscovered, link, 'junction')
    // Where discovery looks, but without any sessions.
    const empty = path.join(home, '.claude-empty')
    await mkdir(empty, { recursive: true })

    for (const configDir of [undiscovered, link, empty, home]) {
      await expect(
        port.request('sessions.registerImportConfigDir', { harnessId: 'claude-code', configDir }),
      ).rejects.toMatchObject({ code: 'restricted' })
    }
    const calls = testHost.sent.filter(
      (message) => message.type === 'host:settings-call' && message.call.kind === 'addAgent',
    )
    expect(calls).toEqual([])

    // Nor does an import read one, while a preview finds nothing there.
    const source = {
      agentId: 'claude-code' as const,
      acpSessionId: 'other-1',
      projectPath: testHost.project,
      continueWithAgentId: 'fake-agent' as const,
    }
    await expect(
      port.request('sessions.import', { ...source, configDir: undiscovered }),
    ).rejects.toMatchObject({ code: 'restricted' })
    await expect(
      port.request('sessions.previewImportable', {
        harnessId: 'claude-code',
        configDir: undiscovered,
        nativeSessionId: 'other-1',
      }),
    ).rejects.toMatchObject({ code: 'not_found' })
  })

  it("imports from the default agent's directory without naming it", async () => {
    const testHost = await startTestHost({ fakeAs: ['claude-code'] })
    hosts.push(testHost)
    const port = testHost.connect()
    const main = path.join(await realpath(testHost.dir), '.claude')
    await seedClaudeSession(main, 'slug', 'default-1', testHost.project, 'Hi', 'Hello')
    const source = {
      agentId: 'claude-code' as const,
      acpSessionId: 'default-1',
      projectPath: testHost.project,
    }

    const native = await port.request('sessions.import', source)
    expect(native).toMatchObject({ agentId: 'claude-code', acpSessionId: 'default-1' })
    const replica = await port.request('sessions.import', {
      ...source,
      continueWithAgentId: 'fake-agent',
    })
    expect(replica.importInfo).toMatchObject({ tier: 'replica', sourceConfigDir: main })
    const entries = (await port.open(replica.id)).entries
    expect(entries.some((entry) => entry.kind === 'user')).toBe(true)
  })

  it('imports into No project, each session in a scratch folder of its own (#8907)', async () => {
    const testHost = await startTestHost({ fakeAs: ['claude-code', 'codex'] })
    hosts.push(testHost)
    const port = testHost.connect()
    const home = await realpath(testHost.dir)
    const { mainRepo, worktree } = await makeLinkedExternalWorktree(home)
    const claudeDir = path.join(home, '.claude')
    await seedClaudeSession(claudeDir, 'slug', 'in-worktree', worktree, 'Fix it', 'Fixed.')
    await seedClaudeSession(claudeDir, 'slug', 'in-project', mainRepo, 'Ask', 'Answer.')
    const rollouts = path.join(home, '.codex', 'sessions', '2026', '12', '20')
    const threadId = '019b0000-0000-7000-8000-000000000001'
    await mkdir(rollouts, { recursive: true })
    await writeFile(
      path.join(rollouts, `rollout-2026-12-20T10-00-00-${threadId}.jsonl`),
      [
        { type: 'session_meta', payload: { id: threadId, cwd: mainRepo } },
        { type: 'event_msg', payload: { type: 'user_message', message: 'Hi Codex' } },
      ]
        .map((line) => JSON.stringify({ timestamp: '2026-12-20T10:00:00Z', ...line }))
        .join('\n'),
      'utf8',
    )
    const inProject = await port.request('sessions.import', {
      agentId: 'claude-code',
      acpSessionId: 'in-project',
      projectPath: mainRepo,
    })
    const projects = await port.request('projects.list', undefined)

    const batch = await port.request('sessions.importBatch', {
      items: [
        { agentId: 'claude-code', acpSessionId: 'in-worktree', projectPath: null, tier: 'native' },
        { agentId: 'codex', acpSessionId: threadId, projectPath: null, tier: 'native' },
        { agentId: 'claude-code', acpSessionId: 'in-project', projectPath: null },
      ],
      autoAddProject: true,
    })
    expect(batch).toMatchObject({ importedCount: 3, failedCount: 0, addedProjects: [] })
    const [fromWorktree, fromCodex, known] = batch.results.map((result) => result.session!)

    // Claude Code finds a session only from its own folder, so its history is copied instead.
    expect(fromWorktree).toMatchObject({ scratch: true, importInfo: { tier: 'replica' } })
    expect(fromWorktree!.worktree ?? null).toBeNull()
    expect((await port.open(fromWorktree!.id)).entries.some((e) => e.kind === 'user')).toBe(true)
    expect(fromCodex).toMatchObject({
      scratch: true,
      acpSessionId: threadId,
      importInfo: { tier: 'native' },
    })
    expect(fromCodex!.projectPath).not.toBe(fromWorktree!.projectPath)

    // One that is in Kettu already stays where it is, and no empty scratch folder is left behind.
    expect(known).toMatchObject({ id: inProject.id, projectPath: mainRepo, scratch: false })
    const folders = await readdir(path.dirname(fromCodex!.projectPath))
    expect(folders.sort()).toEqual(
      [fromWorktree!, fromCodex!].map((s) => path.basename(s.projectPath)).sort(),
    )
    expect(await port.request('projects.list', undefined)).toEqual(projects)
  })

  it('imports and continues compressed Codex sessions, but no too large or damaged one (#10105)', async () => {
    const testHost = await startTestHost({ fakeAs: ['codex'] })
    hosts.push(testHost)
    const port = testHost.connect()
    const home = await realpath(testHost.dir)
    const rollouts = path.join(home, '.codex', 'sessions', '2026', '12', '20')
    await mkdir(rollouts, { recursive: true })
    const idOf = (n: number): string => `019b0000-0000-7000-8000-00000000000${n}`
    const history = (n: number): Buffer =>
      zstdCompressSync(
        [
          { type: 'session_meta', payload: { id: idOf(n), cwd: testHost.project } },
          { type: 'event_msg', payload: { type: 'user_message', message: 'Hi Codex' } },
          { type: 'event_msg', payload: { type: 'agent_message', message: 'Hi there' } },
          { type: 'response_item', payload: { output: 'x '.repeat(200_000) } },
        ]
          .map((line) => `${JSON.stringify({ timestamp: '2026-12-20T10:00:00Z', ...line })}\n`)
          .join(''),
      )
    const damaged = history(2)
    damaged.fill(0xff, damaged.length - 12, damaged.length - 6)
    // Seventeen frames of 64 MB, in kilobytes.
    const bomb = zstdCompressSync(Buffer.alloc(64 * 1024 * 1024))
    const huge = Buffer.concat([history(3), ...Array.from({ length: 17 }, () => bomb)])
    for (const [n, bytes] of [history(1), damaged, huge].entries()) {
      await writeFile(
        path.join(rollouts, `rollout-2026-12-20T10-00-00-${idOf(n + 1)}.jsonl.zst`),
        bytes,
      )
    }
    const files = await readdir(rollouts)

    const source = { agentId: 'codex' as const, projectPath: testHost.project }
    const native = await port.request('sessions.import', { ...source, acpSessionId: idOf(1) })
    expect(native).toMatchObject({ acpSessionId: idOf(1), importInfo: { tier: 'native' } })
    // Codex opens the compressed history itself; Kettu only names the session.
    await port.open(native.id)
    const next = { ...source, continueWithAgentId: 'fake-agent' as const }
    const copy = await port.request('sessions.import', { ...next, acpSessionId: idOf(1) })
    const texts = (await port.open(copy.id)).entries.map((entry) =>
      entry.kind === 'agent' ? entry.markdown : entry.kind,
    )
    expect(texts).toContain('Hi there')

    const { importedCount, results } = await port.request('sessions.importBatch', {
      items: [
        { ...next, acpSessionId: idOf(2) },
        { ...source, acpSessionId: idOf(3) },
        { ...next, acpSessionId: idOf(3) },
      ],
    })
    expect(importedCount).toBe(0)
    expect(results.map((result) => result.error?.code)).toEqual([
      'internal',
      'invalid_params',
      'invalid_params',
    ])
    expect(await readdir(rollouts)).toEqual(files)
  }, 60_000)

  it('takes the folder of an Antigravity session from its index, else No project (#8908)', async () => {
    const testHost = await startTestHost({ fakeAs: ['antigravity'] })
    hosts.push(testHost)
    const port = testHost.connect()
    const home = await realpath(testHost.dir)
    const project = path.join(home, '我的 项目 100%')
    await mkdir(project)
    const store = path.join(home, '.gemini', 'antigravity')
    const listed = '11111111-1111-4111-8111-111111111111'
    const loose = '22222222-2222-4222-8222-222222222222'
    for (const id of [listed, loose]) {
      const logs = path.join(store, 'brain', id, '.system_generated', 'logs')
      await mkdir(logs, { recursive: true })
      await writeFile(
        path.join(logs, 'transcript.jsonl'),
        JSON.stringify({ role: 'user', content: 'Hello', timestamp: '2026-12-20T10:00:00Z' }),
        'utf8',
      )
    }
    const db = new DatabaseSync(path.join(store, 'conversation_summaries.db'))
    db.exec(
      'CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT)',
    )
    const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?)')
    insert.run(listed, JSON.stringify([pathToFileURL(project).href]))
    insert.run(loose, '[]')
    db.close()

    const found = await port.request('sessions.discoverImportable', {
      harnessIds: ['antigravity'],
      includeProtocol: false,
    })
    const folderOf = (id: string): string | null | undefined =>
      found.sessions.find((session) => session.acpSessionId === id)?.attributedProjectPath
    expect(folderOf(listed)).toBe(project)
    expect(folderOf(loose)).toBeNull()
    expect(found.projects.map((item) => item.path)).toEqual([project])

    const imported = await port.request('sessions.import', {
      agentId: 'antigravity',
      acpSessionId: loose,
    })
    expect(imported).toMatchObject({ scratch: true, importInfo: { tier: 'native' } })
  })

  it('leaves an import the app quit during whole or to be made again, never twice (#9815)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-import-quit-'))
    try {
      const project = path.join(dir, 'project')
      await mkdir(project)
      const ids = Array.from({ length: 4 }, (_, n) => `quit-${n}`)
      for (const id of ids) {
        await seedClaudeSession(path.join(dir, '.claude'), 'quit', id, project, `Ask ${id}`, 'Yes')
      }
      const items = ids.map((id, n) => ({
        agentId: 'claude-code' as const,
        acpSessionId: id,
        // Two that Kettu copies, and two whose own session it goes on with.
        ...(n % 2 ? { continueWithAgentId: 'fake-agent' as const } : {}),
      }))
      const start = async (): Promise<TestHost> => {
        const host = await startTestHost({
          fakeAs: ['claude-code'],
          userDataPath: dir,
          projectDir: project,
        })
        hosts.push(host)
        return host
      }
      for (const wait of [0, 5, 25]) {
        const host = await start()
        void host
          .connect()
          .request('sessions.importBatch', { items })
          .catch(() => undefined)
        await new Promise((resolve) => setTimeout(resolve, wait))
        await host.stop()
      }

      const port = (await start()).connect()
      const again = await port.request('sessions.importBatch', { items })
      expect(again.importedCount).toBe(4)
      const list = await port.request('sessions.list', {})
      expect(list).toHaveLength(4)
      for (const n of [1, 3]) {
        const { entries } = await port.open(again.results[n]!.session!.id)
        expect(entries.some((e) => e.kind === 'agent' && e.markdown === 'Yes')).toBe(true)
      }
    } finally {
      while (hosts.length > 0) await hosts.pop()!.stop()
      // A copy the stop cut off may still write its last file.
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  }, 60_000)
})
