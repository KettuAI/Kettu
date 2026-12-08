import { chmod, mkdir, realpath, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { InstallOptions, InstalledAdapter } from '../adapter-install'
import type { ArchiveInstallOptions, InstalledArchive } from '../archive-install'
import type { ExitInfo } from '../agent-process'
import { AgentManager, type AgentTimings, type LaunchedAgent } from '../agents'
import { ANTIGRAVITY } from '../agents/antigravity'
import { CLAUDE_CODE } from '../agents/claude-code'
import { CODEWHALE } from '../agents/codewhale'
import { CODEX } from '../agents/codex'
import { FAST_AGENT } from '../agents/fast-agent'
import { MINION } from '../agents/minion'
import { archiveKey } from '../binary-install'
import type { AgentDefinition } from '../catalog'
import { Diagnostics } from '../diagnostics'
import type { SignedManifest } from '../harness-manifest'
import { parseBundled } from '../harness-versions'
import { CliVersions } from '../installed-cli'
import { parseRegistry, type RegistryAgents } from '../registry'
import { TextRing } from '../ring'
import { EnvironmentService } from '../shell-env'
import {
  agentUpdatesFile,
  registryListingFile,
  type AgentUpdatesFile,
  type HarnessManifestFile,
} from '../storage'
import { inProcessLauncher, loadFakeAgent } from '../testing/harness'
import { manifestDocument, manifestSigner } from '../testing/manifest'
import { tempFolder } from '../testing/temp'
import { readUvxVersion, writeUvxVersion } from '../uvx-install'

const PACKAGE = '@google/gemini-cli'

const DEF: AgentDefinition = {
  id: 'gemini',
  name: 'Gemini CLI',
  registryId: 'gemini',
  launch: { kind: 'package', package: PACKAGE, args: ['--acp'] },
  install: { hint: 'detect.hint.node', url: 'https://nodejs.org/en/download' },
}

/** The same package as a vendor's own, which the Registry does not list as Kettu installs it. */
const VENDOR: AgentDefinition = {
  ...DEF,
  launch: { kind: 'package', package: PACKAGE, args: ['--acp'], fromVendor: true },
}

const signer = manifestSigner()
const KETTU_VERSION = '0.1.9'

/** A signed manifest for the harness, at `sequence`, with one rule for every Kettu version. */
function manifest(sequence: number, rule: Record<string, unknown>): SignedManifest {
  return signer.sign(manifestDocument(sequence, { gemini: [{ kettu: '*', ...rule }] }))
}

function listing(version: string): RegistryAgents {
  const agents = [
    { id: 'gemini', version, distribution: { npx: { package: `${PACKAGE}@${version}` } } },
  ]
  return parseRegistry({ agents })!
}

/** A complete npm install of the package, as Kettu records one, written straight to disk. */
async function writeInstall(root: string, version: string): Promise<InstalledAdapter> {
  const dir = path.join(root, 'gemini', version)
  const packageDir = path.join(dir, 'node_modules', PACKAGE)
  await mkdir(packageDir, { recursive: true })
  await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ bin: 'cli.js' }))
  await writeFile(path.join(packageDir, 'cli.js'), '')
  const installedAt = Date.now()
  const record = { package: PACKAGE, version, node: null, npm: null, installedAt }
  await writeFile(path.join(dir, 'installed.json'), JSON.stringify(record))
  return { version, dir, entry: path.join(packageDir, 'cli.js'), installedAt }
}

/** A process that exits before it answers `initialize`, as a broken release does. */
function brokenRun(): LaunchedAgent {
  const exit: ExitInfo = { code: 1, signal: null }
  return {
    pid: null,
    startedAt: Date.now(),
    transport: {
      kind: 'messages',
      stream: { readable: new ReadableStream(), writable: new WritableStream() },
      close: () => {},
    },
    exited: Promise.resolve(exit),
    hasExited: true,
    stop: async () => exit,
    kill: async () => {},
  }
}

interface Setup {
  def?: AgentDefinition
  installed?: string[]
  ran?: string
  live?: string
  bundled?: string
  autoUpdate?: false
  broken?: string
  /** The manifest the download service sends, signed or not. */
  manifest?: unknown
  /** The manifest kept from an earlier run. */
  kept?: SignedManifest
  /** The manifest the build bundles. */
  bundledManifest?: SignedManifest
  /** Local mode or GitHub only: the download service is not asked. */
  noDownloads?: true
}

async function manager(setup: Setup) {
  const root = await tempFolder('kettu-versions-')
  for (const version of setup.installed ?? []) await writeInstall(root, version)
  const installs: string[] = []
  const launches: (string | undefined)[] = []
  const statuses: AgentStatus[] = []
  let remembered: AgentUpdatesFile | null = null
  const base = inProcessLauncher(await loadFakeAgent())
  const settings: HostSettings = {
    locale: 'en',
    initialSetupDone: true,
    agents: {
      gemini: { enabled: true, ...(setup.autoUpdate === false ? { autoUpdate: false } : {}) },
    },
    addedAgents: [],
    disabledAgents: [],
    proxy: DEFAULT_SETTINGS.proxy,
    git: DEFAULT_SETTINGS.git,
    mcp: DEFAULT_SETTINGS.mcp,
    marketplace: DEFAULT_SETTINGS.marketplace,
    startModes: DEFAULT_SETTINGS.startModes,
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: null,
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: !setup.noDownloads,
  }
  const def = setup.def ?? DEF
  const vendor = def.launch.kind === 'package' && !!def.launch.fromVendor
  const platform = process.platform === 'win32' ? 'win32' : process.platform
  const nodeRuntime = { command: process.execPath, env: {} }
  let manifestReads = 0
  let kept: HarnessManifestFile | null = null
  const agents = new AgentManager({
    catalog: [def],
    platform,
    nodeRuntime,
    appVersion: KETTU_VERSION,
    env: new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { PATH: '' },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({
        nodeVersion: '24.0.0',
        npmPath: '/kettu/npm',
        nodePath: '/kettu/node',
      }),
    }),
    diagnostics: new Diagnostics(),
    launcher: {
      launch: (def, spec, env, output) => {
        launches.push(spec.version)
        return spec.version === setup.broken ? brokenRun() : base.launch(def, spec, env, output)
      },
    },
    settings: () => settings,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    bundled: parseBundled({
      registry: vendor
        ? { agents: [] }
        : { agents: [...listing(setup.bundled ?? '1.0.0').values()] },
      ...(vendor ? { kettu: { gemini: { version: setup.bundled ?? '1.0.0' } } } : {}),
      ...(setup.bundledManifest ? { manifest: setup.bundledManifest } : {}),
    }),
    fetchRegistry: async () => {
      if (!setup.live) throw new Error('offline')
      return listing(setup.live)
    },
    manifestKeys: [signer.key],
    fetchManifest: async () => {
      manifestReads++
      if (setup.manifest === undefined) throw new Error('offline')
      return JSON.stringify(setup.manifest)
    },
    rememberManifest: (file) => (kept = file),
    // A vendor's package asks npm for its updates, which these tests leave unanswered.
    fetchLatest: async () => {
      throw new Error('offline')
    },
    install: async (options: InstallOptions) => {
      installs.push(options.version)
      return writeInstall(root, options.version)
    },
    status: (status) => statuses.push(status),
    processes: () => {},
    authCommands: () => {},
    rememberUpdates: (file) => (remembered = file),
  })
  if (setup.kept) agents.restoreManifest({ version: 1, readAt: 1, ...setup.kept })
  if (setup.ran) {
    agents.restoreUpdates({
      version: 1,
      agents: { gemini: { checkedAt: null, attemptedAt: null, latest: null, ran: setup.ran } },
    })
  }
  const status = (): AgentStatus => agents.status('gemini')
  /** Waits for what the background does, such as an automatic update, to show in the status. */
  const until = async (check: () => boolean): Promise<void> => {
    for (let tries = 0; !check(); tries++) {
      if (tries > 200) throw new Error('timed out')
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  return {
    agents,
    installs,
    launches,
    status,
    until,
    remembered: () => remembered,
    manifestReads: () => manifestReads,
    kept: () => kept,
    /** Starts the agent and stops it again; resolves to the version it ran. */
    async start(): Promise<string | undefined> {
      await agents.ensureReady('gemini')
      const version = launches.at(-1)
      await agents.stop('gemini')
      return version
    },
  }
}

describe('the version of a harness that follows the registry', () => {
  it('installs the version the registry lists when the user installs it, which a start runs', async () => {
    const m = await manager({ live: '1.1.0' })
    await m.agents.checkUpdates()
    await m.agents.install('gemini')
    expect(m.installs).toEqual(['1.1.0'])
    expect(await m.start()).toBe('1.1.0')
    expect(m.installs).toEqual(['1.1.0'])
  })

  it('installs nothing when a session starts while no copy is installed, and says so', async () => {
    const m = await manager({ live: '1.1.0' })
    await m.agents.checkUpdates()
    await expect(m.agents.ensureReady('gemini')).rejects.toMatchObject({
      code: 'agent_unavailable',
      message: 'Gemini CLI is not installed.',
      data: { agentId: 'gemini', state: 'not-installed', reason: { kind: 'not-installed' } },
    })
    expect(m.installs).toEqual([])
    expect(m.launches).toEqual([])
    expect(m.status()).toMatchObject({ state: 'available', package: { installed: false } })
  })

  it('installs a newer version in the background, which the next start runs', async () => {
    const m = await manager({ installed: ['1.0.0'], ran: '1.0.0', live: '1.1.0' })
    await m.agents.checkUpdates()
    await m.until(() => m.status().package?.version === '1.1.0')
    expect(m.installs).toEqual(['1.1.0'])
    expect(m.status().automatic).toMatchObject({
      on: true,
      moved: { from: '1.0.0', to: '1.1.0', withdrawn: false },
    })
    expect(await m.start()).toBe('1.1.0')
  })

  it('goes back to the version the registry lists after a withdrawal, below the current one', async () => {
    const m = await manager({
      installed: ['1.0.0', '1.1.0'],
      ran: '1.1.0',
      bundled: '1.1.0',
      live: '1.0.0',
    })
    await m.agents.checkUpdates()
    expect(m.status().automatic?.moved).toMatchObject({
      from: '1.1.0',
      to: '1.0.0',
      withdrawn: true,
    })
    expect(await m.start()).toBe('1.0.0')
    expect(m.installs).toEqual([])
  })

  it('with automatic updates off stays where it is and offers the target, a withdrawal too', async () => {
    const newer = await manager({
      installed: ['1.0.0'],
      ran: '1.0.0',
      live: '1.1.0',
      autoUpdate: false,
    })
    await newer.agents.checkUpdates()
    expect(newer.status().update).toEqual({ adapterVersion: '1.1.0', cliVersion: null })
    expect(newer.status().automatic).toMatchObject({ on: false, back: false })
    expect(newer.installs).toEqual([])
    expect(await newer.start()).toBe('1.0.0')

    const back = await manager({
      installed: ['1.0.0', '1.1.0'],
      ran: '1.1.0',
      live: '1.0.0',
      autoUpdate: false,
    })
    await back.agents.checkUpdates()
    expect(back.status().automatic).toMatchObject({ on: false, back: true })
    await back.agents.update('gemini')
    expect(back.installs).toEqual([])
    expect(await back.start()).toBe('1.0.0')
  })

  it('falls back to the install before a new version that fails to start', async () => {
    const m = await manager({
      installed: ['1.0.0', '1.1.0'],
      ran: '1.0.0',
      bundled: '1.1.0',
      live: '1.1.0',
      broken: '1.1.0',
    })
    expect(await m.start()).toBe('1.0.0')
    expect(m.launches).toEqual(['1.1.0', '1.0.0'])
    expect(m.status().failedVersion).toMatchObject({ version: '1.1.0', runs: '1.0.0' })
    expect(m.remembered()?.agents.gemini?.failed?.version).toBe('1.1.0')
    // The registry still listing it installs nothing, and the next start runs the one before.
    await m.agents.checkUpdates()
    expect(await m.start()).toBe('1.0.0')
    expect(m.installs).toEqual([])
  })
})

describe("the version Kettu's compatibility manifest gives", () => {
  it("moves a vendor's own package to the version it recommends, without a release", async () => {
    const m = await manager({
      def: VENDOR,
      installed: ['1.0.0'],
      ran: '1.0.0',
      live: '1.0.0',
      manifest: manifest(10, { recommended: '1.0.1' }),
    })
    expect(m.status().automatic).toBeNull()
    await m.agents.checkUpdates()
    await m.until(() => m.status().package?.version === '1.0.1')
    expect(m.installs).toEqual(['1.0.1'])
    expect(m.status().automatic).toMatchObject({
      on: true,
      follows: 'kettu',
      moved: { from: '1.0.0', to: '1.0.1', withdrawn: false, reason: 'manifest' },
    })
    expect(m.kept()?.payload).toBe(manifest(10, { recommended: '1.0.1' }).payload)
    expect(await m.start()).toBe('1.0.1')
  })

  it('switches a version it marks broken back on the next start, and says why', async () => {
    const m = await manager({
      installed: ['1.0.0', '1.1.0'],
      ran: '1.1.0',
      bundled: '1.1.0',
      live: '1.1.0',
      manifest: manifest(10, { recommended: '1.0.0', broken: ['1.1.0'] }),
    })
    await m.agents.checkUpdates()
    expect(m.status().automatic?.moved).toMatchObject({
      from: '1.1.0',
      to: '1.0.0',
      withdrawn: true,
      reason: 'broken',
    })
    expect(await m.start()).toBe('1.0.0')
    expect(m.installs).toEqual([])
  })

  it('tells a withdrawal from the version withdrawn once its target is installed', async () => {
    const m = await manager({
      installed: ['1.0.0', '1.2.0'],
      ran: '1.2.0',
      bundled: '1.2.0',
      live: '1.2.0',
      manifest: manifest(10, { recommended: '1.1.0', broken: ['1.2.0'] }),
    })
    await m.agents.checkUpdates()
    await m.until(() => m.status().package?.version === '1.1.0')
    expect(m.installs).toEqual(['1.1.0'])
    expect(m.status().automatic?.moved).toMatchObject({
      from: '1.2.0',
      to: '1.1.0',
      withdrawn: true,
      reason: 'broken',
    })
    expect(await m.start()).toBe('1.1.0')
  })

  it('with automatic updates off offers the switch back, and says why', async () => {
    const m = await manager({
      installed: ['1.0.0', '1.1.0'],
      ran: '1.1.0',
      bundled: '1.1.0',
      live: '1.1.0',
      autoUpdate: false,
      manifest: manifest(10, { recommended: '1.0.0', broken: ['>=1.1.0'] }),
    })
    await m.agents.checkUpdates()
    expect(m.status().automatic).toMatchObject({ on: false, back: true, backReason: 'broken' })
    expect(m.status().update).toEqual({ adapterVersion: '1.0.0', cliVersion: null })
  })

  it('ignores a manifest that is unsigned, signed by another key or older than the one kept', async () => {
    const stranger = manifestSigner()
    for (const sent of [
      manifestDocument(10, { gemini: [{ kettu: '*', broken: ['1.1.0'] }] }),
      stranger.sign(manifestDocument(10, { gemini: [{ kettu: '*', broken: ['1.1.0'] }] })),
    ]) {
      const m = await manager({
        installed: ['1.0.0', '1.1.0'],
        ran: '1.1.0',
        live: '1.1.0',
        manifest: sent,
      })
      await m.agents.checkUpdates()
      expect(m.manifestReads()).toBe(1)
      expect(m.kept()).toBeNull()
      expect(await m.start()).toBe('1.1.0')
    }
    const older = await manager({
      installed: ['1.0.0', '1.1.0'],
      ran: '1.1.0',
      live: '1.1.0',
      kept: manifest(20, {}),
      manifest: manifest(19, { broken: ['1.1.0'] }),
    })
    await older.agents.checkUpdates()
    expect(older.kept()).toBeNull()
    expect(await older.start()).toBe('1.1.0')
  })

  it('asks the download service nothing in Local mode or with GitHub only', async () => {
    const m = await manager({
      installed: ['1.0.0', '1.1.0'],
      ran: '1.1.0',
      live: '1.1.0',
      noDownloads: true,
      kept: manifest(20, { broken: ['1.1.0'] }),
      manifest: manifest(21, { broken: ['1.1.0'] }),
      bundledManifest: manifest(5, {}),
    })
    await m.agents.checkUpdates()
    expect(m.manifestReads()).toBe(0)
    // Only the bundled manifest is in force, so the kept one withdraws nothing.
    expect(await m.start()).toBe('1.1.0')
  })

  it('records why a start went back for the bundled versions or the kept manifest', async () => {
    const bundled = await manager({
      installed: ['1.0.0', '1.1.0'],
      ran: '1.1.0',
      bundled: '1.0.0',
    })
    await bundled.agents.detectAll()
    expect(bundled.status().automatic?.moved).toMatchObject({
      from: '1.1.0',
      to: '1.0.0',
      withdrawn: true,
      reason: 'bundled',
    })
    expect(bundled.remembered()?.agents.gemini?.moved?.reason).toBe('bundled')

    const kept = await manager({
      installed: ['1.0.0', '1.1.0'],
      ran: '1.1.0',
      bundled: '1.1.0',
      bundledManifest: manifest(5, { broken: ['1.1.0'], recommended: '1.0.0' }),
    })
    await kept.agents.detectAll()
    expect(kept.status().automatic?.moved).toMatchObject({
      from: '1.1.0',
      to: '1.0.0',
      reason: 'broken',
    })
    expect(await kept.start()).toBe('1.0.0')
  })
})

const ARCHIVE_DEF: AgentDefinition = {
  id: 'cursor',
  name: 'Cursor',
  registryId: 'cursor',
  launch: { kind: 'binary', command: 'cursor-agent', args: ['acp'] },
  install: { hint: 'detect.hint.cursor', url: 'https://cursor.com/docs/cli/acp' },
  installs: { archive: {} },
}

const ARCHIVE_PROGRAM = '#!/bin/sh\nexit 0\n'

/** The registry's listing of the archive at `version`, which gives no SHA-256 for it. */
function unhashedListing(version: string): RegistryAgents {
  const binary = {
    [archiveKey(process.platform === 'win32' ? 'win32' : process.platform, process.arch)]: {
      archive: `https://downloads.example.com/cursor-${version}.tar.gz`,
      cmd: './cursor-agent',
      args: ['acp'],
    },
  }
  return parseRegistry({ agents: [{ id: 'cursor', version, distribution: { binary } }] })!
}

/** An archive install as Kettu records it, written straight to disk. */
async function writeArchive(root: string, version: string): Promise<InstalledArchive> {
  const dir = path.join(root, 'cursor', version)
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'cursor-agent'), ARCHIVE_PROGRAM, { mode: 0o755 })
  const record = {
    version,
    url: `https://downloads.example.com/cursor-${version}.tar.gz`,
    sha256: 'ab'.repeat(32),
    cmd: './cursor-agent',
    args: ['acp'],
    installedAt: Date.now(),
  }
  await writeFile(path.join(dir, 'installed.json'), JSON.stringify(record))
  return { ...record, dir }
}

/** A harness installed from a registry archive at 1.0.0, whose registry lists `live` unhashed. */
async function archiveManager(live: string) {
  const root = await tempFolder('kettu-archive-versions-')
  await writeArchive(root, '1.0.0')
  const downloads: ArchiveInstallOptions[] = []
  const diagnostics = new Diagnostics()
  const platform = process.platform === 'win32' ? 'win32' : process.platform
  const nodeRuntime = { command: process.execPath, env: {} }
  const settings: HostSettings = {
    ...DEFAULT_SETTINGS,
    locale: 'en',
    initialSetupDone: true,
    agents: { cursor: { enabled: true } },
    addedAgents: [],
    disabledAgents: [],
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: null,
    downloadService: false,
  }
  const agents = new AgentManager({
    catalog: [ARCHIVE_DEF],
    platform,
    nodeRuntime,
    appVersion: KETTU_VERSION,
    env: new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { PATH: '' },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: '24.0.0', npmPath: null, nodePath: null }),
    }),
    diagnostics,
    launcher: inProcessLauncher(await loadFakeAgent()),
    settings: () => settings,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    bundled: parseBundled({ registry: { agents: [...unhashedListing('1.0.0').values()] } }),
    fetchRegistry: async () => unhashedListing(live),
    manifestKeys: [signer.key],
    fetchManifest: async () => {
      throw new Error('offline')
    },
    installArchive: async (options) => {
      downloads.push(options)
      const installed = await writeArchive(root, options.version)
      return { ...installed, sha256: 'cd'.repeat(32) }
    },
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })
  agents.restoreUpdates({
    version: 1,
    agents: { cursor: { checkedAt: null, attemptedAt: null, latest: null, ran: '1.0.0' } },
  })
  return { agents, downloads, diagnostics, status: () => agents.status('cursor') }
}

describe('an archive the registry gives no SHA-256 for', () => {
  it('is not installed by automatic updates, which say so and offer it by hand', async () => {
    const m = await archiveManager('1.1.0')
    await m.agents.checkUpdates()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(m.downloads).toEqual([])
    expect(m.status().release?.version).toBe('1.0.0')
    expect(m.status().automatic).toMatchObject({ on: true, noChecksum: true })
    expect(m.status().update).toEqual({ adapterVersion: '1.1.0', cliVersion: null })
  })

  it('installs by hand as a first install does, logging the hash it measured', async () => {
    const m = await archiveManager('1.1.0')
    await m.agents.checkUpdates()
    await m.agents.update('cursor')
    expect(m.downloads.map((d) => [d.version, d.sha256])).toEqual([['1.1.0', undefined]])
    expect(m.status().release?.version).toBe('1.1.0')
    expect(m.status().update).toBeNull()
    const warning = m.diagnostics
      .logEntries()
      .find((entry) => entry.level === 'warn' && entry.message.includes('cd'.repeat(32)))
    expect(warning?.message).toContain('cursor-1.1.0.tar.gz')
  })
})

interface ExternalCliSetup {
  def: AgentDefinition
  pkgName: string
  command: string
  initialVersion: string
  latestVersion: string
  probeDelayMs?: number
  timings?: Partial<AgentTimings>
}

/**
 * A manager with a globally npm-installed binary harness backed by a real `CliVersions` whose
 * `stat` stays unchanged across upgrades (simulating a wrapper or shim script).
 */
async function externalCliManager(setup: ExternalCliSetup) {
  const root = await realpath(await tempFolder('kettu-cli-refresh-'))
  const prefix = path.join(root, 'prefix')
  const script = path.join(prefix, 'lib', 'node_modules', ...setup.pkgName.split('/'), 'bin', 'cli')
  await mkdir(path.dirname(script), { recursive: true })
  await writeFile(script, '#!/bin/sh\n')
  await chmod(script, 0o755)
  const binDir = path.join(prefix, 'bin')
  await mkdir(binDir, { recursive: true })
  const program = path.join(binDir, setup.command)
  await symlink(script, program)

  const platform = process.platform === 'win32' ? 'win32' : process.platform
  const nodeRuntime = { command: process.execPath, env: {} }
  let installedVersion = setup.initialVersion
  let probeRuns = 0
  const cliVersions = new CliVersions({
    platform,
    // Keep file size and mtime constant across upgrades, as wrapper/shim scripts do.
    stat: async () => ({ size: 128, mtimeMs: 1_000 }),
    run: async () => {
      probeRuns++
      if (setup.probeDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, setup.probeDelayMs))
      }
      return {
        code: 0,
        signal: null,
        timedOut: false,
        aborted: false,
        output: new TextRing(1024),
        stdout: `${setup.command} ${installedVersion}\n`,
      }
    },
  })
  const settings: HostSettings = {
    ...DEFAULT_SETTINGS,
    locale: 'en',
    initialSetupDone: true,
    agents: { [setup.def.id]: { enabled: true } },
    addedAgents: [],
    disabledAgents: [],
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: null,
    downloadService: false,
  }
  const agents = new AgentManager({
    catalog: [setup.def],
    platform,
    nodeRuntime,
    appVersion: KETTU_VERSION,
    env: new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { PATH: binDir, HOME: root },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({
        nodeVersion: '24.11.0',
        npmPath: path.join(root, 'npm'),
        nodePath: path.join(root, 'node'),
      }),
    }),
    diagnostics: new Diagnostics(),
    launcher: inProcessLauncher(await loadFakeAgent()),
    settings: () => settings,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: path.join(root, 'harnesses'),
    cliVersions,
    fetchRegistry: async () => parseRegistry({ agents: [] })!,
    fetchLatest: async () => ({ adapterVersion: setup.latestVersion, cliVersion: null }),
    ...(setup.timings ? { timings: setup.timings } : {}),
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })
  return {
    agents,
    setInstalledVersion(version: string) {
      installedVersion = version
    },
    probeRuns: () => probeRuns,
    status: () => agents.status(setup.def.id),
  }
}

describe('refreshing externally upgraded CLIs', () => {
  it('re-detects Codex during checkUpdates() and clears the update banner even when stat is unchanged', async () => {
    const m = await externalCliManager({
      def: CODEX,
      pkgName: '@openai/codex',
      command: 'codex',
      initialVersion: '0.171.0',
      latestVersion: '0.172.0',
    })
    await m.agents.list()
    expect(m.status().cli?.installed?.version).toBe('0.171.0')

    await m.agents.checkUpdates()
    await vi.waitFor(() => expect(m.status().cli?.update).toMatchObject({ version: '0.172.0' }))

    // User upgrades Codex externally in a terminal; shim stat remains unchanged.
    m.setInstalledVersion('0.172.0')
    const after = await m.agents.checkUpdates()
    const codex = after.find((s) => s.id === 'codex')
    expect(codex?.cli?.installed?.version).toBe('0.172.0')
    expect(codex?.cli?.update).toBeNull()
    expect(m.status().cli?.installed?.version).toBe('0.172.0')
    expect(m.status().cli?.update).toBeNull()
  })

  it('re-detects Codex during agents.check("codex") and clears stale update banners immediately', async () => {
    const m = await externalCliManager({
      def: CODEX,
      pkgName: '@openai/codex',
      command: 'codex',
      initialVersion: '0.171.0',
      latestVersion: '0.172.0',
    })
    await m.agents.list()
    await m.agents.checkUpdates()
    await vi.waitFor(() => expect(m.status().cli?.update).toMatchObject({ version: '0.172.0' }))

    // User upgrades Codex externally, then opens Settings > Harnesses > Codex.
    m.setInstalledVersion('0.172.0')
    const after = await m.agents.check('codex')
    const codex = after.find((s) => s.id === 'codex')
    expect(codex?.cli?.installed?.version).toBe('0.172.0')
    expect(codex?.cli?.update).toBeNull()
  })

  it('awaits binaryVersionAsked on check() and checkUpdates() for binary harnesses without def.cli', async () => {
    // check() path
    const checked = await externalCliManager({
      def: CODEWHALE,
      pkgName: 'codewhale',
      command: 'codewhale',
      initialVersion: '1.0.0',
      latestVersion: '2.0.0',
      probeDelayMs: 25,
    })
    await checked.agents.list()
    await vi.waitFor(() => expect(checked.status().cli?.installed?.version).toBe('1.0.0'))
    await checked.agents.checkUpdates()
    await vi.waitFor(() => expect(checked.status().cli?.update).toMatchObject({ version: '2.0.0' }))

    checked.setInstalledVersion('2.0.0')
    const checkStatuses = await checked.agents.check('codewhale')
    const afterCheck = checkStatuses.find((s) => s.id === 'codewhale')
    expect(afterCheck?.cli?.installed?.version).toBe('2.0.0')
    expect(afterCheck?.version).toBe('2.0.0')
    expect(afterCheck?.cli?.update).toBeNull()

    // checkUpdates() path
    const updated = await externalCliManager({
      def: CODEWHALE,
      pkgName: 'codewhale',
      command: 'codewhale',
      initialVersion: '1.0.0',
      latestVersion: '2.0.0',
      probeDelayMs: 25,
    })
    await updated.agents.list()
    await vi.waitFor(() => expect(updated.status().cli?.installed?.version).toBe('1.0.0'))
    await updated.agents.checkUpdates()
    await vi.waitFor(() => expect(updated.status().cli?.update).toMatchObject({ version: '2.0.0' }))

    updated.setInstalledVersion('2.0.0')
    const updateStatuses = await updated.agents.checkUpdates()
    const afterUpdateCheck = updateStatuses.find((s) => s.id === 'codewhale')
    expect(afterUpdateCheck?.cli?.installed?.version).toBe('2.0.0')
    expect(afterUpdateCheck?.version).toBe('2.0.0')
    expect(afterUpdateCheck?.cli?.update).toBeNull()
  })

  it('re-detects due harnesses during scheduled update checks', async () => {
    const m = await externalCliManager({
      def: CODEX,
      pkgName: '@openai/codex',
      command: 'codex',
      initialVersion: '0.171.0',
      latestVersion: '0.172.0',
      timings: { updateDelayMs: 15, updateIntervalMs: 15 },
    })
    try {
      await m.agents.list()
      await m.agents.checkUpdates()
      await vi.waitFor(() => expect(m.status().cli?.update).toMatchObject({ version: '0.172.0' }))

      m.setInstalledVersion('0.172.0')
      m.agents.scheduleUpdateChecks()
      await vi.waitFor(() => {
        expect(m.status().cli?.installed?.version).toBe('0.172.0')
        expect(m.status().cli?.update).toBeNull()
      })
    } finally {
      await m.agents.stopAll()
    }
  })

  it('updates status.version to the newly detected binary version once a stopped binary agent is upgraded externally', async () => {
    const m = await externalCliManager({
      def: CODEWHALE,
      pkgName: 'codewhale',
      command: 'codewhale',
      initialVersion: '1.0.0',
      latestVersion: '2.0.0',
    })
    await m.agents.list()
    await m.agents.ensureReady('codewhale')
    const runningVersion = m.status().version
    expect(runningVersion).not.toBeNull()
    await m.agents.stop('codewhale')

    m.setInstalledVersion('2.0.0')
    await m.agents.check('codewhale')
    expect(m.status().version).toBe('2.0.0')
    expect(m.status().cli?.installed?.version).toBe('2.0.0')
  })
})

describe('persisting and restoring update status across restarts', () => {
  async function createMultiHarnessFixture() {
    const root = await realpath(await tempFolder('kettu-restart-updates-'))
    const home = path.join(root, 'home')
    const userData = path.join(root, 'user-data')
    const adaptersDir = path.join(root, 'harnesses')

    // User-installed npm Codex (global prefix).
    const npmPrefix = path.join(root, 'npm-prefix')
    const codexScript = path.join(
      npmPrefix,
      'lib',
      'node_modules',
      '@openai',
      'codex',
      'bin',
      'codex.js',
    )
    await mkdir(path.dirname(codexScript), { recursive: true })
    await writeFile(codexScript, '#!/bin/sh\nexit 0\n')
    await chmod(codexScript, 0o755)
    const npmBin = path.join(npmPrefix, 'bin')
    await mkdir(npmBin, { recursive: true })
    const codexBin = path.join(npmBin, 'codex')
    await symlink(codexScript, codexBin)

    // User-installed official-script Antigravity (~/.local/bin/agy).
    const localBin = path.join(home, '.local', 'bin')
    await mkdir(localBin, { recursive: true })
    const agyBin = path.join(localBin, 'agy')
    await writeFile(agyBin, '#!/bin/sh\nexit 0\n')
    await chmod(agyBin, 0o755)

    // User-installed official-script Claude Code (~/.local/share/claude/claude) + Kettu SDK.
    const claudeBinDir = path.join(home, '.local', 'share', 'claude')
    await mkdir(claudeBinDir, { recursive: true })
    const claudeBin = path.join(claudeBinDir, 'claude')
    await writeFile(claudeBin, '#!/bin/sh\nexit 0\n')
    await chmod(claudeBin, 0o755)
    const claudeSdkDir = path.join(adaptersDir, 'claude-code', '0.3.314')
    const claudePkgDir = path.join(
      claudeSdkDir,
      'node_modules',
      '@anthropic-ai',
      'claude-agent-sdk',
    )
    await mkdir(claudePkgDir, { recursive: true })
    await writeFile(path.join(claudePkgDir, 'package.json'), JSON.stringify({ main: 'index.js' }))
    await writeFile(path.join(claudePkgDir, 'index.js'), 'export {}')
    await writeFile(
      path.join(claudeSdkDir, 'installed.json'),
      JSON.stringify({
        package: '@anthropic-ai/claude-agent-sdk',
        version: '0.3.314',
        node: null,
        npm: null,
        installedAt: Date.now(),
      }),
    )

    // Kettu-managed uvx Minion Code (uvx on PATH and recorded in harnesses dir).
    const uvBinDir = path.join(root, 'uv-bin')
    await mkdir(uvBinDir, { recursive: true })
    const uvxBin = path.join(uvBinDir, 'uvx')
    await writeFile(uvxBin, '#!/bin/sh\nexit 0\n')
    await chmod(uvxBin, 0o755)
    await writeUvxVersion(adaptersDir, 'minion', '0.1.45')

    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const pathValue = [npmBin, localBin, claudeBinDir, uvBinDir].join(path.delimiter)
    const nodeRuntime = { command: process.execPath, env: {} }
    const settings: HostSettings = {
      ...DEFAULT_SETTINGS,
      locale: 'en',
      initialSetupDone: true,
      agents: {
        'claude-code': { enabled: true },
        codex: { enabled: true },
        antigravity: { enabled: true },
        minion: { enabled: true },
      },
      addedAgents: [],
      disabledAgents: [],
      usage: { fromComputer: false },
      sessionTitles: true,
      promptSuggestions: true,
      continueAfterLimit: true,
      agentPasswords: false,
      lightModel: { mode: 'small' },
      defaultAgent: null,
      downloadService: false,
    }
    const log = () => {}

    function buildManager(options: {
      offline?: boolean
      onlinePath?: boolean
      timings?: Partial<AgentTimings>
      updatesStore?: ReturnType<typeof agentUpdatesFile>
      registryStore?: ReturnType<typeof registryListingFile>
      agyLatest?: string
      codexLatest?: string
    }) {
      let pathReady = options.onlinePath !== false
      const agyLatest = options.agyLatest ?? '1.5.19'
      const codexLatest = options.codexLatest ?? '0.172.0'
      const env = new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { PATH: pathReady ? pathValue : '', HOME: home },
        resolve: async () => ({
          env: { PATH: pathReady ? pathValue : '', HOME: home },
          source: pathReady ? 'inherited' : 'fallback',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({
          nodeVersion: pathReady ? '24.11.0' : null,
          npmPath: pathReady ? path.join(root, 'npm') : null,
          nodePath: pathReady ? path.join(root, 'node') : null,
        }),
      })
      const agents = new AgentManager({
        catalog: [CLAUDE_CODE, CODEX, ANTIGRAVITY, MINION],
        platform,
        nodeRuntime,
        appVersion: '0.1.35',
        env,
        diagnostics: new Diagnostics(),
        launcher: {
          launch: () => {
            throw new Error('test starts nothing')
          },
        },
        settings: () => settings,
        reportsDir: path.join(root, 'reports'),
        adaptersDir,
        ...(options.timings ? { timings: options.timings } : {}),
        probeCli: async (program) => {
          const base = path.basename(program)
          if (base === 'codex') return { version: '0.172.0' }
          if (base === 'agy') return { version: '1.5.18' }
          if (base === 'claude') return { version: '2.1.332' }
          return { version: '0.1.0' }
        },
        fetchRegistry: async () => {
          if (options.offline) throw new Error('offline')
          return parseRegistry({
            agents: [
              {
                id: 'minion-code',
                version: '0.1.45',
                distribution: { uvx: { package: 'minion-code==0.1.45' } },
              },
            ],
          })!
        },
        fetchLatest: async (opts) => {
          if (options.offline) throw new Error('offline')
          if (opts.package === '@openai/codex') {
            return { adapterVersion: codexLatest, cliVersion: null }
          }
          if (opts.package === '@anthropic-ai/claude-agent-sdk') {
            return { adapterVersion: '0.3.314', cliVersion: '2.1.332' }
          }
          throw new Error(`unexpected npm package ${opts.package}`)
        },
        fetchProgramLatest: async (opts) => {
          if (options.offline) throw new Error('offline')
          if (opts.name === ANTIGRAVITY.name) return agyLatest
          if (opts.name === CLAUDE_CODE.name) return '2.1.332'
          throw new Error(`unexpected HTTP program ${opts.name}`)
        },
        rememberUpdates: (file) => options.updatesStore?.save(file),
        rememberRegistry: (file) => options.registryStore?.save(file),
        status: () => {},
        processes: () => {},
        authCommands: () => {},
      })
      return {
        agents,
        env,
        setPathReady(ready: boolean) {
          pathReady = ready
        },
      }
    }

    return { root, home, userData, log, buildManager }
  }

  it('keeps updateCheckedAt and updates for npm Codex, script Antigravity, Claude Code, and Minion Code across a disk-backed restart', async () => {
    const fixture = await createMultiHarnessFixture()
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(fixture.home)
    try {
      const updatesStore1 = agentUpdatesFile(fixture.userData, fixture.log)
      const registryStore1 = registryListingFile(fixture.userData, fixture.log)
      const run1 = fixture.buildManager({
        updatesStore: updatesStore1,
        registryStore: registryStore1,
        agyLatest: '1.5.19',
        codexLatest: '0.172.0',
      })
      await run1.agents.list()
      await run1.agents.checkUpdates()
      await vi.waitFor(() =>
        expect(run1.agents.status('antigravity').cli?.update).toMatchObject({
          version: '1.5.19',
          command: expect.stringContaining('antigravity-cli-auto-updater'),
        }),
      )
      const codexCheckedAt = run1.agents.status('codex').updateCheckedAt
      const agyCheckedAt = run1.agents.status('antigravity').updateCheckedAt
      const claudeCheckedAt = run1.agents.status('claude-code').updateCheckedAt
      const minionCheckedAt = run1.agents.status('minion').updateCheckedAt
      expect(codexCheckedAt).not.toBeNull()
      expect(agyCheckedAt).not.toBeNull()
      expect(claudeCheckedAt).not.toBeNull()
      expect(minionCheckedAt).not.toBeNull()

      await updatesStore1.flush()
      await registryStore1.flush()

      // Simulate a restart reading back agent-updates.json and acp-registry.json with no network.
      const updatesStore2 = agentUpdatesFile(fixture.userData, fixture.log)
      const registryStore2 = registryListingFile(fixture.userData, fixture.log)
      const [restoredUpdates, restoredRegistry] = await Promise.all([
        updatesStore2.load(),
        registryStore2.load(),
      ])
      const run2 = fixture.buildManager({
        offline: true,
        updatesStore: updatesStore2,
        registryStore: registryStore2,
      })
      run2.agents.restoreRegistry(restoredRegistry)
      run2.agents.restoreUpdates(restoredUpdates)
      await run2.agents.list()

      expect(run2.agents.status('codex').updateCheckedAt).toBe(codexCheckedAt)
      expect(run2.agents.status('codex').cli?.checkable).toBe(true)
      expect(run2.agents.status('codex').cli?.update).toBeNull()
      expect(run2.agents.status('codex').cli?.newerVersion).toBeNull()

      expect(run2.agents.status('antigravity').updateCheckedAt).toBe(agyCheckedAt)
      expect(run2.agents.status('antigravity').cli?.checkable).toBe(true)
      expect(run2.agents.status('antigravity').cli?.newerVersion).toBe('1.5.19')
      await vi.waitFor(() =>
        expect(run2.agents.status('antigravity').cli?.update).toMatchObject({
          version: '1.5.19',
          command: expect.stringContaining('antigravity-cli-auto-updater'),
        }),
      )

      expect(run2.agents.status('claude-code').updateCheckedAt).toBe(claudeCheckedAt)
      expect(run2.agents.status('claude-code').cli?.update).toBeNull()
      expect(run2.agents.status('minion').updateCheckedAt).toBe(minionCheckedAt)
    } finally {
      homedirSpy.mockRestore()
    }
  })

  it('recovers checkedAt on restart from legacy agent-updates.json files where CLI-only checkedAt was nulled', async () => {
    const fixture = await createMultiHarnessFixture()
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(fixture.home)
    try {
      const store = agentUpdatesFile(fixture.userData, fixture.log)
      await mkdir(path.dirname(store.file), { recursive: true })
      await writeFile(
        store.file,
        JSON.stringify({
          version: 1,
          agents: {
            codex: { checkedAt: null, attemptedAt: 42_000, latest: null, cli: '0.172.0' },
            antigravity: { checkedAt: null, attemptedAt: 43_000, latest: null, cli: '1.5.19' },
          },
        }),
      )
      const loaded = await store.load()
      const run = fixture.buildManager({ offline: true, updatesStore: store })
      run.agents.restoreUpdates(loaded)
      await run.agents.list()

      expect(run.agents.status('codex').updateCheckedAt).toBe(42_000)
      expect(run.agents.status('codex').cli?.update).toBeNull()
      expect(run.agents.status('antigravity').updateCheckedAt).toBe(43_000)
      await vi.waitFor(() =>
        expect(run.agents.status('antigravity').cli?.update).toMatchObject({
          version: '1.5.19',
          command: expect.stringContaining('antigravity-cli-auto-updater'),
        }),
      )
    } finally {
      homedirSpy.mockRestore()
    }
  })

  it('reschedules background update checks when redetect finds checkable harnesses after environment recovery', async () => {
    const fixture = await createMultiHarnessFixture()
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(fixture.home)
    const run = fixture.buildManager({
      onlinePath: false,
      timings: { updateDelayMs: 15, updateIntervalMs: 60_000 },
      agyLatest: '1.5.19',
      codexLatest: '0.172.0',
    })
    try {
      await run.agents.list()
      // Startup scheduled update checks while PATH was empty (no checkable harnesses yet).
      run.agents.scheduleUpdateChecks()
      expect(run.agents.status('codex').updateCheckedAt).toBeNull()
      expect(run.agents.status('antigravity').updateCheckedAt).toBeNull()

      // Once the login shell environment recovers, reloadEnvironment()/redetect() picks them up.
      run.setPathReady(true)
      await run.agents.reloadEnvironment()
      await vi.waitFor(() => {
        expect(run.agents.status('codex').updateCheckedAt).not.toBeNull()
        expect(run.agents.status('antigravity').updateCheckedAt).not.toBeNull()
        expect(run.agents.status('antigravity').cli?.update).toMatchObject({
          version: '1.5.19',
          command: expect.stringContaining('antigravity-cli-auto-updater'),
        })
      })
    } finally {
      await run.agents.stopAll()
      homedirSpy.mockRestore()
    }
  })
})

interface ClaudeManifestSetup {
  cliVersion: string
  cliLatest?: string
  sdkInstalled?: string
  sdkMinimumCli?: string
  sdkLatest?: { adapterVersion: string; cliVersion: string | null }
  appVersion?: string
  binaryOverride?: boolean
  envExecutable?: boolean
  addedAgent?: boolean
  manifest?: SignedManifest
  bundledManifest?: SignedManifest
  keptManifest?: SignedManifest
  noDownloads?: boolean
}

/** A real CLAUDE_CODE AgentManager fixture for testing user `claude` CLI manifest rules. */
async function claudeManifestManager(setup: ClaudeManifestSetup) {
  const root = await realpath(await tempFolder('kettu-claude-manifest-'))
  const home = path.join(root, 'home')
  vi.spyOn(os, 'homedir').mockReturnValue(home)
  const adaptersDir = path.join(root, 'harnesses')
  const scriptDir = path.join(home, '.local', 'share', 'claude')
  await mkdir(scriptDir, { recursive: true })
  const claudeBin = path.join(scriptDir, 'claude')
  await writeFile(claudeBin, '#!/bin/sh\nexit 0\n')
  await chmod(claudeBin, 0o755)
  const customBin = path.join(root, 'custom', 'claude')
  await mkdir(path.dirname(customBin), { recursive: true })
  await writeFile(customBin, '#!/bin/sh\nexit 0\n')
  await chmod(customBin, 0o755)

  const writeSdk = async (version: string, minCli?: string): Promise<InstalledAdapter> => {
    const dir = path.join(adaptersDir, 'claude-code', version)
    const pkgDir = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk')
    await mkdir(pkgDir, { recursive: true })
    await writeFile(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ main: 'index.js', ...(minCli ? { claudeCodeVersion: minCli } : {}) }),
    )
    await writeFile(path.join(pkgDir, 'index.js'), 'export {}')
    const installedAt = Date.now()
    await writeFile(
      path.join(dir, 'installed.json'),
      JSON.stringify({
        package: '@anthropic-ai/claude-agent-sdk',
        version,
        node: null,
        npm: null,
        installedAt,
      }),
    )
    return { version, dir, entry: path.join(pkgDir, 'index.js'), installedAt }
  }

  const sdkVersion = setup.sdkInstalled ?? '0.3.314'
  await writeSdk(sdkVersion, setup.sdkMinimumCli)

  let currentCliVersion = setup.cliVersion
  let currentCliLatest = setup.cliLatest ?? null
  let currentManifest: SignedManifest | undefined = setup.manifest
  const sdkInstalls: string[] = []
  const platform = process.platform === 'win32' ? 'win32' : process.platform
  const nodeRuntime = { command: process.execPath, env: {} }
  const settings: HostSettings = {
    ...DEFAULT_SETTINGS,
    locale: 'en',
    initialSetupDone: true,
    agents: {
      'claude-code': {
        enabled: true,
        ...(setup.binaryOverride ? { binaryPath: customBin } : {}),
      },
    },
    addedAgents: setup.addedAgent
      ? [
          {
            id: 'claude-code~work',
            name: 'Claude Work',
            configDir: path.join(root, 'work-config'),
            created: false,
          },
        ]
      : [],
    disabledAgents: [],
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: null,
    downloadService: !setup.noDownloads,
  }

  const baseEnv: Record<string, string> = {
    PATH: setup.binaryOverride || setup.envExecutable ? '' : scriptDir,
    HOME: home,
    ...(setup.envExecutable ? { CLAUDE_CODE_EXECUTABLE: customBin } : {}),
  }

  const agents = new AgentManager({
    catalog: [CLAUDE_CODE],
    platform,
    nodeRuntime,
    appVersion: setup.appVersion ?? '0.1.29',
    env: new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv,
      resolve: async ({ baseEnv: resolved }) => ({
        env: resolved,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({
        nodeVersion: '24.11.0',
        npmPath: path.join(root, 'npm'),
        nodePath: path.join(root, 'node'),
      }),
    }),
    diagnostics: new Diagnostics(),
    launcher: {
      launch: () => {
        throw new Error('test starts nothing')
      },
    },
    settings: () => settings,
    reportsDir: path.join(root, 'reports'),
    adaptersDir,
    bundled: parseBundled({
      registry: { agents: [] },
      kettu: { 'claude-code': { version: '0.3.314' } },
      ...(setup.bundledManifest ? { manifest: setup.bundledManifest } : {}),
    }),
    manifestKeys: [signer.key],
    probeCli: async () => ({ version: currentCliVersion }),
    fetchRegistry: async () => parseRegistry({ agents: [] })!,
    fetchManifest: async () => {
      if (!currentManifest) throw new Error('offline')
      return JSON.stringify(currentManifest)
    },
    fetchLatest: async () =>
      setup.sdkLatest ?? {
        adapterVersion: sdkVersion,
        cliVersion: setup.sdkMinimumCli ?? '2.1.330',
      },
    fetchProgramLatest: async () => {
      if (!currentCliLatest) throw new Error('offline')
      return currentCliLatest
    },
    install: async (options: InstallOptions) => {
      sdkInstalls.push(options.version)
      return writeSdk(options.version, setup.sdkMinimumCli)
    },
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })

  if (setup.keptManifest) {
    agents.restoreManifest({ version: 1, readAt: 1, ...setup.keptManifest })
  }

  return {
    agents,
    sdkInstalls,
    status: (id: 'claude-code' | 'claude-code~work' = 'claude-code') => agents.status(id),
    setCliVersion(version: string) {
      currentCliVersion = version
    },
    setCliLatest(version: string | null) {
      currentCliLatest = version
    },
    setManifest(next: SignedManifest | undefined) {
      currentManifest = next
    },
  }
}

describe("flagging the user's Claude Code CLI through the harness manifest", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('flags a broken user claude CLI under claude-cli while keeping SDK rules under claude-code', async () => {
    const signed = signer.sign(
      manifestDocument(10, {
        'claude-code': [{ kettu: '*', recommended: '0.3.326', broken: ['0.3.320'] }],
        'claude-cli': [{ kettu: '*', recommended: '2.1.331', broken: ['2.1.332'] }],
      }),
    )
    const m = await claudeManifestManager({
      cliVersion: '2.1.332',
      sdkInstalled: '0.3.314',
      sdkMinimumCli: '2.1.330',
      sdkLatest: { adapterVersion: '0.3.326', cliVersion: '2.1.330' },
      manifest: signed,
    })
    await m.agents.list()
    expect(m.status().versionWarning).toBeNull()

    await m.agents.checkUpdates()
    expect(m.status().versionWarning).toEqual({
      version: '2.1.332',
      broken: true,
      supported: null,
      recommended: '2.1.331',
    })
    // The SDK rule under `claude-code` still drives the SDK independently of `claude-cli`.
    await vi.waitFor(() => expect(m.status().package?.version).toBe('0.3.326'))
    expect(m.sdkInstalls).toEqual(['0.3.326'])

    // Upgrading the user's claude CLI to a clean version clears the warning on re-check.
    m.setCliVersion('2.1.335')
    await m.agents.check('claude-code')
    expect(m.status().versionWarning).toBeNull()
  })

  it('stays backward-compatible with manifests that only carry claude-code SDK rules', async () => {
    const sdkOnly = signer.sign(
      manifestDocument(11, {
        'claude-code': [
          {
            kettu: '*',
            supported: '~0.3.314',
            recommended: '0.3.326',
            broken: ['0.3.320', '2.1.332'],
          },
        ],
      }),
    )
    const m = await claudeManifestManager({
      cliVersion: '2.1.332',
      bundledManifest: sdkOnly,
    })
    await m.agents.list()
    expect(m.status().cli?.installed?.version).toBe('2.1.332')
    expect(m.status().versionWarning).toBeNull()
  })

  it('flags a user claude CLI outside claude-cli supported range as unsupported', async () => {
    const signed = signer.sign(
      manifestDocument(12, {
        'claude-cli': [{ kettu: '*', supported: '>=2.1.335', recommended: '2.1.335' }],
      }),
    )
    const m = await claudeManifestManager({
      cliVersion: '2.1.332',
      bundledManifest: signed,
    })
    await m.agents.list()
    expect(m.status().versionWarning).toEqual({
      version: '2.1.332',
      broken: false,
      supported: '>=2.1.335',
      recommended: '2.1.335',
    })
  })

  it('suppresses a claude CLI update when the latest version is marked broken, and offers a clean one', async () => {
    const signed = signer.sign(
      manifestDocument(13, {
        'claude-cli': [{ kettu: '*', broken: ['2.1.333'] }],
      }),
    )
    const m = await claudeManifestManager({
      cliVersion: '2.1.332',
      cliLatest: '2.1.333',
      manifest: signed,
    })
    await m.agents.list()
    await m.agents.checkUpdates()
    expect(m.status().updateCheckedAt).not.toBeNull()
    expect(m.status().versionWarning).toBeNull()
    expect(m.status().cli?.newerVersion).toBeNull()
    expect(m.status().cli?.update).toBeNull()

    m.setCliLatest('2.1.334')
    await m.agents.checkUpdates()
    expect(m.status().cli?.newerVersion).toBe('2.1.334')
    await vi.waitFor(() =>
      expect(m.status().cli?.update).toEqual({ version: '2.1.334', command: 'claude update' }),
    )
  })

  it('selects claude-cli rules by Kettu app version', async () => {
    const signed = signer.sign(
      manifestDocument(14, {
        'claude-cli': [
          { kettu: '<0.1.30', broken: ['2.1.332'], recommended: '2.1.331' },
          { kettu: '>=0.1.30', recommended: '2.1.332' },
        ],
      }),
    )
    const older = await claudeManifestManager({
      cliVersion: '2.1.332',
      appVersion: '0.1.29',
      bundledManifest: signed,
    })
    await older.agents.list()
    expect(older.status().versionWarning).toEqual({
      version: '2.1.332',
      broken: true,
      supported: null,
      recommended: '2.1.331',
    })

    const newer = await claudeManifestManager({
      cliVersion: '2.1.332',
      appVersion: '0.1.30',
      bundledManifest: signed,
    })
    await newer.agents.list()
    expect(newer.status().versionWarning).toBeNull()
  })

  it('flags a user claude CLI picked via binaryPath or CLAUDE_CODE_EXECUTABLE', async () => {
    const signed = signer.sign(
      manifestDocument(15, {
        'claude-cli': [{ kettu: '*', broken: ['2.1.332'] }],
      }),
    )
    const picked = await claudeManifestManager({
      cliVersion: '2.1.332',
      binaryOverride: true,
      bundledManifest: signed,
    })
    await picked.agents.list()
    expect(picked.status().versionWarning).toEqual({
      version: '2.1.332',
      broken: true,
      supported: null,
      recommended: null,
    })

    const fromEnv = await claudeManifestManager({
      cliVersion: '2.1.332',
      envExecutable: true,
      bundledManifest: signed,
    })
    await fromEnv.agents.list()
    expect(fromEnv.status().versionWarning).toEqual({
      version: '2.1.332',
      broken: true,
      supported: null,
      recommended: null,
    })
  })

  it('updates warnings for added Claude agents on manifest refresh and respects downloadService=false', async () => {
    const clean = signer.sign(manifestDocument(16, { 'claude-cli': [{ kettu: '*' }] }))
    const broken = signer.sign(
      manifestDocument(17, {
        'claude-cli': [{ kettu: '*', broken: ['2.1.332'], recommended: '2.1.331' }],
      }),
    )
    const m = await claudeManifestManager({
      cliVersion: '2.1.332',
      addedAgent: true,
      bundledManifest: clean,
      manifest: broken,
    })
    await m.agents.list()
    expect(m.status('claude-code').versionWarning).toBeNull()
    expect(m.status('claude-code~work').versionWarning).toBeNull()

    await m.agents.checkUpdates()
    expect(m.status('claude-code').versionWarning).toMatchObject({
      version: '2.1.332',
      broken: true,
      recommended: '2.1.331',
    })
    expect(m.status('claude-code~work').versionWarning).toMatchObject({
      version: '2.1.332',
      broken: true,
      recommended: '2.1.331',
    })

    // In Local mode (downloadService: false), a cached remote manifest is ignored.
    const local = await claudeManifestManager({
      cliVersion: '2.1.332',
      noDownloads: true,
      bundledManifest: clean,
      keptManifest: broken,
      manifest: broken,
    })
    await local.agents.list()
    await local.agents.checkUpdates()
    expect(local.status().versionWarning).toBeNull()
  })
})

describe('uvx harnesses stay not-installed until explicitly installed', () => {
  it('keeps fast-agent and Minion Code not-installed by default even when uvx is on PATH, then installs and uninstalls on demand', async () => {
    const root = await tempFolder('kettu-uvx-demand-')
    const adaptersDir = path.join(root, 'harnesses')
    const uvBinDir = path.join(root, 'uv-bin')
    await mkdir(uvBinDir, { recursive: true })
    const uvxBin = path.join(uvBinDir, 'uvx')
    await writeFile(uvxBin, '#!/bin/sh\nexit 0\n')
    await chmod(uvxBin, 0o755)

    const ran: { program: string; args: readonly string[] }[] = []
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    const env = new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { PATH: uvBinDir, HOME: root },
      resolve: async () => ({
        env: { PATH: uvBinDir, HOME: root },
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    })
    const settings: HostSettings = {
      ...DEFAULT_SETTINGS,
      locale: 'en',
      initialSetupDone: true,
      agents: {},
      addedAgents: [],
      disabledAgents: [],
      usage: { fromComputer: false },
      sessionTitles: true,
      promptSuggestions: true,
      continueAfterLimit: true,
      agentPasswords: false,
      lightModel: { mode: 'small' },
      defaultAgent: null,
      downloadService: false,
    }
    let uvVersion = '0.12.0'
    const agents = new AgentManager({
      catalog: [FAST_AGENT, MINION],
      platform,
      nodeRuntime,
      appVersion: '0.1.40',
      env,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('test starts nothing')
        },
      },
      settings: () => settings,
      reportsDir: path.join(root, 'reports'),
      adaptersDir,
      probeCli: async () => ({ version: uvVersion }),
      runProgram: async (opts) => {
        ran.push({ program: opts.program, args: opts.args })
        return {
          code: 0,
          stdout: 'Python 3.12.0\n',
          stderr: '',
          output: new TextRing(4096),
          timedOut: false,
          aborted: false,
          signal: null,
        }
      },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    await agents.list()
    expect(agents.status('fast-agent')).toMatchObject({
      state: 'not-installed',
      release: null,
      reason: { kind: 'not-installed' },
    })
    expect(agents.status('minion')).toMatchObject({
      state: 'not-installed',
      release: null,
      reason: { kind: 'not-installed' },
    })
    expect(ran).toEqual([])

    // Install offer reports uv version readiness and allows installing directly.
    const minionOffer = await agents.installOffer('minion')
    expect(minionOffer.routes[0]).toMatchObject({
      id: 'copy',
      available: true,
      details: {
        what: { kind: 'uvx', name: 'minion-code' },
        source: { kind: 'pypi' },
        needs: [{ kind: 'uv', ok: true }],
      },
    })
    uvVersion = '0.8.3'
    const outdatedOffer = await agents.installOffer('fast-agent')
    expect(outdatedOffer.routes[0]?.details.needs).toEqual([
      { kind: 'uv', minimum: '0.12.0', found: '0.8.3', ok: false },
    ])
    uvVersion = '0.12.0'

    // Explicit install fetches into uv cache and writes uvx.json so detection turns available.
    await agents.install('minion')
    expect(ran).toEqual([
      {
        program: uvxBin,
        args: ['--from', 'minion-code==0.1.45', 'python', '--version'],
      },
    ])
    expect(await readUvxVersion(adaptersDir, 'minion')).toBe('0.1.45')
    expect(agents.status('minion')).toMatchObject({
      state: 'available',
      version: '0.1.45',
      release: { version: '0.1.45', registry: true },
    })
    expect(agents.status('fast-agent').state).toBe('not-installed')

    // 卸载后清理 uvx.json，且即使标记了 uninstalled: true，返回给客户端的详情也统一为普通“未安装”而非“已卸载”。
    await agents.uninstall('minion')
    settings.agents.minion = { uninstalled: true, enabled: false }
    await agents.check('minion')
    expect(await readUvxVersion(adaptersDir, 'minion')).toBeNull()
    expect(agents.status('minion')).toMatchObject({
      state: 'not-installed',
      uninstalled: true,
      release: null,
      reason: { kind: 'not-installed' },
      detail: `${MINION.name} is not installed.`,
    })
  })
})
