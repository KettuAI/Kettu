import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MigrationPlanV1 } from '@shared/migration-contract'
import type { HostSettings } from '@shared/settings'
import type { AgentConnection } from '../connection'
import type { HostedDriver } from '../driver'
import { MIGRATOR_SIGNED_NAME } from '../migration/migrator-runner'
import { startTestHost, type TestHost } from '../testing/harness'

const hosts: TestHost[] = []

afterEach(async () => {
  while (hosts.length > 0) {
    await hosts.pop()!.stop()
  }
})

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

const fetch404 = (async () => new Response('', { status: 404 })) as typeof globalThis.fetch

const FAKE_ANTHROPIC_KEY = ['sk', 'ant', 'api03', '1234567890abcdefghijklmnop'].join('-')

describe('External tool migration integration (#3451)', () => {
  it('says it cannot migrate without a key, and still reads an offline folder (#9866)', async () => {
    const host = await startTestHost({ migratorKeys: [], migratorFetch: fetch404 })
    hosts.push(host)
    const botDir = path.join(host.dir, 'exported-bot')
    await mkdir(botDir, { recursive: true })
    await writeFile(path.join(botDir, 'ROLE.md'), '# Triage\nSort new issues.\n', 'utf8')
    const port = host.connect()

    expect((await port.request('migration.detect', undefined)).canMigrate).toBe(false)
    await expect(
      port.request('migration.scan', { scanId: 'none-1', source: 'paseo' }),
    ).rejects.toMatchObject({ code: 'unavailable' })
    const offline = await port.request('migration.inspectOffline', {
      scanId: 'none-2',
      targetPath: botDir,
    })
    expect(offline.summary.botsTotal).toBe(1)
  })

  it('detects workbenches, verifies & runs on-demand migrator, applies idempotently, and clears cache', async () => {
    const migratorScript = `
const args = process.argv.slice(2);
const homeIdx = args.indexOf('--home-dir');
const homeDir = homeIdx >= 0 ? args[homeIdx + 1] : process.env.HOME;
const projectPath = homeDir + '/code/sample-repo';
const worktreePath = homeDir + '/orca/workspaces/sample-wt';
const plan = {
  schemaVersion: 1,
  migratorVersion: '0.1.0',
  generatedAt: '2026-12-21T12:00:00.000Z',
  sources: [{ source: 'orca', label: 'Orca', detected: true, inspectedPaths: [homeDir + '/.orca/bots'], foundPaths: [homeDir + '/.orca/bots'] }],
  projects: [{ id: 'p1', source: 'orca', name: 'sample-repo', path: projectPath, worktreePaths: [worktreePath] }],
  sessions: [{
    dedupeKey: 'claude-code\\u0000\\u0000orca-sess-1',
    source: 'orca',
    harnessId: 'claude-code',
    canonicalConfigDir: null,
    nativeSessionId: 'orca-sess-1',
    title: 'Investigate caching',
    cwd: worktreePath,
    projectRoot: projectPath,
    externalWorktree: true,
    tier: 'C',
    transcript: [
      { role: 'user', text: 'Check prompt cache' },
      { role: 'assistant', text: 'Cache headers look clean.' }
    ]
  }],
  bots: [{
    id: 'b1',
    source: 'orca',
    name: 'Triage Bot',
    handle: 'triage-bot',
    roleMarkdown: '# Triage Bot\\nLabel issues carefully.',
    memories: [
      { filename: 'MEMORY.md', content: 'Prefer dev branch for PRs.' },
      { filename: 'memory/leaked.md', content: 'Token: ${FAKE_ANTHROPIC_KEY}' }
    ],
    skillRefs: ['triage'],
    routines: [{ name: 'Hourly check', schedule: '0 * * * *', prompt: 'Check inbox', enabled: false }],
    sourcePath: homeDir + '/.orca/bots/triage'
  }],
  repoInitScripts: [{
    source: 'orca',
    projectPath,
    filename: 'orca.yaml',
    filePath: projectPath + '/orca.yaml',
    preview: 'pnpm install --frozen-lockfile',
    defaultSelected: false
  }],
  skipped: [{ source: 'orca', category: 'auth-home', label: 'codex-accounts', reason: 'Auth home excluded' }],
  warnings: []
};
process.stdout.write(JSON.stringify(plan));
`

    const manifest = JSON.stringify({
      schemaVersion: 1,
      version: '0.1.0',
      minNodeVersion: '22.5.0',
      generatedAt: '2026-12-21T12:00:00.000Z',
      sources: ['orca', 't3', 'paseo'],
      bundle: {
        filename: 'kettu-migrate.mjs',
        sizeBytes: Buffer.byteLength(migratorScript, 'utf8'),
        sha256: sha256(migratorScript),
      },
    })

    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const signature = `${sign(
      null,
      Buffer.from(`${MIGRATOR_SIGNED_NAME}\n${manifest}`),
      privateKey,
    ).toString('base64')}\n`
    const key = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('base64')

    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith('/manifest.json.sig')) return new Response(signature, { status: 200 })
      if (url.endsWith('/manifest.json')) return new Response(manifest, { status: 200 })
      if (url.endsWith('/kettu-migrate.mjs')) return new Response(migratorScript, { status: 200 })
      return new Response('not found', { status: 404 })
    }) as typeof globalThis.fetch

    const host = await startTestHost({
      fakeAs: ['claude-code'],
      migratorReleaseBaseUrl: 'https://migrate.test/releases',
      migratorKeys: [key],
      migratorFetch: mockFetch,
    })
    hosts.push(host)

    // Seed directories inside host's isolated temp homeDir
    const homeDir = host.dir
    const projectDir = path.join(homeDir, 'code', 'sample-repo')
    const worktreeDir = path.join(homeDir, 'orca', 'workspaces', 'sample-wt')
    await mkdir(path.join(homeDir, '.orca', 'bots'), { recursive: true })
    await mkdir(projectDir, { recursive: true })
    await mkdir(worktreeDir, { recursive: true })

    const port = host.connect()

    // 1. Millisecond directory detection (no migrator downloaded yet)
    const detected = await port.request('migration.detect', undefined)
    expect(detected.sources.find((s) => s.source === 'orca')?.detected).toBe(true)
    expect(detected.sources.find((s) => s.source === 'paseo')?.detected).toBe(false)
    expect(detected.cache.cached).toBe(false)
    expect(detected.canMigrate).toBe(true)

    // 2. On-demand scan: downloads, SHA-256 verifies, runs in isolated Node child process
    const preview = await port.request('migration.scan', { scanId: 'int-1', source: 'orca' })
    expect(preview.migrator?.verified).toBe(true)
    expect(preview.migrator?.version).toBe('0.1.0')
    expect(preview.summary.projectsTotal).toBe(1)
    expect(preview.summary.sessionsTotal).toBe(1)
    expect(preview.summary.botsTotal).toBe(1)
    expect(preview.summary.botMemoriesCount).toBe(1) // secret memory already sanitized
    expect(preview.summary.skippedCount).toBeGreaterThanOrEqual(2)
    expect(
      port.events.filter((ev) => ev.type === 'migration.progress').length,
    ).toBeGreaterThanOrEqual(3)

    // Cache is now populated and SHA-256 verified
    const cached = await port.request('migration.cacheStatus', undefined)
    expect(cached.cached).toBe(true)
    expect(cached.verified).toBe(true)

    // 3. Apply migration (projects + sessions + bots, init scripts opt-in = true to verify config-only save)
    const receipt = await port.request('migration.apply', {
      plan: preview.plan,
      options: {
        importProjects: true,
        importSessions: true,
        importBots: true,
        importRepoInitScripts: true,
        clearCacheAfter: true,
      },
    })

    expect(receipt.projectsAdded).toBe(1)
    expect(receipt.sessionsImported).toBe(1)
    expect(receipt.botsCreated).toBe(1)
    expect(receipt.botMemoriesImported).toBe(1)
    expect(receipt.botRoutinesCreatedPaused).toBe(1)
    expect(receipt.repoInitScriptsSaved).toBe(1)
    expect(receipt.cacheCleared).toBe(true)

    // Verify cache was automatically cleared
    expect((await port.request('migration.cacheStatus', undefined)).cached).toBe(false)

    // Verify persisted state: project with saved script, externalWorktree session, standalone Bot (grants=[]), paused routine
    const projects = await port.request('projects.list', undefined)
    const realProjectDir = await realpath(projectDir)
    const addedProject = projects.find((p) => p.path === realProjectDir)
    expect(addedProject?.scripts?.some((s) => s.command === 'pnpm install --frozen-lockfile')).toBe(
      true,
    )

    const sessions = await port.request('sessions.list', {})
    const migratedSession = sessions.find((s) => s.title === 'Investigate caching')
    expect(migratedSession?.importInfo?.externalWorktree).toBe(true)

    const botsList = await port.request('bots.list', undefined)
    const migratedBot = botsList.bots.find((b) => b.handle === 'triage-bot')
    expect(migratedBot).toBeDefined()
    expect(migratedBot?.grants).toEqual([])

    const routines = await port.request('routines.list', undefined)
    const botRoutine = routines.routines.find((r) => r.botId === migratedBot?.id)
    expect(botRoutine?.enabled).toBe(false)

    // 4. Re-applying is idempotent for projects & sessions and creates a separate standalone Bot (never overwrites)
    const second = await port.request('migration.apply', {
      plan: preview.plan,
      options: {
        importProjects: true,
        importSessions: true,
        importBots: true,
        importRepoInitScripts: true,
        clearCacheAfter: false,
      },
    })
    expect(second.projectsAdded).toBe(0)
    expect(second.projectsSkipped).toBe(1)
    expect(second.sessionsImported).toBe(0)
    expect(second.sessionsSkipped).toBe(1)
    expect(second.botsCreated).toBe(1)
    const botsAfterSecond = await port.request('bots.list', undefined)
    expect(botsAfterSecond.bots.some((b) => b.handle === 'triage-bot-2')).toBe(true)

    // 5. Offline folder inspection
    const offlineDir = path.join(homeDir, 'offline-migration')
    await mkdir(offlineDir, { recursive: true })
    await writeFile(
      path.join(offlineDir, 'kettu-migration.json'),
      JSON.stringify(preview.plan),
      'utf8',
    )
    const offlinePreview = await port.request('migration.inspectOffline', {
      scanId: 'off-1',
      targetPath: offlineDir,
    })
    expect(offlinePreview.sourceKind).toBe('offline')
    expect(offlinePreview.summary.projectsAlreadyAdded).toBe(1)
    expect(offlinePreview.summary.sessionsAlreadyImported).toBe(1)
  })

  it('keeps the same session of two folders apart and imports nothing twice', async () => {
    const host = await startTestHost({ fakeAs: ['claude-code', 'codex'] })
    hosts.push(host)
    const home = await realpath(host.dir)
    const project = path.join(home, 'app')
    const lost = path.join(home, '.claude-lost')
    const unknown = path.join(home, 'elsewhere', 'profile')
    await mkdir(project, { recursive: true })
    // A profile copied to another folder keeps its session ids.
    const nativeSessionId = '7f0f2c1e-0000-4000-8000-000000000001'
    for (const [folder, prompt] of [
      [path.join(home, '.claude'), 'Default prompt'],
      [lost, 'Isolated prompt'],
      [unknown, 'Unlisted prompt'],
    ] as const) {
      const transcripts = path.join(folder, 'projects', 'app')
      await mkdir(transcripts, { recursive: true })
      const line = (type: string, text: string) =>
        JSON.stringify({
          type,
          uuid: `${type}-1`,
          sessionId: nativeSessionId,
          cwd: project,
          timestamp: '2026-12-01T00:00:00.000Z',
          message: { role: type, content: text },
        })
      await writeFile(
        path.join(transcripts, `${nativeSessionId}.jsonl`),
        `${line('user', prompt)}\n${line('assistant', 'Done')}\n`,
      )
    }
    const session = (
      title: string,
      fields: Partial<MigrationPlanV1['sessions'][number]>,
    ): MigrationPlanV1['sessions'][number] => ({
      source: 'orca',
      cwd: project,
      projectRoot: project,
      externalWorktree: false,
      tier: 'A',
      harnessId: 'claude-code',
      canonicalConfigDir: null,
      nativeSessionId,
      title,
      dedupeKey: title,
      ...fields,
    })
    const plan: MigrationPlanV1 = {
      schemaVersion: 1,
      migratorVersion: '0.1.0',
      generatedAt: '2026-12-21T12:00:00.000Z',
      sources: [],
      projects: [],
      sessions: [
        session('Default', {}),
        session('Default without id', {
          nativeSessionId: null,
          tier: 'C',
          transcript: [{ role: 'user', text: 'Hi' }],
        }),
        session('Isolated', { canonicalConfigDir: lost }),
        session('Unlisted', { canonicalConfigDir: unknown }),
        session('Unknown harness', {
          harnessId: 'some-new-tool',
          nativeSessionId: 'abc',
          tier: 'C',
          transcript: [{ role: 'user', text: 'Hi' }],
        }),
      ],
      bots: [],
      repoInitScripts: [],
      skipped: [],
      warnings: [],
    }
    const port = host.connect()
    const apply = () =>
      port.request('migration.apply', {
        plan,
        options: {
          importProjects: true,
          importSessions: true,
          importBots: false,
          importRepoInitScripts: false,
        },
      })

    const first = await apply()
    expect(first).toMatchObject({
      sessionsImported: 4,
      sessionsNativeImported: 1,
      sessionsReplicaImported: 3,
      sessionsFailed: 1,
    })
    // The host reads no folder it does not find by itself; that one session is reported.
    expect(first.errors).toEqual([expect.stringContaining(unknown)])
    const listed = await port.request('sessions.list', {})
    const native = listed.find((item) => item.importInfo?.tier === 'native')
    expect(native?.agentId).toBe('claude-code')
    const isolated = listed.find((item) => item.title === 'Isolated')
    expect(isolated?.importInfo).toMatchObject({ tier: 'replica', sourceConfigDir: lost })
    const opened = JSON.stringify(await port.request('sessions.open', { sessionId: isolated!.id }))
    expect(opened).toContain('Isolated prompt')

    const again = { sessionsImported: 0, sessionsSkipped: 4, sessionsFailed: 1 }
    expect(await apply()).toMatchObject(again)
    const { settings } = host.host as unknown as { settings: HostSettings }
    await host.host.updateSettings({ ...settings, defaultAgent: 'codex' })
    expect(await apply()).toMatchObject(again)
    expect(await port.request('sessions.list', {})).toHaveLength(listed.length)
  })

  it('rejects internal Codex rollouts without spawning Codex and caches listSessions across missing batch items (#13927)', async () => {
    const listSessionsCalls: Array<{ cwd: string | null; cursor: string | null }> = []
    const codexDriver: HostedDriver = {
      kind: 'hosted',
      connect: () => {
        let resolveClosed!: () => void
        const closed = new Promise<void>((resolve) => {
          resolveClosed = resolve
        })
        let isClosed = false
        return {
          get isClosed() {
            return isClosed
          },
          closed,
          initialize: async () => ({
            name: 'Codex',
            version: '0.180.0',
            capabilities: {
              loadSession: true,
              listSessions: true,
              listAllSessions: true,
              resumeSession: true,
            },
            authMethods: [],
          }),
          register: () => {},
          unregister: () => {},
          listSessions: vi.fn(async (cwd: string | null, cursor: string | null) => {
            listSessionsCalls.push({ cwd, cursor })
            return { sessions: [], nextCursor: null }
          }),
          close: () => {
            isClosed = true
            resolveClosed()
          },
        } as unknown as AgentConnection
      },
    }
    const host = await startTestHost({
      fakeAs: ['codex'],
      protocols: { codex: 'codex-app-server' },
      drivers: { 'codex-app-server': codexDriver },
    })
    hosts.push(host)
    const home = await realpath(host.dir)
    const projectA = path.join(home, 'repo-a')
    const projectB = path.join(home, 'repo-b')
    const codexDir = path.join(home, '.codex', 'sessions', '2026', '12', '29')
    await mkdir(projectA, { recursive: true })
    await mkdir(projectB, { recursive: true })
    await mkdir(codexDir, { recursive: true })

    const normalId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const subagentId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const guardianId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const writeRollout = (id: string, meta: Record<string, unknown>, prompt: string) =>
      writeFile(
        path.join(codexDir, `rollout-2026-12-29T00-00-00-${id}.jsonl`),
        [
          JSON.stringify({
            type: 'session_meta',
            timestamp: '2026-12-29T00:00:00.000Z',
            payload: { id, cwd: projectA, timestamp: '2026-12-29T00:00:00.000Z', ...meta },
          }),
          JSON.stringify({
            type: 'event_msg',
            timestamp: '2026-12-29T00:00:01.000Z',
            payload: { type: 'user_message', message: prompt },
          }),
        ].join('\n') + '\n',
        'utf8',
      )

    await writeRollout(normalId, { source: 'vscode' }, 'Main user thread')
    await writeRollout(subagentId, { source: { subagent: 'delegate' } }, 'Subagent thread')
    await writeRollout(guardianId, { thread_source: 'guardian_review' }, 'Guardian thread')

    const port = host.connect()
    const makeSession = (
      id: string,
      cwd: string,
      title: string,
    ): MigrationPlanV1['sessions'][number] => ({
      dedupeKey: `codex\0\0${id}`,
      source: 't3',
      harnessId: 'codex',
      canonicalConfigDir: null,
      nativeSessionId: id,
      title,
      cwd,
      projectRoot: cwd,
      externalWorktree: false,
      tier: 'A',
    })

    // 1. Only normal + internal rollouts: zero Codex spawns and zero listSessions calls.
    const internalReceipt = await port.request('migration.apply', {
      applyId: 'apply-internal-1',
      plan: {
        schemaVersion: 1,
        migratorVersion: '0.1.1',
        generatedAt: '2026-12-29T00:00:00.000Z',
        sources: [],
        projects: [],
        sessions: [
          makeSession(normalId, projectA, 'Normal'),
          makeSession(subagentId, projectA, 'Subagent'),
          makeSession(guardianId, projectA, 'Guardian'),
        ],
        bots: [],
        repoInitScripts: [],
        skipped: [],
        warnings: [],
      },
      options: {
        importProjects: true,
        importSessions: true,
        importBots: false,
        importRepoInitScripts: false,
        clearCacheAfter: false,
      },
    })
    expect(internalReceipt.sessionsImported).toBe(1)
    expect(internalReceipt.sessionsNativeImported).toBe(1)
    expect(internalReceipt.sessionsFailed).toBe(2)
    expect(listSessionsCalls).toHaveLength(0)
    expect(
      port.events.some(
        (ev) =>
          ev.type === 'migration.progress' &&
          ev.progress.scanId === 'apply-internal-1' &&
          ev.progress.stage === 'done',
      ),
    ).toBe(true)

    // 2. Five genuinely missing sessions across two projects: global listSessions(null) runs once.
    const missingReceipt = await port.request('migration.apply', {
      applyId: 'apply-missing-1',
      plan: {
        schemaVersion: 1,
        migratorVersion: '0.1.1',
        generatedAt: '2026-12-29T00:00:00.000Z',
        sources: [],
        projects: [],
        sessions: [
          makeSession('missing-1', projectA, 'Missing 1'),
          makeSession('missing-2', projectA, 'Missing 2'),
          makeSession('missing-3', projectB, 'Missing 3'),
          makeSession('missing-4', projectB, 'Missing 4'),
          makeSession('missing-5', projectB, 'Missing 5'),
        ],
        bots: [],
        repoInitScripts: [],
        skipped: [],
        warnings: [],
      },
      options: {
        importProjects: false,
        importSessions: true,
        importBots: false,
        importRepoInitScripts: false,
        clearCacheAfter: false,
      },
    })
    expect(missingReceipt.sessionsFailed).toBe(5)
    // First miss checks projectA + global null; all 4 remaining misses reuse the cached global map.
    expect(listSessionsCalls).toEqual([
      { cwd: projectA, cursor: null },
      { cwd: null, cursor: null },
    ])
  })
})
