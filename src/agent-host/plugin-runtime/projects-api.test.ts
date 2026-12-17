// Unit and QuickJS sandbox security boundary tests for the `projects.add` plugin API:
// - Explicit `projects.add` permission enforcement inside QuickJS sandbox
// - Strict option validation and path safety checks (traversal, roots, OS/secret/Kettu dirs, symlinks)
// - Mandatory user confirmation card lifecycle (approve, custom name, decline, expire, already_registered, archived)
// - Anti-spam / concurrency / rate-limit / TOCTOU re-validation / plugin unload / disconnect cleanup

import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { HostEvent, Project } from '@shared/agent-host'
import { pluginCallWaitMs, PLUGIN_PROJECT_ADD_WAIT_MS } from '@shared/plugin-host'
import type { PluginProjectAddAsk, PluginProjectAddResult } from '@shared/plugins'
import type { PortChannel } from '@shared/port-channel'
import { loadEngine, type Engine } from '../../plugin-host/engine'
import { createPluginService } from '../../plugin-host/start'
import { missingPermission } from './call'
import { PluginHostClient } from './client'
import { parseProjectAddInput, PluginProjectAddService, projectCalls } from './projects-api'

let engine: Engine
const tempDirs: string[] = []

beforeAll(async () => {
  const wasm = createRequire(import.meta.url).resolve('@jitl/quickjs-wasmfile-release-sync/wasm')
  engine = await loadEngine(new Uint8Array(await readFile(wasm)))
})

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), prefix))
  const canonical = await realpath(raw)
  tempDirs.push(canonical)
  return canonical
}

function pair<A, B>(): [PortChannel<A>, PortChannel<B>] {
  let aMsg: ((data: unknown) => void) | undefined
  let bMsg: ((data: unknown) => void) | undefined
  let aClose: (() => void) | undefined
  let bClose: (() => void) | undefined
  let closed = false
  const close = (): void => {
    if (closed) return
    closed = true
    queueMicrotask(() => {
      aClose?.()
      bClose?.()
    })
  }
  return [
    {
      send: (data) => {
        if (!closed) queueMicrotask(() => bMsg?.(structuredClone(data)))
      },
      onMessage: (listener) => {
        aMsg = listener
      },
      onClose: (listener) => {
        aClose = listener
      },
      close,
    },
    {
      send: (data) => {
        if (!closed) queueMicrotask(() => aMsg?.(structuredClone(data)))
      },
      onMessage: (listener) => {
        bMsg = listener
      },
      onClose: (listener) => {
        bClose = listener
      },
      close,
    },
  ]
}

function makeProject(folder: string, overrides: Partial<Project> = {}): Project {
  return {
    path: folder,
    name: path.basename(folder),
    missing: false,
    lastOpenedAt: 1_000,
    pinnedAt: null,
    archivedAt: null,
    order: null,
    sessionSort: 'activity',
    ...overrides,
  }
}

interface HarnessOptions {
  homeDir?: string
  userDataPath?: string
  projects?: Project[]
  ports?: string[]
  confirmMs?: number
  rateLimit?: number
  rateWindowMs?: number
  now?: () => number
}

function createHarness(opts: HarnessOptions = {}) {
  const events: HostEvent[] = []
  const projects: Project[] = [...(opts.projects ?? [])]
  const ports = new Set<string>(opts.ports ?? ['port-1'])
  const plugins = new Map<string, { name: string; title: string; icon: string | null }>([
    ['p0123456789ab', { name: 'remote-hand', title: 'Remote Hand', icon: null }],
    ['p999999999999', { name: 'other-plugin', title: 'Other Plugin', icon: null }],
  ])
  const addProject = vi.fn(async (canonicalPath: string, options?: { name?: string }) => {
    const existing = projects.find((p) => p.path === canonicalPath)
    if (existing) {
      existing.archivedAt = null
      if (options?.name) {
        existing.name = options.name
        existing.customName = true
      }
      return { ...existing }
    }
    const base = path.basename(canonicalPath)
    const created = makeProject(canonicalPath, {
      name: options?.name ?? base,
      ...(options?.name && options.name !== base ? { customName: true } : {}),
    })
    projects.push(created)
    return { ...created }
  })

  const service = new PluginProjectAddService({
    platform:
      process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
    homeDir: () => opts.homeDir ?? '/Users/tester',
    userDataPath: opts.userDataPath ?? '/Users/tester/Library/Application Support/Kettu',
    hostName: () => 'Studio Mac',
    projects: () => projects,
    addProject,
    pluginInfo: (id) => plugins.get(id) ?? null,
    interactivePorts: () => [...ports],
    isInteractivePort: (portId) => ports.has(portId),
    broadcast: (event) => {
      events.push(event)
    },
    ...(opts.confirmMs !== undefined ? { confirmMs: opts.confirmMs } : {}),
    ...(opts.rateLimit !== undefined ? { rateLimit: opts.rateLimit } : {}),
    ...(opts.rateWindowMs !== undefined ? { rateWindowMs: opts.rateWindowMs } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  })

  const lastAsked = (): PluginProjectAddAsk | undefined => {
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]!
      if (event.type === 'plugins.projectAddAsked') return event.ask
    }
    return undefined
  }

  return { service, events, projects, ports, plugins, addProject, lastAsked }
}

describe('projects.add permission enforcement and timeout configuration', () => {
  it('declares projects.add permission, blocks without it, and uses the extended confirmation wait cap', () => {
    const calls = projectCalls()
    const entry = calls['projects.add']!
    expect(entry.permission).toBe('projects.add')
    expect(missingPermission(entry.permission, [])).toBe('projects.add')
    expect(missingPermission(entry.permission, ['sessions.start', 'remote.hosts'])).toBe(
      'projects.add',
    )
    expect(missingPermission(entry.permission, ['projects.add'])).toBeNull()
    expect(pluginCallWaitMs('projects.add', [{ path: '/tmp/repo' }])).toBe(
      PLUGIN_PROJECT_ADD_WAIT_MS,
    )
  })

  it('rejects calls without projects.add inside QuickJS sandbox and succeeds once granted and confirmed', async () => {
    const baseDir = await makeTempDir('kettu-proj-add-sandbox-')
    const repoDir = path.join(baseDir, 'mirror-repo')
    await mkdir(repoDir)
    const h = createHarness({ homeDir: path.join(baseDir, 'fake-home') })
    h.plugins.set('p-allowed', { name: 'remote-hand', title: 'Remote Hand', icon: null })

    const scripts = new Map<string, string>()
    let service: ReturnType<typeof createPluginService> | null = null
    const stopService = (): void => {
      service?.stop()
    }
    const startHost = (): void => {
      const [agentEnd, pluginEnd] = pair()
      service = createPluginService({
        engine,
        readScript: async (file) => scripts.get(file)!,
        log: () => {},
        limits: { callMs: 200, answerMs: 5_000 },
      })
      service.connect(pluginEnd)
      client.attach(agentEnd)
    }
    const client = new PluginHostClient({
      want: (run) => {
        if (run) queueMicrotask(startHost)
        else stopService()
      },
      functions: projectCalls(h.service),
      log: () => {},
      timings: { startMs: 2_000, idleStopMs: 50, crashWindowMs: 200 },
    })

    const source = `
      exports.addRepo = async (opts) => {
        try {
          const result = await kettu.call('projects.add', opts)
          return { ok: true, result }
        } catch (err) {
          return { ok: false, message: String((err && err.message) || err) }
        }
      }
    `
    scripts.set('/p-denied.js', source)
    scripts.set('/p-other.js', source)
    scripts.set('/p-allowed.js', source)

    client.register(
      { id: 'p-denied', scriptPath: '/p-denied.js', activation: ['tool:addRepo'] },
      [],
    )
    client.register({ id: 'p-other', scriptPath: '/p-other.js', activation: ['tool:addRepo'] }, [
      'sessions.start',
    ])
    client.register(
      { id: 'p-allowed', scriptPath: '/p-allowed.js', activation: ['tool:addRepo'] },
      ['projects.add'],
    )

    try {
      await client.activate('p-denied', 'tool:addRepo')
      const denied = (await client.call('p-denied', 'addRepo', [{ path: repoDir }])) as {
        ok: boolean
        message?: string
      }
      expect(denied.ok).toBe(false)
      expect(denied.message).toContain('projects.add')

      await client.activate('p-other', 'tool:addRepo')
      const other = (await client.call('p-other', 'addRepo', [{ path: repoDir }])) as {
        ok: boolean
        message?: string
      }
      expect(other.ok).toBe(false)
      expect(other.message).toContain('projects.add')
      expect(h.events).toHaveLength(0)

      await client.activate('p-allowed', 'tool:addRepo')
      const pendingCall = client.call('p-allowed', 'addRepo', [
        { path: repoDir, name: 'Mirrored Repo', reason: 'Remote mirror on Studio Mac' },
      ])
      await vi.waitFor(() => {
        expect(h.lastAsked()).toBeDefined()
      })
      const ask = h.lastAsked()!
      expect(ask).toMatchObject({
        pluginId: 'p-allowed',
        pluginTitle: 'Remote Hand',
        path: repoDir,
        folderName: 'mirror-repo',
        name: 'Mirrored Repo',
        customName: true,
        reason: 'Remote mirror on Studio Mac',
      })
      await h.service.answer(ask.requestId, true, 'port-1')
      const allowed = (await pendingCall) as { ok: boolean; result?: PluginProjectAddResult }
      expect(allowed).toEqual({
        ok: true,
        result: {
          outcome: 'added',
          added: true,
          project: { path: repoDir, name: 'Mirrored Repo' },
        },
      })
    } finally {
      h.service.dispose()
      client.stop()
      stopService()
    }
  })
})

describe('PluginProjectAddService validation, safety, and confirmation lifecycle', () => {
  it('strictly validates options and rejects unknown keys, blank names, and control chars', () => {
    expect(() => parseProjectAddInput(null)).toThrow('object')
    expect(() => parseProjectAddInput([])).toThrow('object')
    expect(() => parseProjectAddInput({ path: '/tmp/a', extra: 1 })).toThrow('no option')
    expect(() => parseProjectAddInput({ path: '' })).toThrow()
    expect(() => parseProjectAddInput({ path: '/tmp/a\0b' })).toThrow()
    expect(() => parseProjectAddInput({ path: '/tmp/a', name: '   ' })).toThrow()
    expect(() => parseProjectAddInput({ path: '/tmp/a', name: 'a\nb' })).toThrow()
    expect(() => parseProjectAddInput({ path: '/tmp/a', name: 'x'.repeat(201) })).toThrow()
    expect(() => parseProjectAddInput({ path: '/tmp/a', reason: 'r'.repeat(501) })).toThrow()
    expect(parseProjectAddInput({ path: '  /tmp/a  ', name: '  Demo  ', reason: '   ' })).toEqual({
      path: '/tmp/a',
      name: 'Demo',
    })
  })

  it('blocks traversal, relative paths, missing paths, files, roots, system/home/secret/Kettu dirs, and symlink escapes before showing any card', async () => {
    const baseDir = await makeTempDir('kettu-proj-add-safety-')
    const homeDir = path.join(baseDir, 'home')
    const kettuData = path.join(homeDir, '.kettu')
    const sshDir = path.join(homeDir, '.ssh')
    const validFile = path.join(baseDir, 'file.txt')
    const symlinkToSsh = path.join(baseDir, 'innocent-link')
    await mkdir(kettuData, { recursive: true })
    await mkdir(sshDir, { recursive: true })
    await writeFile(validFile, 'hello', 'utf8')
    await symlink(sshDir, symlinkToSsh)

    const h = createHarness({ homeDir, userDataPath: kettuData })

    const unsafePaths = [
      'relative/path',
      `${baseDir}/../etc`,
      '/',
      '/etc',
      homeDir,
      '~',
      '~/',
      '~/.ssh',
      '~/.kettu',
      kettuData,
      sshDir,
      path.join(baseDir, 'does-not-exist'),
      validFile,
      symlinkToSsh,
    ]

    for (const candidate of unsafePaths) {
      await expect(h.service.add('p0123456789ab', { path: candidate }), candidate).rejects.toThrow()
    }
    expect(h.events).toHaveLength(0)
    expect(h.addProject).not.toHaveBeenCalled()
    h.service.dispose()
  })

  it('returns already_registered without prompting for active projects (including symlink aliases), and prompts for archived projects', async () => {
    const baseDir = await makeTempDir('kettu-proj-add-existing-')
    const activeDir = path.join(baseDir, 'active-repo')
    const activeAlias = path.join(baseDir, 'active-alias')
    const archivedDir = path.join(baseDir, 'archived-repo')
    await mkdir(activeDir)
    await mkdir(archivedDir)
    await symlink(activeDir, activeAlias)

    const h = createHarness({
      homeDir: path.join(baseDir, 'home'),
      projects: [
        makeProject(activeDir, { name: 'My Custom Active' }),
        makeProject(archivedDir, { name: 'Archived Repo', archivedAt: 500 }),
      ],
    })

    // Active project matched via canonical path or symlink returns immediately without mutating or asking.
    await expect(
      h.service.add('p0123456789ab', { path: activeAlias, name: 'Overwrite Attempt' }),
    ).resolves.toEqual({
      outcome: 'already_registered',
      added: false,
      project: { path: activeDir, name: 'My Custom Active' },
    })
    expect(h.events).toHaveLength(0)
    expect(h.addProject).not.toHaveBeenCalled()

    // Archived project MUST ask the user before restoring to the sidebar.
    const restorePromise = h.service.add('p0123456789ab', {
      path: archivedDir,
      name: 'Restored Name',
    })
    await vi.waitFor(() => expect(h.lastAsked()).toBeDefined())
    await h.service.answer(h.lastAsked()!.requestId, true, 'port-1')
    await expect(restorePromise).resolves.toEqual({
      outcome: 'added',
      added: true,
      project: { path: archivedDir, name: 'Restored Name' },
    })
    h.service.dispose()
  })

  it('handles decline, expiry, double-answer race, and panel-port authorization cleanly', async () => {
    const baseDir = await makeTempDir('kettu-proj-add-outcomes-')
    const repoA = path.join(baseDir, 'repo-a')
    const repoB = path.join(baseDir, 'repo-b')
    await mkdir(repoA)
    await mkdir(repoB)

    const h = createHarness({ homeDir: path.join(baseDir, 'home'), confirmMs: 2_000 })

    // 1. Decline settles cleanly without adding.
    const declinedPromise = h.service.add('p0123456789ab', { path: repoA })
    await vi.waitFor(() => expect(h.lastAsked()).toBeDefined(), { interval: 5 })
    const askA = h.lastAsked()!
    expect(h.service.pendingAsks()).toHaveLength(1)

    // Non-interactive (tray panel) port is forbidden from answering.
    await expect(h.service.answer(askA.requestId, true, 'panel-port')).rejects.toMatchObject({
      code: 'forbidden',
    })
    expect(h.service.pendingAsks()).toHaveLength(1)

    // Interactive port declines; a second answer sees not_found.
    await h.service.answer(askA.requestId, false, 'port-1')
    await expect(h.service.answer(askA.requestId, true, 'port-1')).rejects.toMatchObject({
      code: 'not_found',
    })
    await expect(declinedPromise).resolves.toEqual({
      outcome: 'declined',
      added: false,
      project: null,
    })
    expect(h.addProject).not.toHaveBeenCalled()
    expect(
      h.events.some(
        (e) => e.type === 'plugins.projectAddSettled' && e.requestId === askA.requestId,
      ),
    ).toBe(true)
    h.service.dispose()

    // 2. Unanswered card expires cleanly and broadcasts settled.
    const hExpire = createHarness({ homeDir: path.join(baseDir, 'home'), confirmMs: 40 })
    const expiredPromise = hExpire.service.add('p0123456789ab', { path: repoB })
    await vi.waitFor(() => expect(hExpire.lastAsked()).toBeDefined(), { interval: 5 })
    const askB = hExpire.lastAsked()!
    await expect(expiredPromise).resolves.toEqual({
      outcome: 'expired',
      added: false,
      project: null,
    })
    expect(hExpire.service.pendingAsks()).toHaveLength(0)
    expect(
      hExpire.events.some(
        (e) => e.type === 'plugins.projectAddSettled' && e.requestId === askB.requestId,
      ),
    ).toBe(true)
    hExpire.service.dispose()
  })

  it('coalesces identical concurrent requests, blocks concurrent different-path spam, and enforces rolling rate limit', async () => {
    const baseDir = await makeTempDir('kettu-proj-add-limits-')
    const repoA = path.join(baseDir, 'repo-a')
    const repoB = path.join(baseDir, 'repo-b')
    await mkdir(repoA)
    await mkdir(repoB)

    let clock = 10_000
    const h = createHarness({
      homeDir: path.join(baseDir, 'home'),
      rateLimit: 2,
      rateWindowMs: 60_000,
      now: () => clock,
    })

    // Same plugin, same path + name -> coalesced into one card.
    const p1 = h.service.add('p0123456789ab', { path: repoA })
    await vi.waitFor(() => expect(h.service.pendingAsks()).toHaveLength(1))
    const p2 = h.service.add('p0123456789ab', { path: repoA })
    expect(h.service.pendingAsks()).toHaveLength(1)

    // Same plugin, different path while one is pending -> rejected!
    await expect(h.service.add('p0123456789ab', { path: repoB })).rejects.toThrow('pending request')

    // Approve coalesced request -> both callers get the same confirmed result.
    await h.service.answer(h.service.pendingAsks()[0]!.requestId, true, 'port-1')
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toEqual(r2)
    expect(r1.outcome).toBe('added')

    // Second prompt (declined) reaches rateLimit = 2.
    const p3 = h.service.add('p0123456789ab', { path: repoB })
    await vi.waitFor(() => expect(h.service.pendingAsks()).toHaveLength(1))
    await h.service.answer(h.service.pendingAsks()[0]!.requestId, false, 'port-1')
    await expect(p3).resolves.toMatchObject({ outcome: 'declined' })

    // Third prompt within window is rate-limited.
    await expect(h.service.add('p0123456789ab', { path: repoB })).rejects.toThrow('rate limit')

    // Another plugin has its own independent quota.
    const pOther = h.service.add('p999999999999', { path: repoB })
    await vi.waitFor(() => expect(h.service.pendingAsks()).toHaveLength(1))
    await h.service.answer(h.service.pendingAsks()[0]!.requestId, false, 'port-1')
    await expect(pOther).resolves.toMatchObject({ outcome: 'declined' })

    // Once the rolling window expires, the first plugin can ask again.
    clock += 61_000
    const p4 = h.service.add('p0123456789ab', { path: repoB })
    await vi.waitFor(() => expect(h.service.pendingAsks()).toHaveLength(1))
    await h.service.answer(h.service.pendingAsks()[0]!.requestId, true, 'port-1')
    await expect(p4).resolves.toMatchObject({ outcome: 'added' })
    h.service.dispose()
  })

  it('re-validates folder safety on approval (TOCTOU symlink swap guard)', async () => {
    const baseDir = await makeTempDir('kettu-proj-add-toctou-')
    const homeDir = path.join(baseDir, 'home')
    const sshDir = path.join(homeDir, '.ssh')
    const swappedDir = path.join(baseDir, 'swapped-repo')
    await mkdir(sshDir, { recursive: true })
    await mkdir(swappedDir)

    const h = createHarness({ homeDir })
    const callPromise = h.service.add('p0123456789ab', { path: swappedDir })
    await vi.waitFor(() => expect(h.service.pendingAsks()).toHaveLength(1))
    const ask = h.service.pendingAsks()[0]!

    // Replace the confirmed folder with a symlink to ~/.ssh before the user clicks confirm.
    await rm(swappedDir, { recursive: true, force: true })
    await symlink(sshDir, swappedDir)

    await expect(h.service.answer(ask.requestId, true, 'port-1')).rejects.toMatchObject({
      code: 'invalid_params',
    })
    await expect(callPromise).rejects.toThrow()
    expect(h.addProject).not.toHaveBeenCalled()
    h.service.dispose()
  })

  it('refuses when no interactive client is connected and cancels pending cards on plugin stop or full disconnect', async () => {
    const baseDir = await makeTempDir('kettu-proj-add-lifecycle-')
    const repoDir = path.join(baseDir, 'repo')
    await mkdir(repoDir)

    // 1. Headless daemon with zero connected clients refuses immediately.
    const headless = createHarness({ homeDir: path.join(baseDir, 'home'), ports: [] })
    await expect(headless.service.add('p0123456789ab', { path: repoDir })).rejects.toThrow(
      'No Kettu client',
    )
    headless.service.dispose()

    // 2. Stopping/unloading plugin cancels its pending confirmation card.
    const h = createHarness({ homeDir: path.join(baseDir, 'home') })
    const p1 = h.service.add('p0123456789ab', { path: repoDir })
    await vi.waitFor(() => expect(h.service.pendingAsks()).toHaveLength(1))
    const ask1 = h.service.pendingAsks()[0]!
    h.service.pluginStopped('p0123456789ab')
    await expect(p1).rejects.toThrow('stopped')
    expect(h.service.pendingAsks()).toHaveLength(0)
    expect(
      h.events.some(
        (e) => e.type === 'plugins.projectAddSettled' && e.requestId === ask1.requestId,
      ),
    ).toBe(true)

    // 3. Disconnecting the last interactive port cancels pending cards.
    const p2 = h.service.add('p0123456789ab', { path: repoDir })
    await vi.waitFor(() => expect(h.service.pendingAsks()).toHaveLength(1))
    h.ports.delete('port-1')
    h.service.portClosed()
    await expect(p2).rejects.toThrow('No Kettu client remained')
    expect(h.service.pendingAsks()).toHaveLength(0)
    h.service.dispose()
  })
})
