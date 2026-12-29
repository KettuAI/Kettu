import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import JSZip from 'jszip'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Project, SessionSummary } from '@shared/agent-host'
import type { AgentId } from '@shared/agents'
import type { Bot, BotDraft, BotMoveFile, BotView } from '@shared/bots'
import type { MemoryDraft, MemoryScope } from '@shared/memory'
import type {
  MigratedSession,
  MigrationPlanV1,
  MigrationProgressEvent,
} from '@shared/migration-contract'
import type { ProjectScript } from '@shared/project-scripts'
import type { RoutineDraft, RoutineView } from '@shared/routines'
import type { SessionImportParams } from '@shared/session-import'
import { botExportZip } from '../bots/export'
import { HostError } from '../errors'
import { BuiltinMarkdownDriver } from '../memory/builtin-driver'
import { MEMORY_INDEX_NOTE } from '../memory/entry-file'
import { MemoryService } from '../memory/service'
import { tempFolder } from '../testing/temp'
import { detectExternalWorkbenches } from './detect'
import {
  MigratorCancelledError,
  MigratorIntegrityError,
  MigratorRunner,
  MIGRATOR_SIGNED_NAME,
} from './migrator-runner'
import { extractBotWorkspaceFilesFromTarget, inspectOfflineMigrationTarget } from './offline-import'
import {
  isMigrationCredentialPath,
  sanitizeMigrationPlanSecrets,
  scanMigrationFileForSecrets,
  scanMigrationTextForSecrets,
} from './secret-scan'
import {
  createProjectChangeBatcher,
  MigrationService,
  OFFLINE_HANDLE_TTL_MS,
  type MigrationServiceDeps,
} from './service'
import { BOT_ZIP_LIMITS, openZip } from './zip-reader'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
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

const RELEASE_KEY = generateKeyPairSync('ed25519')
const OTHER_KEY = generateKeyPairSync('ed25519')
const TEST_KEYS = [
  Buffer.from(RELEASE_KEY.publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('base64'),
]

function manifestFor(script: string, version = '0.1.0'): string {
  return JSON.stringify({
    schemaVersion: 1,
    version,
    minNodeVersion: '22.5.0',
    generatedAt: '2026-12-21T00:00:00.000Z',
    sources: ['orca', 't3', 'paseo', 'a-tool-of-the-future'],
    bundle: {
      filename: 'kettu-migrate.mjs',
      sizeBytes: Buffer.byteLength(script, 'utf8'),
      sha256: sha256(script),
    },
  })
}

function signed(manifest: string, key = RELEASE_KEY, name = MIGRATOR_SIGNED_NAME): string {
  const signature = sign(null, Buffer.from(`${name}\n${manifest}`), key.privateKey)
  return `${signature.toString('base64')}\n`
}

/** The files of a release, as the Release workflow of `KettuAI/migrate` publishes them. */
function releaseOf(script: string, version?: string): Record<string, string> {
  const manifest = manifestFor(script, version)
  return {
    'manifest.json': manifest,
    'manifest.json.sig': signed(manifest),
    'kettu-migrate.mjs': script,
  }
}

/** A helper that leaves `sentinel` behind when it runs, and reports an empty plan. */
function sentinelScript(sentinel: string): string {
  return `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(sentinel)}, 'ran');
${EMPTY_PLAN_SCRIPT}`
}

function sampleMigratorScript(planFactoryCode: string): string {
  return `
const args = process.argv.slice(2);
const plan = (${planFactoryCode})(args);
process.stdout.write(JSON.stringify(plan));
`
}

const EMPTY_PLAN_SCRIPT = sampleMigratorScript(`() => ({
  schemaVersion: 1,
  migratorVersion: '0.1.0',
  generatedAt: '2026-12-21T00:00:00.000Z',
  sources: [],
  projects: [],
  sessions: [],
  bots: [],
  repoInitScripts: [],
  skipped: [],
  warnings: [],
})`)

describe('signed migration helper (#8700)', () => {
  const MIRROR = 'https://download.kettu.sh/migrate'
  const GITHUB = 'https://github.com/KettuAI/migrate/releases'

  /** Serves each address its own files; an address without any answers 404. */
  async function setup(
    served: Record<string, Record<string, string>>,
    options: Partial<ConstructorParameters<typeof MigratorRunner>[0]> = {},
  ) {
    vi.stubEnv('KETTU_MIGRATE_BASE_URL', '')
    const cacheDir = options.cacheDir ?? path.join(await makeTempDir(), 'cache')
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      const base = Object.keys(served).find((address) => url.startsWith(`${address}/`))
      return makeMockFetch(base ? served[base]! : {})(url)
    })
    const runner = new MigratorRunner({
      nodeRuntime: { command: process.execPath, env: {} },
      platform: process.platform as 'darwin' | 'linux' | 'win32',
      keys: TEST_KEYS,
      fetchImpl,
      ...options,
      cacheDir,
    })
    const asked = (): string[] => fetchImpl.mock.calls.map(([url]) => String(url))
    return { cacheDir, runner, asked }
  }

  const scan = (runner: MigratorRunner) => runner.scan({ scanId: 's', source: 'orca' })

  it('runs the newest release, with no version of it built into Kettu', async () => {
    const first = await setup({ [MIRROR]: releaseOf(EMPTY_PLAN_SCRIPT, '0.1.0') })
    expect(first.runner.canMigrate()).toBe(true)
    await expect(scan(first.runner)).resolves.toMatchObject({
      fromCache: false,
      manifest: { version: '0.1.0', sources: ['orca', 't3', 'paseo'] },
    })
    expect(first.asked().sort()).toEqual([
      `${MIRROR}/download/v0.1.0/kettu-migrate.mjs`,
      `${MIRROR}/latest/download/manifest.json`,
      `${MIRROR}/latest/download/manifest.json.sig`,
    ])
    const { cacheDir } = first
    const second = await setup(
      { [MIRROR]: releaseOf(`${EMPTY_PLAN_SCRIPT}\n// fixed`, '0.2.0') },
      { cacheDir },
    )
    await expect(scan(second.runner)).resolves.toMatchObject({
      fromCache: false,
      manifest: { version: '0.2.0' },
    })
    await expect(scan(second.runner)).resolves.toMatchObject({ fromCache: true })
  })

  it.each([
    ['another key', (m: string) => signed(m, OTHER_KEY)],
    ['the name of another file', (m: string) => signed(m, RELEASE_KEY, 'latest.yml')],
    ['another manifest', () => signed(manifestFor('something else'))],
    ['nothing readable', () => 'not a signature'],
  ])('never runs a helper whose signature is of %s', async (_, signatureOf) => {
    const sentinel = path.join(await makeTempDir(), 'ran.txt')
    const files = releaseOf(sentinelScript(sentinel))
    files['manifest.json.sig'] = signatureOf(files['manifest.json']!)
    const { runner } = await setup({ [MIRROR]: files, [GITHUB]: files })
    await expect(scan(runner)).rejects.toBeInstanceOf(MigratorIntegrityError)
    await expect(stat(sentinel)).rejects.toThrow()
    expect((await runner.getCacheStatus()).cached).toBe(false)
  })

  it('never runs a script that differs from the signed manifest', async () => {
    const sentinel = path.join(await makeTempDir(), 'ran.txt')
    const files = {
      ...releaseOf(EMPTY_PLAN_SCRIPT),
      'kettu-migrate.mjs': sentinelScript(sentinel),
    }
    const { runner, cacheDir } = await setup({ [MIRROR]: files, [GITHUB]: files })
    await expect(scan(runner)).rejects.toBeInstanceOf(MigratorIntegrityError)
    await expect(stat(sentinel)).rejects.toThrow()
    expect(await readdir(cacheDir).catch(() => [])).toEqual([])
  })

  it('never runs a replaced file in the cache', async () => {
    const sentinel = path.join(await makeTempDir(), 'ran.txt')
    const { runner, cacheDir } = await setup({ [MIRROR]: releaseOf(EMPTY_PLAN_SCRIPT) })
    const replaced = sentinelScript(sentinel)
    await mkdir(cacheDir, { recursive: true })
    await writeFile(path.join(cacheDir, 'kettu-migrate.mjs'), replaced)
    await writeFile(path.join(cacheDir, 'manifest.json'), manifestFor(replaced, '9.0.0'))
    await writeFile(
      path.join(cacheDir, 'manifest.json.sig'),
      signed(manifestFor(replaced, '9.0.0'), OTHER_KEY),
    )
    expect(await runner.getCacheStatus()).toMatchObject({ cached: true, verified: false })
    await expect(scan(runner)).resolves.toMatchObject({ fromCache: false })
    expect((await runner.getCacheStatus()).verified).toBe(true)
    await expect(stat(sentinel)).rejects.toThrow()
  })

  it('goes on to GitHub when the download service fails or serves something else', async () => {
    const files = releaseOf(EMPTY_PLAN_SCRIPT)
    for (const mirror of [{}, { ...files, 'manifest.json': manifestFor('something else') }]) {
      const { runner, asked } = await setup({ [MIRROR]: mirror, [GITHUB]: files })
      await expect(scan(runner)).resolves.toMatchObject({ fromCache: false })
      expect(asked().some((url) => url.startsWith(GITHUB))).toBe(true)
    }
  })

  it('leaves the download service alone when the user chose GitHub only', async () => {
    const { runner, asked } = await setup(
      { [MIRROR]: {}, [GITHUB]: releaseOf(EMPTY_PLAN_SCRIPT) },
      { useMirror: () => false },
    )
    await scan(runner)
    expect(asked().every((url) => url.startsWith(GITHUB))).toBe(true)
  })

  it('keeps a trusted helper when it is offline or offered an older one', async () => {
    const { cacheDir, runner } = await setup({ [MIRROR]: releaseOf(EMPTY_PLAN_SCRIPT, '0.3.0') })
    await scan(runner)
    const offline = await setup({}, { cacheDir })
    await expect(scan(offline.runner)).resolves.toMatchObject({ fromCache: true })
    const behind = await setup({ [MIRROR]: releaseOf(EMPTY_PLAN_SCRIPT, '0.2.0') }, { cacheDir })
    await expect(scan(behind.runner)).resolves.toMatchObject({
      fromCache: true,
      manifest: { version: '0.3.0' },
    })
  })

  it('refuses a release from before the oldest one it accepts', async () => {
    const files = releaseOf(EMPTY_PLAN_SCRIPT, '0.0.9')
    const { runner } = await setup({ [MIRROR]: files, [GITHUB]: files })
    await expect(scan(runner)).rejects.toThrow(/0\.0\.9/)
  })

  it('says that nothing could be downloaded', async () => {
    const { runner } = await setup({})
    await expect(scan(runner)).rejects.toMatchObject({ code: 'unavailable' })
    await expect(scan(runner)).rejects.toThrow(/HTTP 404/)
  })

  it('refuses an http address, also from KETTU_MIGRATE_BASE_URL, except on localhost', async () => {
    const files = releaseOf(EMPTY_PLAN_SCRIPT)
    for (const address of [
      'http://example.test/releases',
      'http://localhost.example.test/releases',
      'file:///tmp/releases',
      'not an address',
    ]) {
      const option = await setup({ [address]: files }, { releaseBaseUrl: address })
      await expect(scan(option.runner)).rejects.toThrow(/https address/)
      const override = await setup({ [address]: files })
      vi.stubEnv('KETTU_MIGRATE_BASE_URL', address)
      await expect(scan(override.runner)).rejects.toThrow(/https address/)
      expect([...option.asked(), ...override.asked()]).toEqual([])
    }
    const local = 'http://localhost:8787/releases'
    const { runner } = await setup({ [local]: files })
    vi.stubEnv('KETTU_MIGRATE_BASE_URL', local)
    await expect(scan(runner)).resolves.toMatchObject({ fromCache: false })
  })
})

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

  it('downloads, verifies, runs in an isolated child process, caches, and clears cache', async () => {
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

    const progressEvents: MigrationProgressEvent[] = []
    const runner = new MigratorRunner({
      cacheDir,
      nodeRuntime: { command: process.execPath, env: {} },
      platform: process.platform as 'darwin' | 'linux' | 'win32',
      getEnv: () => ({ ...process.env, SECRET_TEST_LEAK: 'top-secret-value' }),
      releaseBaseUrl: 'https://example.test/releases',
      keys: TEST_KEYS,
      fetchImpl: makeMockFetch(releaseOf(script)),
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
    const runner = new MigratorRunner({
      cacheDir,
      nodeRuntime: { command: process.execPath, env: {} },
      platform: process.platform as 'darwin' | 'linux' | 'win32',
      releaseBaseUrl: 'https://example.test/releases',
      keys: TEST_KEYS,
      fetchImpl: makeMockFetch(releaseOf(slowScript)),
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

    const preview = await service.inspectOffline({ scanId: 'zip-1', targetPath: zipPath })
    const receipt = await service.apply({
      plan: preview.plan,
      offlineHandle: preview.offlineHandle,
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

const PLATFORM = process.platform as 'darwin' | 'linux' | 'win32'

const BOTS_ONLY = {
  importProjects: false,
  importSessions: false,
  importBots: true,
  importRepoInitScripts: false,
}

const SESSIONS_ONLY = { ...BOTS_ONLY, importSessions: true, importBots: false }

function testService(home: string, overrides: Partial<MigrationServiceDeps> = {}) {
  const bots: BotDraft[] = []
  const written: BotMoveFile[] = []
  const deps: MigrationServiceDeps = {
    platform: PLATFORM,
    homeDir: home,
    env: () => ({}),
    runner: { clearCache: async () => true } as unknown as MigratorRunner,
    listProjects: () => [],
    addProject: async (p) => ({ name: path.basename(p), path: p }) as Project,
    updateProjectScripts: async (p) => ({ name: path.basename(p), path: p }) as Project,
    listAgents: () => [
      { id: 'claude-code', harnessId: 'claude-code', disabled: false, configDir: null },
    ],
    defaultAgentId: () => 'claude-code',
    findImportedSession: () => null,
    importSession: async () => ({}) as SessionSummary,
    listBots: async () => [],
    createBot: async (draft) => {
      bots.push(draft)
      return { id: `bot-${bots.length}`, name: draft.name, handle: draft.handle ?? '' } as BotView
    },
    writeBotWorkspaceFiles: async (_botId, files) => {
      written.push(...files)
    },
    saveBotMemory: async () => ({}),
    createRoutine: async () => ({ id: 'r1' }) as RoutineView,
    ...overrides,
  }
  return { service: new MigrationService(deps), bots, written }
}

async function botFolder(root: string, name: string, files: Record<string, string>) {
  const folder = path.join(root, name)
  await mkdir(path.join(folder, 'space'), { recursive: true })
  await writeFile(path.join(folder, 'ROLE.md'), `# ${name}\n`)
  for (const [file, content] of Object.entries(files)) {
    await writeFile(path.join(folder, 'space', file), content)
  }
  return folder
}

describe('offline Bot packages (#8691)', () => {
  it('restores files only from the package the host inspected, whatever path the plan names', async () => {
    const dir = await makeTempDir()
    const chosen = await botFolder(dir, 'chosen', { 'guide.md': 'chosen' })
    const other = await botFolder(dir, 'other', { 'private.md': 'other' })
    const { service, bots, written } = testService(dir)
    const preview = await service.inspectOffline({ scanId: 's1', targetPath: chosen })
    const forged: MigrationPlanV1 = {
      ...preview.plan,
      bots: preview.plan.bots.map((bot) => ({ ...bot, sourcePath: other })),
    }

    await expect(service.apply({ plan: forged, options: BOTS_ONLY })).rejects.toMatchObject({
      code: 'not_found',
    })
    await expect(
      service.apply({ plan: forged, offlineHandle: 'made-up', options: BOTS_ONLY }),
    ).rejects.toMatchObject({ code: 'not_found' })
    expect(bots).toHaveLength(0)

    await service.apply({
      plan: forged,
      offlineHandle: preview.offlineHandle,
      options: BOTS_ONLY,
    })
    expect(written.map((file) => file.path)).toEqual(['guide.md'])
  })

  it('refuses a used, expired or restarted handle before creating anything', async () => {
    const dir = await makeTempDir()
    const folder = await botFolder(dir, 'helper', { 'guide.md': 'hello' })
    let now = 1_000
    const { service, bots } = testService(dir, { now: () => now })
    const inspect = () => service.inspectOffline({ scanId: 's1', targetPath: folder })
    const gone = {
      code: 'not_found',
      message: expect.stringContaining('Choose the file or folder'),
    }

    const used = await inspect()
    const usedParams = {
      plan: used.plan,
      offlineHandle: used.offlineHandle,
      options: BOTS_ONLY,
    }
    const both = await Promise.allSettled([service.apply(usedParams), service.apply(usedParams)])
    expect(both.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected'])
    await expect(service.apply(usedParams)).rejects.toMatchObject(gone)
    expect(bots).toHaveLength(1)

    const stale = await inspect()
    now += OFFLINE_HANDLE_TTL_MS
    const staleParams = {
      plan: stale.plan,
      offlineHandle: stale.offlineHandle,
      options: BOTS_ONLY,
    }
    await expect(service.apply(staleParams)).rejects.toMatchObject(gone)

    const beforeRestart = await inspect()
    const restarted = testService(dir)
    await expect(
      restarted.service.apply({
        plan: beforeRestart.plan,
        offlineHandle: beforeRestart.offlineHandle,
        options: BOTS_ONLY,
      }),
    ).rejects.toMatchObject(gone)
    expect(restarted.bots).toHaveLength(0)
  })

  it('makes no Bot from a package that is gone, and lets the same choice be retried', async () => {
    const dir = await makeTempDir()
    const folder = await botFolder(dir, 'helper', { 'guide.md': 'hello' })
    const { service, bots, written } = testService(dir)
    const preview = await service.inspectOffline({ scanId: 's1', targetPath: folder })
    const params = {
      plan: preview.plan,
      offlineHandle: preview.offlineHandle,
      options: BOTS_ONLY,
    }
    await rm(folder, { recursive: true })
    const failed = await service.apply(params)
    expect(failed.errors[0]).toContain('Choose the file or folder again')
    expect(bots).toHaveLength(0)

    await botFolder(dir, 'helper', { 'guide.md': 'hello' })
    expect((await service.apply(params)).botsCreated).toBe(1)
    expect(written).toHaveLength(1)
  })

  it('does not take the workspace files a manifest claims for its Bots', async () => {
    const dir = await makeTempDir()
    const other = await botFolder(dir, 'other', { 'private.md': 'other' })
    const { service, written } = testService(dir)
    const { plan } = await service.inspectOffline({ scanId: 's1', targetPath: other })
    const bundle = path.join(dir, 'bundle')
    await mkdir(bundle)
    await writeFile(path.join(bundle, 'kettu-migration.json'), JSON.stringify(plan))

    const preview = await service.inspectOffline({ scanId: 's2', targetPath: bundle })
    expect(preview.offlineHandle).toBeUndefined()
    expect(preview.plan.bots[0]?.workspaceFileCount).toBe(0)
    const receipt = await service.apply({ plan: preview.plan, options: BOTS_ONLY })
    expect(receipt.botsCreated).toBe(1)
    expect(receipt.warnings.map((w) => w.code)).toContain('bot_workspace_unavailable')
    expect(written).toHaveLength(0)
  })

  it('scans every workspace file that is not clearly binary', async () => {
    const dir = await makeTempDir()
    const secret = `value ${FAKE_GITHUB_TOKEN}\n`
    const folder = await botFolder(dir, 'helper', {
      'deploy.sh': secret,
      'main.py': secret,
      Dockerfile: secret,
      'clean.ts': 'export const answer = 42\n',
    })
    const zip = new JSZip()
    zip.file('ROLE.md', '# Helper')
    for (const name of ['deploy.sh', 'Dockerfile']) zip.file(`space/${name}`, secret)
    zip.file('space/clean.ts', 'export {}\n')
    const zipPath = path.join(dir, 'helper.zip')
    await writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer' }))

    for (const target of [folder, zipPath]) {
      const extracted = await extractBotWorkspaceFilesFromTarget(target, 'Helper')
      expect(extracted.files.map((file) => file.path)).toEqual(['clean.ts'])
      expect(extracted.skipped.map((s) => s.path)).toContain('Dockerfile')
    }

    const utf16 = Buffer.from(`\ufeff${secret}`, 'utf16le')
    expect(scanMigrationFileForSecrets(utf16)).not.toBeNull()
    expect(scanMigrationFileForSecrets(Buffer.from(utf16).swap16())).not.toBeNull()
    expect(scanMigrationFileForSecrets(Buffer.from(`\0PNG${secret}`))).toBeNull()
  })

  it('scans the largest file allowed without stalling on hostile text', () => {
    const text = 'eyJabcdefgh-'.repeat(BOT_ZIP_LIMITS.entryBytes / 12)
    expect(scanMigrationFileForSecrets(Buffer.from(text))).toBeNull()
  })
})

describe('offline Bot archive limits (#8699)', () => {
  const KB = 1024

  async function writeZip(dir: string, files: Record<string, string | Buffer>): Promise<string> {
    const zip = new JSZip()
    for (const [name, content] of Object.entries(files)) zip.file(name, content)
    const zipPath = path.join(dir, 'bot.zip')
    await writeFile(
      zipPath,
      await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }),
    )
    return zipPath
  }

  it('stops inflating at the limit, whatever size the archive declares', async () => {
    const dir = await makeTempDir()
    const zipPath = await writeZip(dir, { 'ROLE.md': Buffer.alloc(1024 * KB) })
    const raw = await readFile(zipPath)
    const central = raw.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    raw.writeUInt32LE(1, central + 24)
    await writeFile(zipPath, raw)
    expect(raw.length).toBeLessThan(4 * KB)

    const reader = await openZip(zipPath, { ...BOT_ZIP_LIMITS, entryBytes: 100 * KB })
    await expect(reader.read(reader.entries[0]!)).rejects.toMatchObject({ limit: 'entry' })
    expect(reader.inflatedBytes()).toBeLessThan(200 * KB)
  })

  it('adds up the bytes of every entry, those given up on included', async () => {
    const dir = await makeTempDir()
    const zipPath = await writeZip(dir, {
      a: Buffer.alloc(300 * KB),
      b: Buffer.alloc(80 * KB),
      c: Buffer.alloc(80 * KB),
    })
    const reader = await openZip(zipPath, {
      ...BOT_ZIP_LIMITS,
      entryBytes: 100 * KB,
      totalBytes: 250 * KB,
    })
    const [a, b, c] = reader.entries
    await expect(reader.read(a!)).rejects.toMatchObject({ limit: 'entry' })
    expect((await reader.read(b!)).length).toBe(80 * KB)
    await expect(reader.read(c!)).rejects.toMatchObject({ limit: 'total' })
  })

  it('holds inspecting and extracting to the same entry count', async () => {
    const dir = await makeTempDir()
    const files: Record<string, string> = { 'ROLE.md': '# Bot' }
    for (let i = 0; i < BOT_ZIP_LIMITS.entries; i++) files[`space/${i}.md`] = ''
    const zipPath = await writeZip(dir, files)
    await expect(inspectOfflineMigrationTarget(zipPath)).rejects.toMatchObject({ limit: 'entries' })
    await expect(extractBotWorkspaceFilesFromTarget(zipPath, 'Bot')).rejects.toMatchObject({
      limit: 'entries',
    })
    await expect(openZip(zipPath, { ...BOT_ZIP_LIMITS, records: 10 })).rejects.toMatchObject({
      limit: 'entries',
    })
  })
})

describe('migrated session accounts (#8739)', () => {
  function sessionPlan(cwd: string, sessions: Partial<MigratedSession>[]): MigrationPlanV1 {
    return {
      schemaVersion: 1,
      migratorVersion: '0.1.0',
      generatedAt: '2026-12-21T00:00:00.000Z',
      sources: [],
      projects: [],
      sessions: sessions.map((session, i) => ({
        dedupeKey: `key-${i}`,
        source: 'orca',
        harnessId: 'claude-code',
        canonicalConfigDir: null,
        nativeSessionId: `native-${i}`,
        title: `Session ${i}`,
        cwd,
        projectRoot: cwd,
        externalWorktree: false,
        tier: 'A',
        ...session,
      })),
      bots: [],
      repoInitScripts: [],
      skipped: [],
      warnings: [],
    }
  }

  it('resumes sessions only under the agent that uses their folder', async () => {
    const dir = await realpath(await makeTempDir())
    const folder = (name: string) => path.join(dir, name)
    for (const name of ['.claude', '.claude-work', '.claude-lost']) await mkdir(folder(name))
    const imported: SessionImportParams[] = []
    const reads: unknown[] = []
    const { service } = testService(dir, {
      listAgents: () => [
        {
          id: 'claude-code~work' as AgentId,
          harnessId: 'claude-code',
          disabled: false,
          configDir: folder('.claude-work'),
        },
        { id: 'claude-code', harnessId: 'claude-code', disabled: false, configDir: null },
      ],
      importSession: async (params) => {
        imported.push(params)
        return {} as SessionSummary
      },
      readSessionTurns: async (source) => {
        reads.push(source)
        return source.nativeSessionId === 'native-3'
          ? [
              { role: 'user', text: 'Hello' },
              { role: 'assistant', text: `Leaked ${FAKE_GITHUB_TOKEN}` },
            ]
          : []
      },
    })
    const plan = sessionPlan(dir, [
      { canonicalConfigDir: null },
      { canonicalConfigDir: folder('.claude') },
      { canonicalConfigDir: folder('.claude-work') },
      { canonicalConfigDir: folder('.claude-lost') },
      { canonicalConfigDir: folder('.claude-lost') },
    ])

    const summary = await service.buildSummary(plan)
    expect(summary).toMatchObject({ sessionsNativeCount: 3, sessionsReplicaCount: 2 })

    const receipt = await service.apply({ plan, options: SESSIONS_ONLY })
    expect(imported.map((p) => [p.acpSessionId, p.agentId, p.tier])).toEqual([
      ['native-0', 'claude-code', 'native'],
      ['native-1', 'claude-code', 'native'],
      ['native-2', 'claude-code~work', 'native'],
      ['native-3', 'claude-code~work', 'replica'],
    ])
    // Those resumed keep the plan's title too (#10747).
    expect(imported[0]).toMatchObject({ title: 'Session 0' })
    expect(imported[3]).toMatchObject({
      configDir: folder('.claude-lost'),
      replica: { title: 'Session 3', turns: [{ role: 'user', text: 'Hello' }] },
    })
    expect(reads).toHaveLength(2)
    expect(receipt.sessionsFailed).toBe(1)
    expect(receipt.errors[0]).toContain(folder('.claude-lost'))
  })

  it('keeps the history of a session whose folder is gone', async () => {
    const dir = await realpath(await makeTempDir())
    const gone = path.join(dir, 'gone')
    const imported: SessionImportParams[] = []
    const { service } = testService(dir, {
      listAgents: () => [
        { id: 'claude-code', harnessId: 'claude-code', disabled: false, configDir: null },
        { id: 'codex', harnessId: 'codex', disabled: false, configDir: null },
      ],
      importSession: async (params) => {
        imported.push(params)
        return {} as SessionSummary
      },
      readSessionTurns: async ({ nativeSessionId }) =>
        nativeSessionId === 'native-0' ? [{ role: 'user', text: 'From disk' }] : [],
    })
    const transcript = [{ role: 'user' as const, text: 'From the plan' }]
    const plan = sessionPlan(dir, [
      { cwd: gone, projectRoot: dir },
      { cwd: gone, projectRoot: gone, tier: 'C', nativeSessionId: null, transcript },
      { cwd: gone, projectRoot: dir, harnessId: 'codex' },
      { cwd: gone, projectRoot: gone },
    ])
    expect(await service.buildSummary(plan)).toMatchObject({
      sessionsNativeCount: 1,
      sessionsReplicaCount: 3,
    })
    const receipt = await service.apply({ plan, options: SESSIONS_ONLY })
    expect(imported.map((p) => [p.projectPath, p.tier, p.replica?.turns[0]?.text])).toEqual([
      // Claude Code finds a session only in its own folder, so a copy goes into the repository.
      [dir, 'replica', 'From disk'],
      // Without any folder left, it goes into No project.
      [null, 'replica', 'From the plan'],
      [dir, 'native', undefined],
    ])
    expect(receipt).toMatchObject({ sessionsImported: 3, sessionsFailed: 1 })
    expect(receipt.errors).toEqual([expect.stringContaining('could be read')])
  })

  it('looks up earlier imports by the folder and the agent that owns it', async () => {
    const dir = await realpath(await makeTempDir())
    const folder = (name: string) => path.join(dir, name)
    const lookups: unknown[] = []
    const { service } = testService(dir, {
      listAgents: () => [
        { id: 'claude-code', harnessId: 'claude-code', disabled: false, configDir: null },
        {
          id: 'claude-code~off' as AgentId,
          harnessId: 'claude-code',
          disabled: true,
          configDir: folder('.claude-off'),
        },
      ],
      findImportedSession: ({ agentId, canonicalConfigDir }) => {
        lookups.push([agentId, canonicalConfigDir])
        return null
      },
    })
    await service.buildSummary(
      sessionPlan(dir, [
        {},
        { canonicalConfigDir: folder('.claude') },
        { canonicalConfigDir: folder('.claude-off') },
        { canonicalConfigDir: folder('.claude-lost') },
      ]),
    )
    expect(lookups).toEqual([
      ['claude-code', folder('.claude')],
      ['claude-code', folder('.claude')],
      ['claude-code~off', folder('.claude-off')],
      [null, folder('.claude-lost')],
    ])
  })

  it('reports a folder the host refuses to read and imports the other sessions', async () => {
    const dir = await realpath(await makeTempDir())
    const imported: SessionImportParams[] = []
    const refused = path.join(dir, 'elsewhere')
    const { service } = testService(dir, {
      importSession: async (params) => {
        imported.push(params)
        return {} as SessionSummary
      },
      readSessionTurns: async () => {
        throw new HostError('restricted', 'Not a configuration directory')
      },
    })
    const receipt = await service.apply({
      plan: sessionPlan(dir, [{ canonicalConfigDir: refused }, {}]),
      options: SESSIONS_ONLY,
    })
    expect(receipt).toMatchObject({ sessionsFailed: 1, sessionsImported: 1 })
    expect(receipt.errors).toEqual([expect.stringContaining(refused)])
    expect(imported.map((p) => p.acpSessionId)).toEqual(['native-1'])
  })

  it('does not take a moved default agent for the default folder', async () => {
    const dir = await realpath(await makeTempDir())
    const imported: SessionImportParams[] = []
    const { service } = testService(dir, {
      listAgents: () => [
        {
          id: 'claude-code',
          harnessId: 'claude-code',
          disabled: false,
          configDir: path.join(dir, 'elsewhere'),
        },
      ],
      importSession: async (params) => {
        imported.push(params)
        return {} as SessionSummary
      },
      readSessionTurns: async () => [{ role: 'user', text: 'Hello' }],
    })
    await service.apply({ plan: sessionPlan(dir, [{}]), options: SESSIONS_ONLY })
    expect(imported[0]).toMatchObject({ tier: 'replica', configDir: path.join(dir, '.claude') })
  })

  it('still tells that older messages are missing when the first one read is dropped', async () => {
    const dir = await realpath(await makeTempDir())
    const imported: SessionImportParams[] = []
    const { service } = testService(dir, {
      listAgents: () => [
        {
          id: 'claude-code',
          harnessId: 'claude-code',
          disabled: false,
          configDir: path.join(dir, 'elsewhere'),
        },
      ],
      importSession: async (params) => {
        imported.push(params)
        return {} as SessionSummary
      },
      readSessionTurns: async () => [
        { role: 'user', text: `Use sk-ant-api03-${'a'.repeat(95)}`, olderOmitted: true },
        { role: 'assistant', text: 'Done' },
      ],
    })
    await service.apply({ plan: sessionPlan(dir, [{}]), options: SESSIONS_ONLY })
    expect(imported[0]?.replica?.turns).toEqual([
      { role: 'assistant', text: 'Done', olderOmitted: true },
    ])
  })

  it('finds sessions of an unknown harness again after the default agent changed', async () => {
    const dir = await realpath(await makeTempDir())
    const imported: SessionImportParams[] = []
    let defaultAgent: AgentId = 'claude-code'
    const { service } = testService(dir, {
      listAgents: () => [
        { id: 'claude-code', harnessId: 'claude-code', disabled: false, configDir: null },
        { id: 'codex', harnessId: 'codex', disabled: false, configDir: null },
      ],
      defaultAgentId: () => defaultAgent,
      // As the session store matches replicas: by the harness, folder and ID kept with the session.
      findImportedSession: (lookup) =>
        imported.some(
          (p) =>
            p.sourceHarnessId === lookup.harnessId &&
            p.acpSessionId === lookup.nativeSessionId &&
            p.configDir === lookup.canonicalConfigDir,
        )
          ? { sessionId: 's', projectPath: dir }
          : null,
      importSession: async (params) => {
        imported.push(params)
        return {} as SessionSummary
      },
    })
    const plan = sessionPlan(dir, [
      {
        harnessId: 'some-new-tool',
        dedupeKey: 'some-new-tool::default::abc',
        nativeSessionId: 'abc',
        transcript: [{ role: 'user', text: 'Hi' }],
      },
    ])

    expect((await service.apply({ plan, options: SESSIONS_ONLY })).sessionsImported).toBe(1)
    expect(imported[0]?.acpSessionId).toBe('some-new-tool::default::abc')
    defaultAgent = 'codex'
    expect((await service.buildSummary(plan)).sessionsAlreadyImported).toBe(1)
    const second = await service.apply({ plan, options: SESSIONS_ONLY })
    expect(second).toMatchObject({ sessionsImported: 0, sessionsSkipped: 1 })
    expect(imported).toHaveLength(1)
  })
})

describe('memories of a Bot export (#8872)', () => {
  it('brings each memory back once, as it was, from the .zip and from its unpacked folder', async () => {
    const dir = await realpath(await makeTempDir())
    const memory = new BuiltinMarkdownDriver({
      root: path.join(dir, 'memory'),
      log: () => {},
      projects: () => [],
      now: Date.now,
    })
    const scopeOf = (id: string) => ({ layer: 'bot' as const, bot: { id, name: id } })
    const by = { agentId: 'claude-code' as const, sessionId: null }
    const drafts: MemoryDraft[] = [
      { title: 'Merge: "dev" first', description: 'Where changes land', body: '# Why\n\nCI runs.' },
      { title: '\u6d4b\u8bd5', description: '', body: 'Run one file.' },
    ]
    for (const draft of drafts) await memory.create(scopeOf('old'), draft, by)

    const from = path.join(dir, 'memory', 'bots', 'old')
    const files: BotMoveFile[] = await Promise.all(
      (await readdir(from)).map(async (name) => ({
        path: name,
        data: (await readFile(path.join(from, name))).toString('base64'),
      })),
    )
    expect(files.map((file) => file.path)).toContain('MEMORY.md')
    const zipPath = path.join(dir, 'helper.zip')
    await writeFile(
      zipPath,
      await botExportZip({
        bot: { name: 'Helper', handle: 'helper' } as Bot,
        roleMarkdown: '# Helper',
        avatar: null,
        chats: [],
        memory: files,
        space: [],
        agentName: (id) => id,
      }),
    )
    const folder = await botFolder(dir, 'unpacked', {})
    await mkdir(path.join(folder, 'memory'))
    for (const file of files) {
      await writeFile(path.join(folder, 'memory', file.path), Buffer.from(file.data, 'base64'))
    }

    for (const [id, targetPath] of [
      ['from-zip', zipPath],
      ['from-folder', folder],
    ] as const) {
      const { service } = testService(dir, {
        saveBotMemory: (_scope, _id, draft, source) => memory.create(scopeOf(id), draft, source),
      })
      const preview = await service.inspectOffline({ scanId: id, targetPath })
      expect(preview.summary.botMemoriesCount).toBe(2)
      const receipt = await service.apply({ plan: preview.plan, options: BOTS_ONLY })
      expect(receipt.warnings).toEqual([])
      const saved = (await memory.list(scopeOf(id))).items.map(({ title, description, body }) => ({
        title,
        description,
        body,
      }))
      expect(saved).toHaveLength(2)
      expect(saved).toEqual(expect.arrayContaining(drafts))
    }
  })

  it('keeps a MEMORY.md someone wrote, reading it once', async () => {
    const dir = await makeTempDir()
    const zip = new JSZip()
    zip.file('ROLE.md', '# Helper')
    zip.file('memory/MEMORY.md', 'Tag releases after CI passes.')
    const zipPath = path.join(dir, 'helper.zip')
    await writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer' }))
    const { plan } = await inspectOfflineMigrationTarget(zipPath)
    expect(plan.bots[0]?.memories).toEqual([
      { filename: 'memory/MEMORY.md', content: 'Tag releases after CI passes.' },
    ])
  })
})

describe('a Bot memory too long for one entry (#12959)', () => {
  const note = 'One line per fact, newest first. Longer notes go in memory/<topic>.md.'
  const facts = (count: number) =>
    Array.from({ length: count }, (_, i) => `- Made-up fact ${i}: ${'x'.repeat(80)}`).join('\n')
  const scope = { layer: 'bot' as const, botId: 'bot-1' }

  /** Imports these files of a Bot into the real store, under a clock that stands still. */
  async function importMemories(
    files: Record<string, string>,
    { held = 0, refuse = 0, noIndex = false } = {},
  ) {
    const folder = await botFolder(await realpath(await makeTempDir()), 'long', {})
    await mkdir(path.join(folder, 'memory'))
    for (const [name, text] of Object.entries(files)) {
      await writeFile(path.join(folder, name), text)
    }
    const now = () => 1_800_000_000_000
    const memory = new MemoryService({
      root: path.join(folder, 'store'),
      log: () => {},
      projects: () => [],
      claudeAgents: () => [],
      now,
    })
    const layer = path.join(folder, 'store', 'bots', 'bot-1')
    await mkdir(layer, { recursive: true })
    for (let i = 0; i < held; i++) await writeFile(path.join(layer, `held-${i}.md`), 'Held.')
    // A folder where the index goes, so that writing the index fails after the entry's file.
    if (noIndex) await mkdir(path.join(layer, 'MEMORY.md'))
    let tried = 0
    const { service } = testService(folder, {
      now,
      saveBotMemory: async (at, id, draft, source, time) => {
        if (++tried === refuse) throw new Error('disk trouble')
        return memory.save(at, id, draft, source, time)
      },
    })
    const { plan } = await service.inspectOffline({ scanId: 'long', targetPath: folder })
    const receipt = await service.apply({ plan, options: BOTS_ONLY })
    const all = await memory.list(scope)
    const entries = all.filter((entry) => !entry.title.startsWith('Held '))
    return { receipt, entries, tried, bodies: entries.map((entry) => entry.body) }
  }

  it('lists every part in order, under titles of their own', async () => {
    const heading = `# ${'A made-up heading that runs long. '.repeat(3)}`
    const main = `${heading}\n${facts(900)}`
    const copy = `${heading}\n${facts(100)}`
    const { receipt, entries, bodies } = await importMemories({
      'MEMORY.md': main,
      'memory/copy.md': copy,
    })
    expect(entries.length).toBeGreaterThanOrEqual(12)
    expect(bodies.join('\n')).toBe(`${main}\n${copy}`)
    expect(entries.map((entry) => Number(/\((\d+)\)$/.exec(entry.title)?.[1]))).toEqual(
      entries.map((_, i) => i + 1),
    )
    expect(Math.max(...entries.map((entry) => entry.title.length))).toBeLessThanOrEqual(80)
    expect(receipt.botMemoriesImported).toBe(entries.length)
    expect(receipt.warnings).toEqual([])
  })

  it("describes an Orca MEMORY.md by its first fact, not by Orca's instruction line", async () => {
    const { entries } = await importMemories({
      'MEMORY.md': `# Memory\n${note}\n- First fact.\n- Second fact.`,
    })
    expect(entries.map(({ title, description }) => [title, description])).toEqual([
      ['Memory', '- First fact.'],
    ])
  })

  it('splits past 8,000 characters, also a single line', async () => {
    const whole = await importMemories({ 'MEMORY.md': 'y'.repeat(8_000) })
    expect(whole.entries.map((entry) => entry.title)).toEqual(['MEMORY'])
    const split = await importMemories({ 'MEMORY.md': 'y'.repeat(8_001) })
    expect(split.bodies).toEqual(['y'.repeat(8_000), 'y'])
  })

  it('makes no part of only a heading, or of only white space', async () => {
    const long = await importMemories({
      'MEMORY.md': `# Memory\n${note}\n- ${'z'.repeat(9_000)}`,
    })
    expect(long.bodies).toHaveLength(2)
    expect(long.bodies[0]).toContain('- zzz')
    const gap = await importMemories({ 'MEMORY.md': `Before.${'\n'.repeat(20_000)}After.` })
    expect(gap.bodies).toEqual(['Before.', 'After.'])
    expect(gap.entries.map((entry) => entry.title)).toEqual(['MEMORY (1)', 'MEMORY (2)'])
    const bare = await importMemories({ 'MEMORY.md': `# A\n${'\n'.repeat(8_000)}# B` })
    expect(bare.receipt.warnings).toEqual([])
    expect(bare.bodies).toEqual(['# A\u2026'])
  })

  it('takes no line break into a part, also a Windows one', async () => {
    const lines = ['a'.repeat(8_000), 'b'.repeat(8_000)]
    for (const newline of ['\n', '\r\n', '\n\n']) {
      const { bodies } = await importMemories({ 'MEMORY.md': lines.join(newline) })
      expect(bodies).toEqual(lines)
    }
  })

  it('drops a heading with nothing under it at a split', async () => {
    const fact = `- ${'z'.repeat(7_998)}`
    const { bodies } = await importMemories({ 'MEMORY.md': `${fact}\n## Empty section` })
    expect(bodies).toEqual([fact])
  })

  it('keeps what only looks like a heading after a split within a line', async () => {
    const parts = ['a'.repeat(8_000), '# Keep this fact.']
    const { bodies } = await importMemories({ 'MEMORY.md': parts.join('') })
    expect(bodies).toEqual(parts)
  })

  it('describes a later part by its first fact, not by a heading', async () => {
    const text = `${'y'.repeat(7_990)}\n## Made-up section\n- Later fact.\n- Another.`
    const { entries } = await importMemories({ 'MEMORY.md': text })
    expect(entries[1]?.description).toBe('- Later fact.')
  })

  it('falls back to the file name under a heading of only control characters', async () => {
    const { entries } = await importMemories({ 'memory/notes.md': '# \u0001\nA fact.' })
    expect(entries.map((entry) => entry.title)).toEqual(['notes'])
    const bare = await importMemories({ 'memory/notes.md': '\u0001\nA fact.' })
    expect(bare.entries.map((entry) => entry.description)).toEqual(['A fact.'])
  })

  it("leaves a long file with Kettu's header as one entry", async () => {
    const header = '---\ntitle: Kept\ndescription: As it was\nagent: null\nsession: null\n---\n'
    const { entries } = await importMemories({ 'memory/kept.md': header + facts(100) })
    expect(entries.map(({ title, description }) => [title, description])).toEqual([
      ['Kept', 'As it was'],
    ])
  })

  it('takes no part of a file whose secret lies across a split', async () => {
    const text = `${'y'.repeat(7_980)} ${FAKE_GITHUB_TOKEN} ${'y'.repeat(500)}`
    const { receipt, entries } = await importMemories({ 'MEMORY.md': text })
    expect(entries).toEqual([])
    expect(receipt.skippedItems.map((item) => item.category)).toEqual(['secret-memory'])
  })

  it('keeps the leading parts of a full memory, stops there and says what is missing', async () => {
    const text = facts(900)
    const files = { 'MEMORY.md': text, 'memory/after.md': 'A later note.' }
    const total = (await importMemories(files)).entries.length
    const { receipt, bodies, tried } = await importMemories(files, { held: 295 })
    expect(bodies).toHaveLength(5)
    expect(text.startsWith(bodies.join('\n'))).toBe(true)
    expect(tried).toBe(6)
    expect(receipt.warnings.map((warning) => warning.code)).toEqual(['bot_memory_full'])
    expect(receipt.warnings[0]?.message).toContain(`${total - 5} entries`)
    expect(receipt.warnings[0]?.message).toContain('MEMORY (6)')
  })

  it('leaves nothing behind of a part whose index could not be written', async () => {
    const { receipt, entries } = await importMemories(
      { 'MEMORY.md': facts(300) },
      { noIndex: true },
    )
    expect(entries).toEqual([])
    expect(receipt.botMemoriesImported).toBe(0)
    expect(new Set(receipt.warnings.map((warning) => warning.code))).toEqual(
      new Set(['bot_memory_skipped']),
    )
  })

  it('names the part that could not be saved, and goes on', async () => {
    const { receipt, entries } = await importMemories({ 'MEMORY.md': facts(300) }, { refuse: 2 })
    expect(entries.map((entry) => entry.title)).toEqual(['MEMORY (1)', 'MEMORY (3)', 'MEMORY (4)'])
    expect(receipt.warnings.map((warning) => warning.message)).toEqual(['MEMORY (2): disk trouble'])
  })
})

describe('what a migration could not import (#8873)', () => {
  it('counts and names every project and session left out, with the reason', async () => {
    const dir = await realpath(await makeTempDir())
    const gone = path.join(dir, 'gone')
    const { service } = testService(dir, {
      listProjects: () => [{ name: 'here', path: dir } as Project],
      addProject: async () => {
        throw new Error('not allowed')
      },
      importSession: async () => {
        throw new Error('no history')
      },
    })
    const refused = path.join(dir, 'refused')
    await mkdir(refused)
    const project = (name: string, at: string) => ({
      id: name,
      source: 'orca' as const,
      name,
      path: at,
      worktreePaths: [],
    })
    const session = (title: string, cwd: string): MigratedSession => ({
      dedupeKey: title,
      source: 'orca',
      harnessId: 'claude-code',
      canonicalConfigDir: null,
      nativeSessionId: title,
      title,
      cwd,
      projectRoot: cwd,
      externalWorktree: false,
      tier: 'A',
    })
    const plan: MigrationPlanV1 = {
      schemaVersion: 1,
      migratorVersion: '0.1.0',
      generatedAt: '2026-12-21T00:00:00.000Z',
      sources: [],
      projects: [project('here', dir), project('gone', gone), project('refused', refused)],
      sessions: [session('Lost', gone), session('Broken', dir)],
      bots: [],
      repoInitScripts: [],
      skipped: [],
      warnings: [],
    }
    const receipt = await service.apply({
      plan,
      options: { ...SESSIONS_ONLY, importProjects: true },
    })
    expect(receipt).toMatchObject({
      projectsAdded: 0,
      projectsSkipped: 1,
      projectsFailed: 2,
      sessionsImported: 0,
      sessionsFailed: 2,
    })
    expect(receipt.warnings.map((w) => [w.label, w.message])).toEqual([
      ['gone', expect.stringContaining(gone)],
      ['refused', 'not allowed'],
      ['Lost', 'None of its messages could be read.'],
      ['Broken', 'no history'],
    ])
  })
})

describe('where a Bot package keeps its files (#9103)', () => {
  type Files = Record<string, string>
  const INDEX = `# Memory\n\n${MEMORY_INDEX_NOTE}\n\n- [a] A\n`
  const inOuter = (files: Files): Files =>
    Object.fromEntries(Object.entries(files).map(([name, text]) => [`Helper/${name}`, text]))

  async function writeZip(files: Files): Promise<string> {
    const zip = new JSZip()
    for (const [name, text] of Object.entries(files)) {
      zip.file(name, text, { createFolders: false })
    }
    const zipPath = path.join(await makeTempDir(), 'package.zip')
    await writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer' }))
    return zipPath
  }

  async function writeFolder(files: Files): Promise<string> {
    const folder = path.join(await makeTempDir(), 'package')
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(folder, name)
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, text)
    }
    return folder
  }

  async function inspect(targetPath: string) {
    const bot = (await inspectOfflineMigrationTarget(targetPath)).plan.bots[0]!
    return {
      name: bot.name,
      role: bot.roleMarkdown,
      roleSource: bot.roleSource,
      memories: Object.fromEntries(bot.memories.map((m) => [m.filename, m.content])),
    }
  }

  const BOT: Files = {
    'bot.json': '{"name":"Real"}',
    'ROLE.md': '# Real',
    'MEMORY.md': 'Written by hand.',
    'memory/a.md': 'A fact.',
  }
  const REAL = {
    name: 'Real',
    role: '# Real',
    roleSource: 'ROLE.md',
    memories: { 'MEMORY.md': 'Written by hand.', 'memory/a.md': 'A fact.' },
  }
  const NESTED: Files = {
    'docs/MEMORY.md': 'Not the memory.',
    'docs/ROLE.md': '# Not the role',
    'docs/SOUL.md': '# Not the soul',
    'docs/bot.json': '{"name":"Wrong"}',
    'docs/memory/MEMORY.md': 'Not the memory either.',
  }
  const DOCS_ONLY = { ...NESTED, 'other/notes.md': 'Notes.' }

  it.each<[string, Files, object]>([
    ['the root, not a folder in it', { ...NESTED, ...BOT }, REAL],
    ['the only outer folder, not one in it', inOuter({ ...NESTED, ...BOT }), REAL],
    [
      'the outer folder beside what the system adds',
      { '__MACOSX/Helper/._ROLE.md': 'x', '.DS_Store': 'x', ...inOuter(BOT) },
      REAL,
    ],
    [
      'the root when the outer folder has them too',
      { 'Helper/ROLE.md': '# Wrong', 'Helper/MEMORY.md': 'Wrong.', ...BOT },
      REAL,
    ],
    [
      'names in another case',
      { 'Bot.json': '{"name":"Real"}', 'role.md': '# Real', 'memory.md': 'By hand.' },
      { ...REAL, memories: { 'MEMORY.md': 'By hand.' } },
    ],
    [
      'the root without its generated index',
      { ...NESTED, ...BOT, 'MEMORY.md': INDEX },
      { ...REAL, memories: { 'memory/a.md': 'A fact.' } },
    ],
    [
      'the outer folder without its generated index',
      inOuter({ ...BOT, 'MEMORY.md': INDEX }),
      { ...REAL, memories: { 'memory/a.md': 'A fact.' } },
    ],
  ])('reads %s', async (_what, files, expected) => {
    expect(await inspect(await writeZip(files))).toEqual(expected)
    expect(await inspect(await writeFolder(files))).toEqual(expected)
  })

  it.each<[string, Files]>([
    ['two folders', DOCS_ONLY],
    ['two folders deep', { 'a/b/ROLE.md': '# Deep', 'a/b/bot.json': '{}' }],
    ['the workspace folder', { 'space/ROLE.md': '# Workspace' }],
    ['the memory folder', { 'memory/ROLE.md': '# Memory' }],
  ])('finds no Bot in %s', async (_what, files) => {
    for (const target of [await writeZip(files), await writeFolder(files)]) {
      await expect(inspectOfflineMigrationTarget(target)).rejects.toThrow('does not contain')
    }
  })

  it('reads Windows separators and a leading ./ in an archive', async () => {
    const windows = Object.fromEntries(
      Object.entries(inOuter({ ...NESTED, ...BOT })).map(([name, text]) => [
        `.\\${name.replaceAll('/', '\\')}`,
        text,
      ]),
    )
    expect(await inspect(await writeZip(windows))).toEqual(REAL)
    const dotted = Object.fromEntries(
      Object.entries(BOT).map(([name, text]) => [`./${name}`, text]),
    )
    expect(await inspect(await writeZip(dotted))).toEqual(REAL)
  })

  it('restores the workspace from the outer folder it read the Bot from', async () => {
    const files = inOuter({ ...BOT, 'space/guide.md': '# Guide' })
    for (const target of [await writeZip(files), await writeFolder(files)]) {
      const { plan, botSource } = await inspectOfflineMigrationTarget(target)
      expect(plan.bots[0]?.workspaceFileCount).toBe(1)
      const extracted = await extractBotWorkspaceFilesFromTarget(botSource!.path, 'Real')
      expect(extracted.files.map((file) => file.path)).toEqual(['guide.md'])
    }
  })

  it('never follows a link out of the chosen folder', async () => {
    const outside = await writeFolder(BOT)
    const linkedFolder = await writeFolder({ 'notes.txt': 'x' })
    await symlink(outside, path.join(linkedFolder, 'Helper'), 'junction')
    await expect(inspectOfflineMigrationTarget(linkedFolder)).rejects.toThrow('does not contain')

    const linkedFile = await writeFolder({ 'Helper/notes.txt': 'x' })
    await symlink(path.join(outside, 'ROLE.md'), path.join(linkedFile, 'Helper', 'ROLE.md'))
    await expect(inspectOfflineMigrationTarget(linkedFile)).rejects.toThrow('does not contain')
  })

  it.each<[string, (files: Files) => Files]>([
    ['the root', (files) => files],
    ['the outer folder', inOuter],
  ])('takes memories and workspace files only from the Bot in %s (#9336)', async (_what, at) => {
    const files = {
      ...at({
        ...BOT,
        'space/guide.md': '# Guide',
        'space/docs/space/deep.md': '# Deep',
        'space/._guide.md': 'x',
        'memory/._a.md': 'x',
        'docs/memory/notes.md': 'Not a memory.',
        'docs/space/other.md': '# Not the workspace',
      }),
      '__MACOSX/Helper/memory/._a.md': 'x',
      '__MACOSX/Helper/space/._guide.md': 'x',
      '__MACOSX/Helper/space/guide.md': 'x',
    }
    for (const target of [await writeZip(files), await writeFolder(files)]) {
      expect(await inspect(target)).toEqual(REAL)
      const { plan, botSource } = await inspectOfflineMigrationTarget(target)
      expect(plan.bots[0]).toMatchObject({ workspaceFileCount: 2, workspaceMarkdownCount: 2 })
      const extracted = await extractBotWorkspaceFilesFromTarget(botSource!.path, 'Real')
      expect(extracted.files.map((file) => file.path).sort()).toEqual([
        'docs/space/deep.md',
        'guide.md',
      ])
    }
  })

  it('names the folders when more than one holds a Bot (#9336)', async () => {
    const files = { 'One/ROLE.md': '# One', 'Two/bot.json': '{}', 'docs/notes.md': 'Notes.' }
    for (const target of [await writeZip(files), await writeFolder(files)]) {
      await expect(inspectOfflineMigrationTarget(target)).rejects.toThrow('One, Two')
    }
  })

  it('follows no link inside the Bot folder either (#9336)', async () => {
    const folder = await writeFolder({ ...BOT, 'docs/notes.md': 'x', 'space/guide.md': '# Guide' })
    await symlink(path.join(folder, 'docs', 'notes.md'), path.join(folder, 'memory', 'notes.md'))
    await symlink(path.join(folder, 'docs'), path.join(folder, 'space', 'docs'), 'junction')
    const { plan, botSource } = await inspectOfflineMigrationTarget(folder)
    expect(plan.bots[0]).toMatchObject({ workspaceFileCount: 1, zipTraversalRejectedCount: 2 })
    expect((await inspect(folder)).memories).toEqual(REAL.memories)
    const extracted = await extractBotWorkspaceFilesFromTarget(botSource!.path, 'Real')
    expect(extracted.files.map((file) => file.path)).toEqual(['guide.md'])
  })
})

describe('projects one migration names twice (#9362)', () => {
  it('previews what it then does, apart from what Kettu already had', async () => {
    const dir = await realpath(await makeTempDir())
    const at = (name: string): string => path.join(dir, name)
    for (const name of ['had', 'new']) await mkdir(at(name))
    await symlink(at('had'), at('had-alias'), 'junction')
    await symlink(at('new'), at('new-alias'), 'junction')
    await symlink(dir, at('all'), 'junction')

    const paths = [
      at('had-alias'),
      at('had'),
      at('new'),
      at('new-alias'),
      at('new') + path.sep,
      at('gone'),
      at('gone') + path.sep,
      path.join(at('all'), 'gone'),
    ]
    // Only a file system that ignores case finds the folder under this name.
    const anyCase = await stat(at('NEW')).then(
      () => true,
      () => false,
    )
    if (anyCase) paths.push(at('NEW'))
    const plan: MigrationPlanV1 = {
      schemaVersion: 1,
      migratorVersion: '0.1.0',
      generatedAt: '2026-12-21T00:00:00.000Z',
      sources: [],
      projects: paths.map((folder, i) => ({
        id: `p${i}`,
        source: 'orca',
        name: `p${i}`,
        path: folder,
        worktreePaths: [],
      })),
      sessions: [],
      bots: [],
      repoInitScripts: [],
      skipped: [],
      warnings: [],
    }
    const added: string[] = []
    const { service } = testService(dir, {
      listProjects: () => [{ name: 'had', path: at('had') } as Project],
      addProject: async (folder) => {
        added.push(folder)
        return { name: 'new', path: folder } as Project
      },
    })
    const projectsRepeated = paths.length - 3
    expect(await service.buildSummary(plan)).toMatchObject({
      projectsTotal: 3,
      projectsNew: 2,
      projectsAlreadyAdded: 1,
      projectsRepeated,
      projectNames: ['p0', 'p2', 'p5'],
    })
    const options = { ...BOTS_ONLY, importBots: false, importProjects: true }
    expect(await service.apply({ plan, options })).toMatchObject({
      projectsAdded: 1,
      projectsSkipped: 1,
      projectsRepeated,
      projectsFailed: 1,
    })
    expect(added).toEqual([at('new')])
  })
})

describe('workspace file count limit reporting', () => {
  it('reports real count and skipped overflow files for both folder and .zip imports', async () => {
    const dir = await makeTempDir()
    const totalFiles = 205
    const folder = path.join(dir, 'many-files-bot')
    await mkdir(path.join(folder, 'space'), { recursive: true })
    await writeFile(path.join(folder, 'ROLE.md'), '# Many Files\n')

    const zip = new JSZip()
    zip.file('ROLE.md', '# Many Files\n')
    for (let i = 1; i <= totalFiles; i++) {
      const name = `file-${String(i).padStart(3, '0')}.md`
      await writeFile(path.join(folder, 'space', name), `content ${i}\n`)
      zip.file(`space/${name}`, `content ${i}\n`)
    }
    const zipPath = path.join(dir, 'many-files-bot.zip')
    await writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer' }))

    for (const target of [folder, zipPath]) {
      const inspected = await inspectOfflineMigrationTarget(target)
      const bot = inspected.plan.bots[0]!
      expect(bot.workspaceFileCount).toBe(totalFiles)
      expect(bot.workspaceMarkdownCount).toBe(totalFiles)
      const previewOverflow = inspected.plan.skipped.filter((s) => s.category === 'unsupported')
      expect(previewOverflow).toHaveLength(5)
      expect(previewOverflow.map((s) => s.path)).toEqual([
        'file-201.md',
        'file-202.md',
        'file-203.md',
        'file-204.md',
        'file-205.md',
      ])

      const extracted = await extractBotWorkspaceFilesFromTarget(target, 'Many Files')
      expect(extracted.files).toHaveLength(200)
      const extractOverflow = extracted.skipped.filter((s) => s.category === 'unsupported')
      expect(extractOverflow).toHaveLength(5)
      expect(extractOverflow.map((s) => s.path)).toEqual([
        'file-201.md',
        'file-202.md',
        'file-203.md',
        'file-204.md',
        'file-205.md',
      ])

      const { service, written } = testService(dir)
      const preview = await service.inspectOffline({ scanId: 's-many', targetPath: target })
      const receipt = await service.apply({
        plan: preview.plan,
        offlineHandle: preview.offlineHandle,
        options: BOTS_ONLY,
      })
      expect(written).toHaveLength(200)
      const receiptOverflow = receipt.skippedItems.filter((s) => s.category === 'unsupported')
      expect(receiptOverflow).toHaveLength(5)
    }
  })
})

describe('offline Bot preview contract limits (#11969)', () => {
  it('rejects a Bot folder with more than 500 memories in preview with item and limit', async () => {
    const dir = await makeTempDir()
    const folder = path.join(dir, 'many-memories-bot')
    await mkdir(path.join(folder, 'memory'), { recursive: true })
    await writeFile(path.join(folder, 'ROLE.md'), '# Many Memories\n')
    for (let i = 1; i <= 501; i++) {
      await writeFile(
        path.join(folder, 'memory', `m-${String(i).padStart(3, '0')}.md`),
        `note ${i}\n`,
      )
    }

    await expect(inspectOfflineMigrationTarget(folder)).rejects.toThrow(/memor.*500|500.*记忆/i)
  })

  it('rejects Bot packages with more than 200 routines or skills in preview', async () => {
    const dir = await makeTempDir()
    const routinesFolder = path.join(dir, 'many-routines-bot')
    await mkdir(routinesFolder, { recursive: true })
    const manyRoutines = Array.from({ length: 201 }, (_, i) => ({
      name: `Routine ${i + 1}`,
      schedule: '0 9 * * *',
    }))
    await writeFile(
      path.join(routinesFolder, 'bot.json'),
      JSON.stringify({ name: 'Routines Bot', routines: manyRoutines }),
    )
    const routinesZip = path.join(dir, 'many-routines-bot.zip')
    const rZip = new JSZip()
    rZip.file('bot.json', JSON.stringify({ name: 'Routines Bot', routines: manyRoutines }))
    await writeFile(routinesZip, await rZip.generateAsync({ type: 'nodebuffer' }))

    for (const target of [routinesFolder, routinesZip]) {
      await expect(inspectOfflineMigrationTarget(target)).rejects.toThrow(/routine.*200|200.*定时/i)
    }

    const skillsFolder = path.join(dir, 'many-skills-bot')
    await mkdir(skillsFolder, { recursive: true })
    const manySkills = Array.from({ length: 201 }, (_, i) => `skill-${i + 1}`)
    await writeFile(
      path.join(skillsFolder, 'bot.json'),
      JSON.stringify({ name: 'Skills Bot', skillRefs: manySkills }),
    )
    const skillsZip = path.join(dir, 'many-skills-bot.zip')
    const sZip = new JSZip()
    sZip.file('bot.json', JSON.stringify({ name: 'Skills Bot', skillRefs: manySkills }))
    await writeFile(skillsZip, await sZip.generateAsync({ type: 'nodebuffer' }))

    for (const target of [skillsFolder, skillsZip]) {
      await expect(inspectOfflineMigrationTarget(target)).rejects.toThrow(/skill.*200|200.*技能/i)
    }

    const diskSkillsFolder = path.join(dir, 'many-disk-skills-bot')
    await mkdir(path.join(diskSkillsFolder, '.agents', 'skills'), { recursive: true })
    await writeFile(path.join(diskSkillsFolder, 'ROLE.md'), '# Many Disk Skills\n')
    for (let i = 1; i <= 201; i++) {
      await mkdir(
        path.join(diskSkillsFolder, '.agents', 'skills', `s-${String(i).padStart(3, '0')}`),
      )
    }
    await expect(inspectOfflineMigrationTarget(diskSkillsFolder)).rejects.toThrow(
      /skill.*200|200.*技能/i,
    )
  })

  it('keeps over-long Bot handles consistent between preview and apply', async () => {
    const dir = await makeTempDir()
    const longHandle = 'a'.repeat(300)
    const folder = path.join(dir, 'long-handle-bot')
    await mkdir(path.join(folder, 'space'), { recursive: true })
    await writeFile(path.join(folder, 'ROLE.md'), '# Long Handle\n')
    await writeFile(path.join(folder, 'space', 'note.md'), 'workspace file\n')
    await writeFile(
      path.join(folder, 'bot.json'),
      JSON.stringify({ name: 'Long Handle Bot', handle: longHandle }),
    )

    const zipPath = path.join(dir, 'long-handle-bot.zip')
    const zip = new JSZip()
    zip.file('ROLE.md', '# Long Handle\n')
    zip.file('space/note.md', 'workspace file\n')
    zip.file('bot.json', JSON.stringify({ name: 'Long Handle Bot', handle: longHandle }))
    await writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer' }))

    for (const target of [folder, zipPath]) {
      const { service, written } = testService(dir)
      const preview = await service.inspectOffline({ scanId: 's-long', targetPath: target })
      const bot = preview.plan.bots[0]!
      expect(bot.id.length).toBeLessThanOrEqual(256)
      expect(bot.handle.length).toBeLessThanOrEqual(128)
      expect(preview.offlineHandle).toBeTruthy()

      const receipt = await service.apply({
        plan: preview.plan,
        offlineHandle: preview.offlineHandle,
        options: {
          ...BOTS_ONLY,
          botOverrides: [{ botId: bot.id, name: 'Imported Long Bot' }],
        },
      })
      expect(receipt.botsCreated).toBe(1)
      expect(written).toHaveLength(1)
    }
  })

  it('batches projects.changed notifications into one final emission during bulk migration.apply (#12487)', async () => {
    const dir = await makeTempDir()
    const folders: string[] = []
    for (let i = 1; i <= 5; i++) {
      const folder = path.join(dir, `proj-${i}`)
      await mkdir(folder, { recursive: true })
      folders.push(folder)
    }

    const batcher = createProjectChangeBatcher()
    const snapshots: string[][] = []
    const onProjectsChanged = batcher.wrap((projects: Project[]) => {
      snapshots.push(projects.map((p) => p.path))
    })

    const stored: Project[] = []
    const { service } = testService(dir, {
      listProjects: () => [...stored],
      addProject: async (folderPath) => {
        const added: Project = {
          path: folderPath,
          name: path.basename(folderPath),
          missing: false,
          lastOpenedAt: Date.now(),
          pinnedAt: null,
          archivedAt: null,
          order: null,
        }
        stored.push(added)
        onProjectsChanged([...stored])
        return added
      },
      batchProjectChanges: (fn) => batcher.run(fn),
    })

    const plan: MigrationPlanV1 = {
      schemaVersion: 1,
      migratorVersion: '0.1.0',
      generatedAt: '2026-12-27T00:00:00.000Z',
      sources: [
        {
          source: 't3',
          label: 'T3 Code',
          detected: true,
          inspectedPaths: [dir],
          foundPaths: [dir],
        },
      ],
      projects: folders.map((folder, index) => ({
        id: `p-${index + 1}`,
        source: 't3',
        path: folder,
        name: `proj-${index + 1}`,
        worktreePaths: [],
      })),
      sessions: [],
      bots: [],
      repoInitScripts: [],
      skipped: [],
      warnings: [],
    }

    const receipt = await service.apply({
      plan,
      options: {
        importProjects: true,
        importSessions: false,
        importBots: false,
        importRepoInitScripts: false,
        clearCacheAfter: false,
      },
    })
    expect(receipt.projectsAdded).toBe(5)
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]).toHaveLength(5)

    // Re-applying with all projects already registered emits zero redundant notifications.
    const second = await service.apply({
      plan,
      options: {
        importProjects: true,
        importSessions: false,
        importBots: false,
        importRepoInitScripts: false,
        clearCacheAfter: false,
      },
    })
    expect(second.projectsSkipped).toBe(5)
    expect(snapshots).toHaveLength(1)
  })

  it('normalizes bare Windows drive-root paths (D:) to D:\\ before addProject and deduplicates drive roots (#12490)', async () => {
    const dir = await makeTempDir()
    const addedPaths: string[] = []
    const importedSessions: { projectPath?: string | null; overrideCwd?: string }[] = []
    const { service } = testService(dir, {
      platform: 'win32',
      dirExists: async (folderPath) => folderPath === 'D:\\' || folderPath === 'E:\\',
      listProjects: () => [
        {
          path: 'E:\\',
          name: 'E:',
          missing: false,
          lastOpenedAt: 1,
          pinnedAt: null,
          archivedAt: null,
          order: null,
        },
      ],
      addProject: async (folderPath) => {
        expect(folderPath).toMatch(/^[A-Za-z]:\\/)
        addedPaths.push(folderPath)
        return {
          path: folderPath,
          name: folderPath,
          missing: false,
          lastOpenedAt: 1,
          pinnedAt: null,
          archivedAt: null,
          order: null,
        }
      },
      importSession: async (params) => {
        importedSessions.push({
          projectPath: params.projectPath,
          overrideCwd: params.overrideCwd,
        })
        return {
          id: 'sess-drive-1',
          agentId: params.agentId,
          projectPath: params.projectPath ?? '',
        } as unknown as SessionSummary
      },
    })

    const plan: MigrationPlanV1 = {
      schemaVersion: 1,
      migratorVersion: '0.1.0',
      generatedAt: '2026-12-27T00:00:00.000Z',
      sources: [
        {
          source: 't3',
          label: 'T3 Code',
          detected: true,
          inspectedPaths: ['C:\\Users\\me\\.t3'],
          foundPaths: ['C:\\Users\\me\\.t3'],
        },
      ],
      projects: [
        { id: 'p-bare', source: 't3', name: 'D:\\', path: 'D:', worktreePaths: [] },
        { id: 'p-root', source: 't3', name: 'D:\\', path: 'D:\\', worktreePaths: [] },
        { id: 'p-existing', source: 't3', name: 'E:\\', path: 'E:', worktreePaths: [] },
      ],
      sessions: [
        {
          dedupeKey: 'codex\0\0drive-sess-1',
          source: 't3',
          harnessId: 'codex',
          canonicalConfigDir: null,
          nativeSessionId: 'drive-sess-1',
          title: 'Drive root thread',
          cwd: 'D:',
          projectRoot: 'D:',
          externalWorktree: false,
          tier: 'C',
          transcript: [{ role: 'user', text: 'hello from D:\\' }],
        },
      ],
      bots: [],
      repoInitScripts: [],
      skipped: [],
      warnings: [],
    }

    const summary = await service.buildSummary(plan)
    expect(summary.projectsTotal).toBe(2)
    expect(summary.projectsNew).toBe(1)
    expect(summary.projectsAlreadyAdded).toBe(1)
    expect(summary.projectsRepeated).toBe(1)

    const receipt = await service.apply({
      plan,
      options: {
        importProjects: true,
        importSessions: true,
        importBots: false,
        importRepoInitScripts: false,
        clearCacheAfter: false,
      },
    })
    expect(receipt.projectsAdded).toBe(1)
    expect(receipt.projectsRepeated).toBe(1)
    expect(receipt.projectsSkipped).toBe(1)
    expect(receipt.projectsFailed).toBe(0)
    expect(receipt.errors).toEqual([])
    expect(addedPaths).toEqual(['D:\\'])
    expect(importedSessions).toEqual([{ projectPath: 'D:\\', overrideCwd: 'D:\\' }])
  })

  it('emits throttled apply progress events and supports cancelling the remaining queue (#13927)', async () => {
    const dir = await makeTempDir()
    const repoDir = path.join(dir, 'repo')
    await mkdir(repoDir, { recursive: true })

    const events: MigrationProgressEvent[] = []
    let nowMs = 1_000
    let imported = 0
    let clearCacheCalled = false
    let serviceRef: MigrationService | null = null

    const { service } = testService(dir, {
      now: () => nowMs,
      onProgress: (event) => events.push(event),
      runner: {
        clearCache: async () => {
          clearCacheCalled = true
          return true
        },
        cancelScan: () => false,
        dispose: () => {},
        getCacheStatus: async () => ({
          cached: true,
          version: '0.1.1',
          sizeBytes: 1000,
          sha256: 'a'.repeat(64),
          verified: true,
          updatedAt: null,
        }),
        canMigrate: () => true,
      } as unknown as MigratorRunner,
      importSession: async (params) => {
        nowMs += 200
        imported += 1
        if (imported === 2) {
          expect(serviceRef?.cancelApply('apply-cancel-1')).toEqual({ cancelled: true })
        }
        return {
          id: `sess-${imported}`,
          agentId: params.agentId,
          projectPath: params.projectPath ?? repoDir,
        } as unknown as SessionSummary
      },
    })
    serviceRef = service

    const makePlan = (count: number): MigrationPlanV1 => ({
      schemaVersion: 1,
      migratorVersion: '0.1.1',
      generatedAt: '2026-12-29T00:00:00.000Z',
      sources: [
        {
          source: 't3',
          label: 'T3 Code',
          detected: true,
          inspectedPaths: [dir],
          foundPaths: [dir],
        },
      ],
      projects: [],
      sessions: Array.from({ length: count }, (_, i) => ({
        dedupeKey: `codex\0\0sess-${i + 1}`,
        source: 't3' as const,
        harnessId: 'codex',
        canonicalConfigDir: null,
        nativeSessionId: `sess-${i + 1}`,
        title: `Session ${i + 1}`,
        cwd: repoDir,
        projectRoot: repoDir,
        externalWorktree: false,
        tier: 'C' as const,
        transcript: [{ role: 'user' as const, text: `hello ${i + 1}` }],
      })),
      bots: [],
      repoInitScripts: [],
      skipped: [],
      warnings: [],
    })

    // 1. Cancelling mid-apply stops after the active item, preserves earlier imports, and keeps cache.
    const cancelledReceipt = await service.apply({
      applyId: 'apply-cancel-1',
      plan: makePlan(5),
      options: {
        importProjects: false,
        importSessions: true,
        importBots: false,
        importRepoInitScripts: false,
        clearCacheAfter: true,
      },
    })
    expect(cancelledReceipt.cancelled).toBe(true)
    expect(cancelledReceipt.sessionsImported).toBe(2)
    expect(cancelledReceipt.sessionsFailed).toBe(0)
    expect(cancelledReceipt.cacheCleared).toBe(false)
    expect(clearCacheCalled).toBe(false)
    expect(events[0]).toMatchObject({
      scanId: 'apply-cancel-1',
      stage: 'applying',
      phase: 'sessions',
      processed: 0,
      total: 5,
    })
    expect(events.at(-1)).toMatchObject({
      scanId: 'apply-cancel-1',
      stage: 'cancelled',
      processed: 2,
      total: 5,
      succeeded: 2,
    })
    expect(service.cancelApply('apply-cancel-1')).toEqual({ cancelled: false })

    // 2. Completing a full apply emits done progress at 100% and clears cache.
    events.length = 0
    imported = 10
    const completed = await service.apply({
      applyId: 'apply-done-1',
      plan: makePlan(2),
      options: {
        importProjects: false,
        importSessions: true,
        importBots: false,
        importRepoInitScripts: false,
        clearCacheAfter: true,
      },
    })
    expect(completed.cancelled).toBeUndefined()
    expect(completed.sessionsImported).toBe(2)
    expect(completed.cacheCleared).toBe(true)
    expect(events.at(-1)).toMatchObject({
      scanId: 'apply-done-1',
      stage: 'done',
      percent: 100,
      processed: 2,
      total: 2,
      succeeded: 2,
    })
  })
})
