import { createHash } from 'node:crypto'
import { mkdir, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import JSZip from 'jszip'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Project, SessionSummary } from '@shared/agent-host'
import type { BotDraft, BotView } from '@shared/bots'
import type { MemoryDraft, MemoryScope } from '@shared/memory'
import type { MigrationPlanV1, MigrationProgressEvent } from '@shared/migration-contract'
import type { ProjectScript } from '@shared/project-scripts'
import type { RoutineDraft, RoutineView } from '@shared/routines'
import type { SessionImportParams } from '@shared/session-import'
import { tempFolder } from '../testing/temp'
import { detectExternalWorkbenches } from './detect'
import { MigratorCancelledError, MigratorIntegrityError, MigratorRunner } from './migrator-runner'
import { extractBotWorkspaceFilesFromTarget, inspectOfflineMigrationTarget } from './offline-import'
import {
  isMigrationCredentialPath,
  sanitizeMigrationPlanSecrets,
  scanMigrationTextForSecrets,
} from './secret-scan'
import { MigrationService } from './service'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await tempFolder('kettu-migration-test-')
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  return dir
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

const FAKE_ANTHROPIC_KEY = ['sk', 'ant', 'api03', '1234567890abcdefghijklmno'].join('-')
const FAKE_GITHUB_TOKEN = ['ghp', '1234567890abcdefghijklmnopqrstuv'].join('_')
const FAKE_SLACK_TOKEN = ['xoxb', '123456789012', 'abcdefghijklmno'].join('-')

function makeMockFetch(files: Record<string, string>): typeof globalThis.fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const filename = url.split('/').pop() ?? ''
    if (!(filename in files)) {
      return new Response('Not found', { status: 404 })
    }
    return new Response(files[filename]!, {
      status: 200,
      headers: {
        'content-type': filename.endsWith('.json') ? 'application/json' : 'text/javascript',
      },
    })
  }) as typeof globalThis.fetch
}

function sampleMigratorScript(planFactoryCode: string): string {
  return `
const args = process.argv.slice(2);
const plan = (${planFactoryCode})(args);
process.stdout.write(JSON.stringify(plan));
`
}

describe('external migration engine (#3451)', () => {
  it('detects external workbenches via millisecond directory checks only', async () => {
    const home = await makeTempDir()
    await mkdir(path.join(home, '.orca', 'bots'), { recursive: true })
    await mkdir(path.join(home, '.t3', 'worktrees'), { recursive: true })
    // Paseo intentionally absent.

    const sources = await detectExternalWorkbenches({
      homeDir: home,
      platform: 'darwin',
      env: {},
    })

    expect(sources.find((s) => s.source === 'orca')?.detected).toBe(true)
    expect(sources.find((s) => s.source === 't3')?.detected).toBe(true)
    expect(sources.find((s) => s.source === 'paseo')?.detected).toBe(false)
  })

  it('scans and strips secrets and credential paths defensively', () => {
    expect(scanMigrationTextForSecrets(`token: ${FAKE_ANTHROPIC_KEY}`)).not.toBeNull()
    expect(scanMigrationTextForSecrets(FAKE_GITHUB_TOKEN)).not.toBeNull()
    expect(scanMigrationTextForSecrets(FAKE_SLACK_TOKEN)).not.toBeNull()
    expect(scanMigrationTextForSecrets('Remember to run pnpm test before PRs.')).toBeNull()

    expect(isMigrationCredentialPath('/Users/dev/.orca/codex-accounts/auth.json')).toBe(true)
    expect(isMigrationCredentialPath('/Users/dev/.orca/bots/devops/.env.local')).toBe(true)
    expect(isMigrationCredentialPath('/Users/dev/.orca/bots/devops/MEMORY.md')).toBe(false)

    const dirtyPlan: MigrationPlanV1 = {
      schemaVersion: 1,
      migratorVersion: '0.1.0',
      generatedAt: new Date().toISOString(),
      sources: [],
      projects: [],
      sessions: [
        {
          dedupeKey: 'claude-code\0\0s1',
          source: 'orca',
          harnessId: 'claude-code',
          canonicalConfigDir: null,
          nativeSessionId: 's1',
          title: 'Clean session',
          cwd: '/tmp/app',
          projectRoot: '/tmp/app',
          externalWorktree: false,
          tier: 'C',
          transcript: [
            { role: 'user', text: 'Safe turn' },
            { role: 'assistant', text: `Leaked ${FAKE_SLACK_TOKEN}` },
          ],
        },
      ],
      bots: [
        {
          id: 'b1',
          source: 'orca',
          name: 'DevOps',
          handle: 'devops',
          roleMarkdown: '# DevOps\nMaintain CI.',
          memories: [
            { filename: 'MEMORY.md', content: 'Always target dev.' },
            {
              filename: 'memory/leaked.md',
              content: `Slack token: ${FAKE_SLACK_TOKEN}`,
            },
          ],
          skillRefs: [],
          routines: [],
          sourcePath: '/Users/dev/.orca/bots/devops',
        },
      ],
      repoInitScripts: [],
      skipped: [],
      warnings: [],
    }

    const sanitized = sanitizeMigrationPlanSecrets(dirtyPlan)
    expect(sanitized.bots[0]?.memories.map((m) => m.filename)).toEqual(['MEMORY.md'])
    expect(sanitized.sessions[0]?.transcript?.map((t) => t.text)).toEqual(['Safe turn'])
    expect(
      sanitized.skipped.some(
        (s) => s.category === 'secret-memory' && s.label.includes('leaked.md'),
      ),
    ).toBe(true)
  })

  it('hard-fails and deletes partial bundle on SHA-256 mismatch without ever executing', async () => {
    const dir = await makeTempDir()
    const cacheDir = path.join(dir, 'cache')
    const sentinelFile = path.join(dir, 'must-not-exist.txt')
    const evilScript = `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(sentinelFile)}, 'executed');`
    const wrongHash = '0'.repeat(64)

    const manifest = JSON.stringify({
      schemaVersion: 1,
      version: '0.1.0',
      minNodeVersion: '22.5.0',
      generatedAt: '2026-12-21T00:00:00.000Z',
      sources: ['orca', 't3', 'paseo'],
      bundle: {
        filename: 'kettu-migrate.mjs',
        sizeBytes: Buffer.byteLength(evilScript, 'utf8'),
        sha256: wrongHash,
      },
    })

    const runner = new MigratorRunner({
      cacheDir,
      nodeRuntime: { command: process.execPath, env: {} },
      platform: process.platform as 'darwin' | 'linux' | 'win32',
      releaseBaseUrl: 'https://example.test/releases',
      fetchImpl: makeMockFetch({
        'manifest.json': manifest,
        'kettu-migrate.mjs': evilScript,
      }),
    })

    await expect(runner.scan({ scanId: 'bad-sha', source: 'orca' })).rejects.toBeInstanceOf(
      MigratorIntegrityError,
    )

    // Script must NEVER have been executed.
    await expect(stat(sentinelFile)).rejects.toThrow()
    // Partial and final files must NOT remain in cache.
    const cacheEntries = await readdir(cacheDir).catch(() => [])
    expect(cacheEntries).toEqual([])
    expect((await runner.getCacheStatus()).cached).toBe(false)
  })

  it('downloads, verifies SHA-256, runs in an isolated child process, caches, and clears cache', async () => {
    const dir = await makeTempDir()
    const cacheDir = path.join(dir, 'cache')

    const script = sampleMigratorScript(`(args) => ({
      schemaVersion: 1,
      migratorVersion: '0.1.0',
      generatedAt: '2026-12-21T00:00:00.000Z',
      sources: [{ source: 'orca', label: 'Orca', detected: true, inspectedPaths: ['/tmp/orca'], foundPaths: ['/tmp/orca'] }],
      projects: [],
      sessions: [],
      bots: [],
      repoInitScripts: [],
      skipped: [],
      warnings: [{
        source: 'orca',
        code: 'env_check',
        message: process.env.SECRET_TEST_LEAK ? 'LEAKED' : 'CLEAN:' + args.join(' '),
      }],
    })`)

    const manifest = JSON.stringify({
      schemaVersion: 1,
      version: '0.1.0',
      minNodeVersion: '22.5.0',
      generatedAt: '2026-12-21T00:00:00.000Z',
      sources: ['orca', 't3', 'paseo'],
      bundle: {
        filename: 'kettu-migrate.mjs',
        sizeBytes: Buffer.byteLength(script, 'utf8'),
        sha256: sha256(script),
      },
    })

    const progressEvents: MigrationProgressEvent[] = []
    const runner = new MigratorRunner({
      cacheDir,
      nodeRuntime: { command: process.execPath, env: {} },
      platform: process.platform as 'darwin' | 'linux' | 'win32',
      getEnv: () => ({ ...process.env, SECRET_TEST_LEAK: 'top-secret-value' }),
      releaseBaseUrl: 'https://example.test/releases',
      fetchImpl: makeMockFetch({
        'manifest.json': manifest,
        'kettu-migrate.mjs': script,
      }),
    })

    const res = await runner.scan({
      scanId: 'scan-ok',
      source: 'orca',
      onProgress: (ev) => progressEvents.push(ev),
    })

    expect(res.manifest.version).toBe('0.1.0')
    expect(res.plan.warnings[0]?.message).toContain('CLEAN:')
    expect(res.plan.warnings[0]?.message).not.toContain('LEAKED')
    expect(progressEvents.map((e) => e.stage)).toContain('downloading')
    expect(progressEvents.map((e) => e.stage)).toContain('verifying')
    expect(progressEvents.map((e) => e.stage)).toContain('scanning')
    expect(progressEvents.at(-1)?.stage).toBe('done')

    const status = await runner.getCacheStatus()
    expect(status.cached).toBe(true)
    expect(status.verified).toBe(true)
    expect(status.version).toBe('0.1.0')

    // Tamper with cached file on disk -> pre-exec SHA-256 check must fail and delete cache.
    await writeFile(path.join(cacheDir, 'kettu-migrate.mjs'), `${script}\n// tampered`, 'utf8')
    await expect(runner.scan({ scanId: 'scan-tampered', source: 'orca' })).resolves.toMatchObject({
      fromCache: false,
    })

    expect(await runner.clearCache()).toBe(true)
    expect((await runner.getCacheStatus()).cached).toBe(false)
  })

  it('cancels an in-flight isolated child scan immediately', async () => {
    const dir = await makeTempDir()
    const cacheDir = path.join(dir, 'cache')
    const slowScript = `setTimeout(() => { process.stdout.write('{}'); }, 30_000);\n`
    const manifest = JSON.stringify({
      schemaVersion: 1,
      version: '0.1.0',
      minNodeVersion: '22.5.0',
      generatedAt: '2026-12-21T00:00:00.000Z',
      sources: ['orca'],
      bundle: {
        filename: 'kettu-migrate.mjs',
        sizeBytes: Buffer.byteLength(slowScript, 'utf8'),
        sha256: sha256(slowScript),
      },
    })

    const runner = new MigratorRunner({
      cacheDir,
      nodeRuntime: { command: process.execPath, env: {} },
      platform: process.platform as 'darwin' | 'linux' | 'win32',
      releaseBaseUrl: 'https://example.test/releases',
      fetchImpl: makeMockFetch({
        'manifest.json': manifest,
        'kettu-migrate.mjs': slowScript,
      }),
    })

    const scanPromise = runner.scan({
      scanId: 'slow-1',
      source: 'orca',
      onProgress: (ev) => {
        if (ev.stage === 'scanning') {
          runner.cancelScan('slow-1')
        }
      },
    })

    await expect(scanPromise).rejects.toBeInstanceOf(MigratorCancelledError)
  })

  it('imports offline kettu-migration.json folders, Bot .zip exports, and SOUL.md folders safely', async () => {
    const dir = await makeTempDir()

    // 1. Standard migration folder
    const bundleDir = path.join(dir, 'bundle')
    await mkdir(bundleDir, { recursive: true })
    await writeFile(
      path.join(bundleDir, 'kettu-migration.json'),
      JSON.stringify({
        schemaVersion: 1,
        migratorVersion: '0.1.0',
        generatedAt: '2026-12-21T00:00:00.000Z',
        sources: [],
        projects: [{ id: 'p1', source: 't3', name: 'app', path: dir, worktreePaths: [] }],
        sessions: [],
        bots: [],
        repoInitScripts: [],
        skipped: [],
        warnings: [],
      }),
      'utf8',
    )
    const offlineBundle = await inspectOfflineMigrationTarget(bundleDir)
    expect(offlineBundle.plan.projects).toHaveLength(1)

    // 2. Bot export .zip with secret memory & zip-slip traversal entry (`../escape.md`)
    const zip = new JSZip()
    zip.file(
      'bot.json',
      JSON.stringify({ name: 'Release Bot', handle: 'release-bot', skillRefs: ['git-check'] }),
    )
    zip.file('ROLE.md', '# Release Bot\nVerify releases.')
    zip.file('memory/clean.md', 'Check dev branch first.')
    zip.file('memory/leaked.md', `GITHUB_TOKEN=${FAKE_GITHUB_TOKEN}`)
    // JSZip normalizes `..` on write, so patch an equal-length placeholder in the raw zip headers.
    zip.file('xx/escape.md', 'should never be accepted')
    const rawZip = await zip.generateAsync({ type: 'nodebuffer' })
    const placeholder = Buffer.from('xx/escape.md', 'utf8')
    const traversal = Buffer.from('../escape.md', 'utf8')
    let offset = 0
    while ((offset = rawZip.indexOf(placeholder, offset)) !== -1) {
      traversal.copy(rawZip, offset)
      offset += traversal.length
    }
    const zipPath = path.join(dir, 'release-bot.zip')
    await writeFile(zipPath, rawZip)

    const fromZip = await inspectOfflineMigrationTarget(zipPath)
    expect(fromZip.plan.bots).toHaveLength(1)
    expect(fromZip.plan.bots[0]?.memories.map((m) => m.filename)).toEqual(['memory/clean.md'])
    expect(fromZip.plan.skipped.some((s) => s.category === 'secret-memory')).toBe(true)
    expect(fromZip.plan.skipped.some((s) => s.category === 'symlink-escape')).toBe(true)

    // 3. SOUL.md folder with escaping symlink rejected
    const outsideFile = path.join(dir, 'outside-secret.md')
    await writeFile(outsideFile, 'outside content', 'utf8')
    const soulDir = path.join(dir, 'writer-bot')
    await mkdir(path.join(soulDir, 'memory'), { recursive: true })
    await writeFile(path.join(soulDir, 'SOUL.md'), '# Writer\nDraft release notes.', 'utf8')
    await symlink(outsideFile, path.join(soulDir, 'memory', 'escape.md'))

    const fromSoul = await inspectOfflineMigrationTarget(soulDir)
    expect(fromSoul.plan.bots[0]?.roleMarkdown).toContain('Draft release notes.')
    expect(fromSoul.plan.bots[0]?.memories).toEqual([])
    expect(fromSoul.plan.skipped.some((s) => s.category === 'symlink-escape')).toBe(true)
  })

  it('applies migration idempotently: dedupes, preserves externalWorktree, pauses routines, never executes init scripts, and clears cache', async () => {
    const dir = await makeTempDir()
    const existingProjDir = path.join(dir, 'existing-app')
    const newProjDir = path.join(dir, 'new-app')
    const extWtDir = path.join(dir, 'ext-wt')
    await mkdir(existingProjDir, { recursive: true })
    await mkdir(newProjDir, { recursive: true })
    await mkdir(extWtDir, { recursive: true })

    const projects: Project[] = [
      {
        path: existingProjDir,
        name: 'existing-app',
        missing: false,
        lastOpenedAt: 1,
        pinnedAt: null,
        archivedAt: null,
        order: null,
      },
    ]
    const importedSessionCalls: SessionImportParams[] = []
    const createdBots: BotDraft[] = []
    const savedMemories: { scope: MemoryScope; draft: MemoryDraft }[] = []
    const createdRoutines: RoutineDraft[] = []
    const updatedScripts = new Map<string, ProjectScript[]>()

    const clearCacheSpy = vi.fn(async () => true)
    const fakeRunner = {
      getCacheStatus: async () => ({
        cached: true,
        version: '0.1.0',
        sizeBytes: 30000,
        sha256: 'a'.repeat(64),
        verified: true,
        updatedAt: new Date().toISOString(),
      }),
      clearCache: clearCacheSpy,
      cancelScan: () => false,
      dispose: () => {},
      scan: async () => {
        throw new Error('unused')
      },
    } as unknown as MigratorRunner

    const service = new MigrationService({
      platform: process.platform as 'darwin' | 'linux' | 'win32',
      homeDir: dir,
      env: () => ({}),
      runner: fakeRunner,
      listProjects: () => projects,
      addProject: async (p) => {
        const added: Project = {
          path: p,
          name: path.basename(p),
          missing: false,
          lastOpenedAt: Date.now(),
          pinnedAt: null,
          archivedAt: null,
          order: null,
        }
        projects.push(added)
        return added
      },
      updateProjectScripts: async (projectPath, scripts) => {
        updatedScripts.set(projectPath, scripts)
        const target = projects.find((p) => p.path === projectPath)!
        target.scripts = scripts
        return target
      },
      listAgents: () => [
        { id: 'claude-code', harnessId: 'claude-code', disabled: false, configDir: null },
      ],
      defaultAgentId: () => 'claude-code',
      findImportedSession: ({ nativeSessionId }) =>
        nativeSessionId === 'already-imported'
          ? { sessionId: 'existing-sid', projectPath: existingProjDir }
          : null,
      importSession: async (params) => {
        importedSessionCalls.push(params)
        return { id: `imported-${importedSessionCalls.length}` } as SessionSummary
      },
      listBots: async () => [{ id: 'bot-old', handle: 'devops' } as BotView],
      createBot: async (draft) => {
        createdBots.push(draft)
        return {
          id: `bot-new-${createdBots.length}`,
          handle: draft.handle ?? 'devops-2',
        } as BotView
      },
      saveBotMemory: async (scope, _id, draft) => {
        savedMemories.push({ scope, draft })
      },
      createRoutine: async (draft) => {
        createdRoutines.push(draft)
        return { id: 'r-1234567890ab' } as RoutineView
      },
    })

    const plan: MigrationPlanV1 = {
      schemaVersion: 1,
      migratorVersion: '0.1.0',
      generatedAt: '2026-12-21T00:00:00.000Z',
      sources: [],
      projects: [
        {
          id: 'p1',
          source: 'orca',
          name: 'existing-app',
          path: existingProjDir,
          worktreePaths: [],
        },
        { id: 'p2', source: 'orca', name: 'new-app', path: newProjDir, worktreePaths: [extWtDir] },
      ],
      sessions: [
        {
          dedupeKey: 'claude-code\0\0already-imported',
          source: 'orca',
          harnessId: 'claude-code',
          canonicalConfigDir: null,
          nativeSessionId: 'already-imported',
          title: 'Dup session',
          cwd: existingProjDir,
          projectRoot: existingProjDir,
          externalWorktree: false,
          tier: 'A',
        },
        {
          dedupeKey: 'claude-code\0\0fresh-ext',
          source: 'orca',
          harnessId: 'claude-code',
          canonicalConfigDir: null,
          nativeSessionId: 'fresh-ext',
          title: 'External WT session',
          cwd: extWtDir,
          projectRoot: newProjDir,
          externalWorktree: true,
          tier: 'A',
        },
      ],
      bots: [
        {
          id: 'b1',
          source: 'orca',
          name: 'DevOps',
          handle: 'devops',
          roleMarkdown: '# DevOps\nAutomate checks.',
          memories: [
            { filename: 'MEMORY.md', content: 'Always verify SHA-256.' },
            { filename: 'memory/secret.md', content: `api_key=${FAKE_ANTHROPIC_KEY}` },
          ],
          skillRefs: ['ci-check'],
          routines: [
            {
              name: 'Daily summary',
              schedule: '0 9 * * *',
              prompt: 'Summarize PRs',
              enabled: false,
            },
          ],
          sourcePath: path.join(dir, 'devops'),
        },
      ],
      repoInitScripts: [
        {
          source: 'orca',
          projectPath: newProjDir,
          filename: 'orca.yaml',
          filePath: path.join(newProjDir, 'orca.yaml'),
          preview: 'pnpm install --frozen-lockfile',
          defaultSelected: false,
        },
      ],
      skipped: [],
      warnings: [],
    }

    // Preview deduplication check
    const summary = await service.buildSummary(plan)
    expect(summary.projectsTotal).toBe(2)
    expect(summary.projectsAlreadyAdded).toBe(1)
    expect(summary.externalWorktreesCount).toBe(1)
    expect(summary.sessionsTotal).toBe(2)
    expect(summary.sessionsAlreadyImported).toBe(1)
    expect(summary.sessionsNativeCount).toBe(1)

    // Apply with repoInitScripts OFF by default
    const receipt = await service.apply({
      plan,
      options: {
        importProjects: true,
        importSessions: true,
        importBots: true,
        importRepoInitScripts: false,
      },
    })

    expect(receipt.projectsAdded).toBe(1)
    expect(receipt.projectsSkipped).toBe(1)
    expect(receipt.sessionsImported).toBe(1)
    expect(receipt.sessionsSkipped).toBe(1)
    expect(importedSessionCalls[0]?.externalWorktree).toBe(true)
    expect(importedSessionCalls[0]?.overrideCwd).toBe(extWtDir)

    // Standalone Bot with non-colliding handle, zero grants, clean memory only, paused routine
    expect(receipt.botsCreated).toBe(1)
    expect(createdBots[0]?.handle).toBe('devops-2')
    expect(createdBots[0]?.grants).toEqual([])
    expect(createdBots[0]?.roleMarkdown).toContain('ci-check')
    expect(receipt.botMemoriesImported).toBe(1)
    expect(savedMemories).toHaveLength(1)
    expect(receipt.skippedItems.some((s) => s.category === 'secret-memory')).toBe(true)
    expect(receipt.botRoutinesCreatedPaused).toBe(1)
    expect(createdRoutines[0]?.enabled).toBe(false)

    // Init script NOT saved when importRepoInitScripts is false
    expect(receipt.repoInitScriptsSaved).toBe(0)
    expect(updatedScripts.size).toBe(0)
    expect(receipt.cacheCleared).toBe(true)
    expect(clearCacheSpy).toHaveBeenCalledTimes(1)

    // Opt-in init scripts: saves config ONLY (never executes commands)
    const optInReceipt = await service.apply({
      plan,
      options: {
        importProjects: false,
        importSessions: false,
        importBots: false,
        importRepoInitScripts: true,
        clearCacheAfter: false,
      },
    })
    expect(optInReceipt.repoInitScriptsSaved).toBe(1)
    expect(updatedScripts.get(newProjDir)?.[0]?.command).toBe('pnpm install --frozen-lockfile')
    expect(optInReceipt.cacheCleared).toBe(false)
  })

  it('supports Unified Import Bot (#6809) zip/folder safety checks, overrides, and workspace restore', async () => {
    const dir = await makeTempDir()
    const projDir = path.join(dir, 'repo')
    await mkdir(projDir, { recursive: true })

    // Build a Kettu Bot export .zip with avatar, space templates, symlink, zip-slip, credentials, and secret memory.
    const zip = new JSZip()
    zip.file(
      'bot.json',
      JSON.stringify({
        name: 'Release Helper',
        handle: 'release-helper',
        description: 'Handles release notes and checks',
        avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
        routines: [{ name: 'Weekly check', schedule: '0 9 * * 1', enabled: true }],
      }),
    )
    zip.file('ROLE.md', '# Release Helper\nNever merge straight to main.\n')
    zip.file('MEMORY.md', '# Index\nRelease playbook.\n')
    zip.file('memory/clean.md', 'Tag releases after CI passes.')
    zip.file('memory/leaked.md', `Do not import ${FAKE_GITHUB_TOKEN}`)
    zip.file('space/templates/notes.md', '# Release Notes Template\n')
    zip.file('space/secret.md', `Token: ${FAKE_ANTHROPIC_KEY}`)
    zip.file('auth.json', '{"token":"nope"}')
    zip.file('../escape.md', 'zip slip payload')
    zip.file('space/link-escape', 'symlink target', { unixPermissions: 0o120777 })
    const zipPath = path.join(dir, 'release-helper-2026-12.zip')
    await writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' }))

    const inspected = await inspectOfflineMigrationTarget(zipPath)
    const bot = inspected.plan.bots[0]!
    expect(bot.origin).toBe('kettu-zip')
    expect(bot.roleSource).toBe('ROLE.md')
    expect(bot.avatar).toEqual({ kind: 'preset', preset: 'fox', palette: 'fox' })
    expect(bot.zipChecked).toBe(true)
    expect(bot.archiveSizeBytes).toBeGreaterThan(0)
    expect(bot.workspaceFileCount).toBe(2)
    expect(bot.workspaceMarkdownCount).toBe(2)
    expect(bot.routines[0]?.enabled).toBe(false)
    expect(bot.memories.map((m) => m.filename)).toEqual(['MEMORY.md', 'memory/clean.md'])
    expect(inspected.plan.skipped.some((s) => s.category === 'symlink-escape')).toBe(true)
    expect(inspected.plan.skipped.some((s) => s.category === 'credential')).toBe(true)
    expect(inspected.plan.skipped.some((s) => s.category === 'secret-memory')).toBe(true)

    const extracted = await extractBotWorkspaceFilesFromTarget(zipPath, 'Release Helper')
    expect(extracted.files.map((f) => f.path)).toEqual(['templates/notes.md'])
    expect(extracted.skipped.some((s) => s.path === 'secret.md')).toBe(true)
    expect(extracted.skipped.some((s) => s.category === 'symlink-escape')).toBe(true)

    // Also test standard Bot folder with SOUL.md, .agents/skills, and symlink escape.
    const folder = path.join(dir, 'orca-bot')
    await mkdir(path.join(folder, 'memory'), { recursive: true })
    await mkdir(path.join(folder, '.agents', 'skills', 'ci-audit'), { recursive: true })
    await mkdir(path.join(folder, 'space'), { recursive: true })
    await writeFile(path.join(folder, 'SOUL.md'), '# Orca Bot\nCheck CI.\n')
    await writeFile(path.join(folder, 'space', 'guide.md'), '# Guide\n')
    const outsideFile = path.join(dir, 'outside.md')
    await writeFile(outsideFile, 'secret outside')
    await symlink(outsideFile, path.join(folder, 'memory', 'escape.md'))

    const folderInspected = await inspectOfflineMigrationTarget(folder)
    const folderBot = folderInspected.plan.bots[0]!
    expect(folderBot.origin).toBe('folder')
    expect(folderBot.roleSource).toBe('SOUL.md')
    expect(folderBot.skillRefs).toContain('.agents/skills/ci-audit')
    expect(folderBot.workspaceFileCount).toBe(1)
    expect(folderInspected.plan.skipped.some((s) => s.category === 'symlink-escape')).toBe(true)

    // Apply with explicit botOverrides (non-colliding copy name, explicit read-only grant, workspace files restored).
    const createdBots: BotDraft[] = []
    const writtenWorkspace: { botId: string; paths: string[] }[] = []
    const createdRoutines: RoutineDraft[] = []

    const runner = new MigratorRunner({
      cacheDir: path.join(dir, 'cache'),
      nodeRuntime: { command: process.execPath, env: {} },
      platform: process.platform as 'darwin' | 'linux' | 'win32',
    })
    const service = new MigrationService({
      platform: process.platform as 'darwin' | 'linux' | 'win32',
      homeDir: dir,
      env: () => ({}),
      runner,
      listProjects: () => [{ name: 'Kettu', path: projDir } as Project],
      addProject: async (p) => ({ name: path.basename(p), path: p }) as Project,
      updateProjectScripts: async (p) => ({ name: path.basename(p), path: p }) as Project,
      listAgents: () => [
        { id: 'claude-code', harnessId: 'claude-code', disabled: false, configDir: null },
      ],
      defaultAgentId: () => 'claude-code',
      findImportedSession: () => null,
      importSession: async () => ({}) as SessionSummary,
      listBots: async () =>
        [{ id: 'existing-rh', name: 'Release Helper', handle: 'release-helper' }] as BotView[],
      createBot: async (draft) => {
        createdBots.push(draft)
        return { id: 'new-bot-rh2', name: draft.name, handle: draft.handle ?? '' } as BotView
      },
      writeBotWorkspaceFiles: async (botId, files) => {
        writtenWorkspace.push({ botId, paths: files.map((f) => f.path) })
      },
      saveBotMemory: async () => ({}),
      createRoutine: async (draft) => {
        createdRoutines.push(draft)
        return { id: 'r1' } as RoutineView
      },
    })

    const receipt = await service.apply({
      plan: inspected.plan,
      options: {
        importProjects: false,
        importSessions: false,
        importBots: true,
        importRepoInitScripts: false,
        botOverrides: [
          {
            botId: bot.id,
            name: 'Release Helper 2',
            handle: 'release-helper-2',
            avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
            grants: [
              { kind: 'project', hostId: null, path: projDir, name: 'Kettu', level: 'read' },
            ],
          },
        ],
      },
    })

    expect(receipt.botsCreated).toBe(1)
    expect(receipt.createdBotIds).toEqual(['new-bot-rh2'])
    expect(createdBots[0]?.name).toBe('Release Helper 2')
    expect(createdBots[0]?.handle).toBe('release-helper-2')
    expect(createdBots[0]?.avatar).toEqual({ kind: 'preset', preset: 'fox', palette: 'fox' })
    expect(createdBots[0]?.grants).toEqual([
      { kind: 'project', hostId: null, path: projDir, name: 'Kettu', level: 'read' },
    ])
    expect(writtenWorkspace).toEqual([{ botId: 'new-bot-rh2', paths: ['templates/notes.md'] }])
    expect(createdRoutines[0]?.enabled).toBe(false)
    expect(receipt.skippedItems.some((s) => s.path === 'secret.md')).toBe(true)
  })
})
