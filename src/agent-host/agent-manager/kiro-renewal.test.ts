// Kiro CLI token renewal (#11681): keep plan usage without a sign-in expired error while only the
// short-lived access_token expired, and keep cached models against the single-model fallback
// returned while Kiro refreshes its token on startup while still applying real plan changes.

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { ConfigOption } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore } from '../agent-options'
import { AgentManager } from '../agents'
import { KIRO } from '../agents/kiro'
import type { AgentConnection, AgentInit, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { AgentDriver } from '../driver'
import { EnvironmentService } from '../shell-env'
import { tempFolder } from '../testing/temp'

const RESET_EPOCH_S = Math.floor((Date.now() + 86_400_000 * 10) / 1000)

const USAGE_REPLY = {
  nextDateReset: RESET_EPOCH_S,
  subscriptionInfo: { subscriptionTitle: 'KIRO PRO' },
  usageBreakdownList: [
    {
      resourceType: 'CREDIT',
      currentUsage: 20,
      currentUsageWithPrecision: 20,
      usageLimit: 1000,
      usageLimitWithPrecision: 1000,
    },
  ],
}

const FULL_MODELS: ConfigOption = {
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  value: 'claude-sonnet-5.6',
  choices: [
    { value: 'claude-sonnet-5.6', name: 'Claude Sonnet 5.6' },
    { value: 'claude-opus-5.5', name: 'Claude Opus 5.5' },
    { value: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5' },
  ],
}

const FALLBACK_SINGLE_MODEL: ConfigOption = {
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  value: 'claude-sonnet-5.5',
  choices: [{ value: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5' }],
}

const EFFORT_OPTION: ConfigOption = {
  id: 'thought_level',
  name: 'Reasoning',
  category: 'thought_level',
  type: 'select',
  value: 'medium',
  choices: [
    { value: 'low', name: 'Low' },
    { value: 'medium', name: 'Medium' },
    { value: 'high', name: 'High' },
  ],
}

const MODE_OPTION: ConfigOption = {
  id: 'mode',
  name: 'Mode',
  category: 'mode',
  type: 'select',
  value: 'default',
  choices: [{ value: 'default', name: 'Default' }],
}

const BASE_INIT: AgentInit = {
  protocolVersion: 1,
  name: 'Kiro CLI',
  version: '3.14.0',
  capabilities: {
    loadSession: false,
    listSessions: false,
    resumeSession: false,
    closeSession: true,
    deleteSession: true,
    forkSession: false,
    forkAtMessage: false,
    ownTitles: null,
    logout: false,
    authStatus: false,
    steering: false,
    mcpHttp: false,
    mcpSse: false,
    mcpStdio: true,
    prompt: { image: false, audio: false, embeddedContext: false },
  },
  authMethods: [],
  raw: null,
}

const answer = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

function writeKiroToken(dbFile: string, token: Record<string, unknown> | null): void {
  const db = new DatabaseSync(dbFile)
  db.exec('CREATE TABLE IF NOT EXISTS auth_kv (key TEXT PRIMARY KEY, value TEXT)')
  db.prepare('DELETE FROM auth_kv WHERE key = ?').run('kirocli:social:token')
  if (token) {
    db.prepare('INSERT INTO auth_kv VALUES (?, ?)').run(
      'kirocli:social:token',
      JSON.stringify(token),
    )
  }
  db.close()
}

describe('Kiro CLI token renewal and model list stability (#11681)', () => {
  const managers: AgentManager[] = []
  const timers: ReturnType<typeof setTimeout>[] = []

  const schedule = (fn: () => void, ms: number): void => {
    const id = setTimeout(() => {
      const idx = timers.indexOf(id)
      if (idx >= 0) timers.splice(idx, 1)
      fn()
    }, ms)
    timers.push(id)
  }

  afterEach(async () => {
    for (const id of timers.splice(0)) clearTimeout(id)
    vi.restoreAllMocks()
    for (const agents of managers.splice(0)) await agents.stopAll()
  })

  async function setupKiro(options: {
    token: Record<string, unknown> | null
    onNewSession?: (
      attempt: number,
      sessionId: string,
      emitConfigUpdate: (config: ConfigOption[]) => void,
    ) => ConfigOption[]
    seedCache?: ConfigOption[]
    seedLimits?: boolean
  }) {
    const root = await tempFolder('kettu-kiro-renewal-')
    const dbFile = path.join(root, 'data.sqlite3')
    writeKiroToken(dbFile, options.token)

    const store = new AgentOptionsStore({
      file: agentOptionsFile(root, () => {}),
      changed: () => {},
    })
    if (options.seedCache) {
      store.started('kiro', options.seedCache, root)
      store.pin('kiro', 'claude-opus-5.5', true)
    }

    const targets = new Map<string, SessionTarget>()
    const pendingConfigs = new Map<string, ConfigOption[][]>()
    const closedSessions: string[] = []
    let newSessionCount = 0

    const emitConfigUpdate = (sessionId: string, config: ConfigOption[]): void => {
      const target = targets.get(sessionId)
      if (target) {
        target.apply({
          patches: [{ op: 'session.update', changes: { config } }],
          effects: [],
        })
        return
      }
      const list = pendingConfigs.get(sessionId) ?? []
      list.push(config)
      pendingConfigs.set(sessionId, list)
    }

    const driver: AgentDriver = {
      kind: 'hosted',
      connect: () => {
        let resolveClosed!: () => void
        const closed = new Promise<void>((resolve) => {
          resolveClosed = resolve
        })
        const connection: AgentConnection = {
          closed,
          isClosed: false,
          unpromptedSessions: true,
          hiddenSessions: false,
          initialize: async () => BASE_INIT,
          authenticate: async () => {},
          logout: async () => {},
          close: () => {
            ;(connection as { isClosed: boolean }).isClosed = true
            resolveClosed()
          },
          newSession: async () => {
            newSessionCount++
            const sessionId = `kiro-sess-${newSessionCount}`
            const config = options.onNewSession
              ? options.onNewSession(newSessionCount, sessionId, (next) =>
                  emitConfigUpdate(sessionId, next),
                )
              : [MODE_OPTION, FULL_MODELS, EFFORT_OPTION]
            return { sessionId, config }
          },
          loadSession: async () => {
            throw new Error('unused')
          },
          resumeSession: async () => {
            throw new Error('unused')
          },
          forkSession: async () => {
            throw new Error('unused')
          },
          closeSession: async () => {},
          deleteSession: async () => {},
          listSessions: async () => ({ sessions: [], nextCursor: null }),
          register: (sessionId, target) => {
            targets.set(sessionId, target)
            const queued = pendingConfigs.get(sessionId)
            if (queued) {
              pendingConfigs.delete(sessionId)
              for (const config of queued) {
                target.apply({
                  patches: [{ op: 'session.update', changes: { config } }],
                  effects: [],
                })
              }
            }
          },
          unregister: (sessionId, target) => {
            if (!target || targets.get(sessionId) === target) targets.delete(sessionId)
          },
          reopen: () => {},
          rootOf: (id) => id,
          prompt: async () => ({ stopReason: 'end_turn', tokens: null, models: [] }),
          collect: async () => [],
          steer: async () => 'promptRequired',
          cancel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => [],
          removeHidden: async (sessionId) => {
            targets.delete(sessionId)
            closedSessions.push(sessionId)
          },
        }
        return connection
      },
    }

    const platform = process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    const agents = new AgentManager({
      catalog: [KIRO],
      platform,
      nodeRuntime,
      appVersion: '1.0.0-test',
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { HOME: root, USERPROFILE: root, KIRO_TEST_DB_PATH: dbFile, PATH: '' },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
      }),
      settings: () =>
        ({
          ...DEFAULT_SETTINGS,
          locale: 'en',
          initialSetupDone: true,
          agents: { kiro: { enabled: true } },
          addedAgents: [],
          disabledAgents: [],
          usage: { fromComputer: false },
          downloadService: false,
        }) as unknown as HostSettings,
      homeDir: root,
      adaptersDir: path.join(root, 'adapters'),
      reportsDir: path.join(root, 'reports'),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('hosted driver is used')
        },
      },
      drivers: { 'acp-folders': driver },
      detect: async () => ({
        state: 'available',
        spec: {
          command: '/fake/kiro-cli',
          args: ['acp'],
          env: {},
          shell: false,
          display: { command: 'kiro-cli', args: ['acp'], env: {} },
        },
        adapter: null,
        cli: { path: '/fake/kiro-cli', version: '3.14.0', variable: null, problem: null },
      }),
      timings: {
        limitsMs: 0,
        optionsMs: 5_000,
        kiroRefreshWaitMs: 120,
        kiroTokenPollMs: 15,
      },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })
    managers.push(agents)

    agents.hooks = {
      liveSessions: () => 0,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: async () => {},
      optionsKnown: (id) => store.known(id),
      optionsMeta: (id) => {
        const entry = store.get(id)
        if (!entry) return null
        return {
          observedAt: entry.observedAt,
          configFingerprint: null,
          hasModelOption: true,
          config: entry.config,
        }
      },
      optionsSeen: (id, config, folder, levels, speeds, opts) => {
        store.started(id, config, folder, levels, speeds, opts)
      },
      configChanged: () => {},
    }

    if (options.seedLimits) {
      agents.restore({
        version: 1,
        agents: {
          kiro: {
            account: null,
            limits: [
              {
                window: 'monthly',
                label: 'Monthly',
                usedPercent: 10,
                resetsAt: Date.now() + 86_400_000,
                state: 'ok',
                observedAt: Date.now() - 60_000,
                amount: { used: 100, total: 1000, unit: 'credits' },
              },
            ],
          },
        },
      })
    }

    await agents.detectAll()
    return {
      agents,
      store,
      dbFile,
      getNewSessionCount: () => newSessionCount,
      getRegisteredTargetCount: () => targets.size,
      closedSessions,
    }
  }

  it('keeps cached credits with limitsAwaitRun and no expired error while only access_token expired', async () => {
    const expiredAccess = {
      access_token: 'fake-access-expired',
      refresh_token: 'fake-refresh-valid',
      expires_at: new Date(Date.now() - 3_600_000).toISOString(),
      region: 'us-east-1',
    }
    const { agents, dbFile } = await setupKiro({ token: expiredAccess, seedLimits: true })
    const beforeLimits = agents.status('kiro').limits
    const beforeDb = await readFile(dbFile)
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => answer(USAGE_REPLY))

    await agents.refreshLimits('kiro', { force: true })

    const status = agents.status('kiro')
    expect(status.limits).toEqual(beforeLimits)
    expect(status.limitsAwaitRun).toBe(true)
    expect(status.limitsError).toBeUndefined()
    expect(fetch).not.toHaveBeenCalled()
    expect((await readFile(dbFile)).equals(beforeDb)).toBe(true)

    // Once Kiro CLI renews its token in SQLite, reading again clears limitsAwaitRun and updates credits.
    writeKiroToken(dbFile, {
      access_token: 'fake-access-fresh',
      refresh_token: 'fake-refresh-valid',
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      region: 'us-east-1',
    })
    await agents.refreshLimits('kiro', { force: true })
    const refreshed = agents.status('kiro')
    expect(refreshed.limitsAwaitRun).toBeUndefined()
    expect(refreshed.limitsError).toBeUndefined()
    expect(refreshed.limits[0]?.amount?.used).toBe(20)
  })

  it('reports sign-in expired when Kiro refresh_token is also expired', async () => {
    const bothExpired = {
      access_token: 'fake-access-expired',
      refresh_token: 'fake-refresh-expired',
      expires_at: new Date(Date.now() - 3_600_000).toISOString(),
      refresh_expires_at: new Date(Date.now() - 1_000).toISOString(),
      region: 'us-east-1',
    }
    const { agents } = await setupKiro({ token: bothExpired, seedLimits: true })
    await expect(agents.refreshLimits('kiro', { force: true })).rejects.toThrow(/expired/)
    const status = agents.status('kiro')
    expect(status.limitsError).toMatch(/expired/)
    expect(status.limitsAwaitRun).toBeUndefined()
  })

  it('captures a delayed config_option_update on the open hidden probe instead of collapsing cached models', async () => {
    const expiredAccess = {
      access_token: 'fake-access-expired',
      refresh_token: 'fake-refresh-valid',
      expires_at: new Date(Date.now() - 3_600_000).toISOString(),
      region: 'us-east-1',
    }
    const { agents, store, dbFile, getNewSessionCount } = await setupKiro({
      token: expiredAccess,
      seedCache: [MODE_OPTION, FULL_MODELS, EFFORT_OPTION],
      onNewSession: (_attempt, _sessionId, emitConfigUpdate) => {
        schedule(() => {
          writeKiroToken(dbFile, {
            access_token: 'fake-access-fresh',
            refresh_token: 'fake-refresh-valid',
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            region: 'us-east-1',
          })
          emitConfigUpdate([MODE_OPTION, FULL_MODELS, EFFORT_OPTION])
        }, 30)
        return [MODE_OPTION, FALLBACK_SINGLE_MODEL]
      },
    })

    await agents.readFirstOptions('kiro', true)

    expect(getNewSessionCount()).toBe(1)
    const models = store.get('kiro')?.config.find((o) => o.category === 'model')?.choices
    expect(models?.map((c) => c.value)).toEqual([
      'claude-sonnet-5.6',
      'claude-opus-5.5',
      'claude-sonnet-5.5',
    ])
    expect(store.get('kiro')?.pinned).toEqual(['claude-opus-5.5'])
  })

  it('retries hidden probe once after Kiro renews its token without sending config_option_update', async () => {
    const expiredAccess = {
      access_token: 'fake-access-expired',
      refresh_token: 'fake-refresh-valid',
      expires_at: new Date(Date.now() - 3_600_000).toISOString(),
      region: 'us-east-1',
    }
    const { agents, store, dbFile, getNewSessionCount } = await setupKiro({
      token: expiredAccess,
      seedCache: [MODE_OPTION, FULL_MODELS, EFFORT_OPTION],
      onNewSession: (attempt) => {
        if (attempt === 1) {
          schedule(() => {
            writeKiroToken(dbFile, {
              access_token: 'fake-access-fresh',
              refresh_token: 'fake-refresh-valid',
              expires_at: new Date(Date.now() + 3_600_000).toISOString(),
              region: 'us-east-1',
            })
          }, 30)
          return [MODE_OPTION, FALLBACK_SINGLE_MODEL]
        }
        return [MODE_OPTION, FULL_MODELS, EFFORT_OPTION]
      },
    })

    await agents.readFirstOptions('kiro', true)

    expect(getNewSessionCount()).toBe(2)
    const models = store.get('kiro')?.config.find((o) => o.category === 'model')?.choices
    expect(models?.map((c) => c.value)).toEqual([
      'claude-sonnet-5.6',
      'claude-opus-5.5',
      'claude-sonnet-5.5',
    ])
  })

  it('keeps cached models when Kiro still returns single-model fallback while token renewal stays pending', async () => {
    const expiredAccess = {
      access_token: 'fake-access-expired',
      refresh_token: 'fake-refresh-valid',
      expires_at: new Date(Date.now() - 3_600_000).toISOString(),
      region: 'us-east-1',
    }
    const { agents, store, getNewSessionCount } = await setupKiro({
      token: expiredAccess,
      seedCache: [MODE_OPTION, FULL_MODELS, EFFORT_OPTION],
      onNewSession: () => [MODE_OPTION, FALLBACK_SINGLE_MODEL],
    })

    await agents.readFirstOptions('kiro', true)

    expect(getNewSessionCount()).toBe(2)
    const models = store.get('kiro')?.config.find((o) => o.category === 'model')?.choices
    expect(models?.map((c) => c.value)).toEqual([
      'claude-sonnet-5.6',
      'claude-opus-5.5',
      'claude-sonnet-5.5',
    ])
  })

  it('updates cached models to a single model when the token is live and a retry confirms the plan really shrank', async () => {
    const liveToken = {
      access_token: 'fake-access-live',
      refresh_token: 'fake-refresh-valid',
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      region: 'us-east-1',
    }
    const { agents, store, getNewSessionCount } = await setupKiro({
      token: liveToken,
      seedCache: [MODE_OPTION, FULL_MODELS, EFFORT_OPTION],
      onNewSession: () => [MODE_OPTION, FALLBACK_SINGLE_MODEL],
    })

    await agents.readFirstOptions('kiro', true)

    expect(getNewSessionCount()).toBe(2)
    const models = store.get('kiro')?.config.find((o) => o.category === 'model')?.choices
    expect(models?.map((c) => c.value)).toEqual(['claude-sonnet-5.5'])
  })

  it('protects AgentOptionsStore against unconfirmed single-model Kiro session fallback until explicitly allowed', async () => {
    const root = await tempFolder('kettu-kiro-options-')
    const store = new AgentOptionsStore({
      file: agentOptionsFile(root, () => {}),
      changed: () => {},
    })
    store.started('kiro', [MODE_OPTION, FULL_MODELS, EFFORT_OPTION], root)
    store.pin('kiro', 'claude-opus-5.5', true)

    // Unconfirmed single-model started() / opened() must not wipe cached models or pinned models.
    expect(store.started('kiro', [MODE_OPTION, FALLBACK_SINGLE_MODEL], root)).toEqual([])
    store.opened('kiro', [MODE_OPTION, FALLBACK_SINGLE_MODEL])
    expect(store.get('kiro')?.config.find((o) => o.category === 'model')?.choices).toEqual(
      FULL_MODELS.choices,
    )
    expect(store.get('kiro')?.pinned).toEqual(['claude-opus-5.5'])

    // Confirmed downgrade with allowKiroShrink updates cleanly.
    store.started('kiro', [MODE_OPTION, FALLBACK_SINGLE_MODEL], root, undefined, undefined, {
      allowKiroShrink: true,
    })
    expect(store.get('kiro')?.config.find((o) => o.category === 'model')?.choices).toEqual(
      FALLBACK_SINGLE_MODEL.choices,
    )
  })

  it('auto-refreshes plan usage after a hidden Kiro probe observes the renewed token', async () => {
    const expiredAccess = {
      access_token: 'fake-access-expired',
      refresh_token: 'fake-refresh-valid',
      expires_at: new Date(Date.now() - 3_600_000).toISOString(),
      region: 'us-east-1',
    }
    const { agents, dbFile } = await setupKiro({
      token: expiredAccess,
      seedCache: [MODE_OPTION, FULL_MODELS, EFFORT_OPTION],
      seedLimits: true,
      onNewSession: (_attempt, _sessionId, emitConfigUpdate) => {
        schedule(() => {
          writeKiroToken(dbFile, {
            access_token: 'fake-access-fresh',
            refresh_token: 'fake-refresh-valid',
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            region: 'us-east-1',
          })
          emitConfigUpdate([MODE_OPTION, FULL_MODELS, EFFORT_OPTION])
        }, 25)
        return [MODE_OPTION, FALLBACK_SINGLE_MODEL]
      },
    })
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => answer(USAGE_REPLY))

    // First usage read hits expired access_token -> sets limitsAwaitRun without error.
    await agents.refreshLimits('kiro', { force: true })
    expect(agents.status('kiro').limitsAwaitRun).toBe(true)
    expect(agents.status('kiro').limitsError).toBeUndefined()
    expect(fetch).not.toHaveBeenCalled()

    // Hidden Kiro probe observes the renewed token and triggers background usage refresh.
    await agents.readFirstOptions('kiro', true)
    await vi.waitFor(() => {
      expect(agents.status('kiro').limitsAwaitRun).toBeUndefined()
      expect(agents.status('kiro').limits[0]?.amount?.used).toBe(20)
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('waits for delayed config_option_update on first launch when cache is empty and token is due for renewal', async () => {
    const expiredAccess = {
      access_token: 'fake-access-expired',
      refresh_token: 'fake-refresh-valid',
      expires_at: new Date(Date.now() - 3_600_000).toISOString(),
      region: 'us-east-1',
    }
    const { agents, store, dbFile, getNewSessionCount } = await setupKiro({
      token: expiredAccess,
      onNewSession: (_attempt, _sessionId, emitConfigUpdate) => {
        schedule(() => {
          writeKiroToken(dbFile, {
            access_token: 'fake-access-fresh',
            refresh_token: 'fake-refresh-valid',
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            region: 'us-east-1',
          })
          emitConfigUpdate([MODE_OPTION, FULL_MODELS, EFFORT_OPTION])
        }, 25)
        return [MODE_OPTION, FALLBACK_SINGLE_MODEL]
      },
    })

    await agents.readFirstOptions('kiro', true)

    expect(getNewSessionCount()).toBe(1)
    const models = store.get('kiro')?.config.find((o) => o.category === 'model')?.choices
    expect(models?.map((c) => c.value)).toEqual([
      'claude-sonnet-5.6',
      'claude-opus-5.5',
      'claude-sonnet-5.5',
    ])
  })

  it('captures an early config_option_update buffered before register() without leaving listeners attached', async () => {
    const expiredAccess = {
      access_token: 'fake-access-expired',
      refresh_token: 'fake-refresh-valid',
      expires_at: new Date(Date.now() - 3_600_000).toISOString(),
      region: 'us-east-1',
    }
    const { agents, store, getNewSessionCount, getRegisteredTargetCount } = await setupKiro({
      token: expiredAccess,
      seedCache: [MODE_OPTION, FULL_MODELS, EFFORT_OPTION],
      onNewSession: (_attempt, _sessionId, emitConfigUpdate) => {
        // Emitted synchronously during session/new before waitForKiroModelRefresh calls register().
        emitConfigUpdate([MODE_OPTION, FULL_MODELS, EFFORT_OPTION])
        return [MODE_OPTION, FALLBACK_SINGLE_MODEL]
      },
    })

    await agents.readFirstOptions('kiro', true)

    expect(getNewSessionCount()).toBe(1)
    expect(getRegisteredTargetCount()).toBe(0)
    const models = store.get('kiro')?.config.find((o) => o.category === 'model')?.choices
    expect(models?.map((c) => c.value)).toEqual([
      'claude-sonnet-5.6',
      'claude-opus-5.5',
      'claude-sonnet-5.5',
    ])
  })
})
