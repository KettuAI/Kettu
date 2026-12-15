import { describe, expect, it, vi } from 'vitest'
import { PluginRequestError, type PluginHookReply } from '@shared/plugin-host'
import {
  memoryBackendTrigger,
  pluginMemoryBackendId,
  type PluginMemoryBackendDecl,
  type PluginMemoryBackendState,
  type PluginMemoryCapabilities,
  type PluginMemoryEntry,
} from '@shared/plugin-memory'
import type { InstalledMemoryBackend } from '../plugins/service'
import { PluginMemoryBackendDispatcher, type MemoryBackendPluginClient } from './memory-backend'

const PLUGIN_ID = 'p0123456789ab'
const BACKEND_ID = 'mem0'
const FULL_ID = pluginMemoryBackendId(PLUGIN_ID, BACKEND_ID)

const FULL_CAPS: PluginMemoryCapabilities = {
  semanticSearch: true,
  write: true,
  update: true,
  delete: true,
  sessionContext: true,
}

function makeDecl(overrides: Partial<PluginMemoryBackendDecl> = {}): PluginMemoryBackendDecl {
  return {
    id: BACKEND_ID,
    title: { en: 'Mem0' },
    layers: ['global', 'project', 'bot'],
    capabilities: { ...FULL_CAPS },
    ...overrides,
  }
}

function makeEntry(overrides: Partial<PluginMemoryEntry> = {}): PluginMemoryEntry {
  return {
    id: 'mem0:entry-1',
    title: 'Use pnpm',
    description: 'Run pnpm instead of npm',
    body: 'Always run pnpm test.',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    source: { agentId: 'claude-code', sessionId: 's1' },
    ...overrides,
  }
}

function makeHarness(options?: {
  installed?: InstalledMemoryBackend | null
  state?: PluginMemoryBackendState
  decl?: PluginMemoryBackendDecl
  hookReply?: MemoryBackendPluginClient['hookReply']
  activate?: MemoryBackendPluginClient['activate']
  timings?: { sessionContextMs?: number; statusMs?: number }
}) {
  const logs: Array<{ level: string; message: string }> = []
  const activate = vi.fn<MemoryBackendPluginClient['activate']>(
    options?.activate ?? (async () => undefined),
  )
  const hookReply = vi.fn<MemoryBackendPluginClient['hookReply']>(
    options?.hookReply ?? (async (): Promise<PluginHookReply> => ({ answers: [], errors: [] })),
  )
  const installed: InstalledMemoryBackend | null =
    options && 'installed' in options
      ? (options.installed ?? null)
      : {
          pluginId: PLUGIN_ID,
          decl: options?.decl ?? makeDecl(),
          state: options?.state ?? 'ready',
          statusText: null,
        }

  const dispatcher = new PluginMemoryBackendDispatcher({
    client: { activate, hookReply },
    memoryBackendOf: (id) => (id === PLUGIN_ID ? installed : null),
    log: (level, message) => logs.push({ level, message }),
    timings: options?.timings,
  })
  return { dispatcher, activate, hookReply, logs }
}

describe('PluginMemoryBackendDispatcher', () => {
  it('activates on demand with memoryBackend:<id> and validates all 7 hook responses', async () => {
    const entry = makeEntry({ externalUrl: 'https://app.mem0.ai/m/1' })
    const { dispatcher, activate, hookReply } = makeHarness({
      hookReply: async (_id, event) => {
        switch (event) {
          case 'memory.getStatus':
            return {
              answers: [{ healthy: true, summary: 'ok', counts: { global: 2 } }],
              errors: [],
            }
          case 'memory.getSessionContext':
            return {
              answers: [
                {
                  kind: 'entries',
                  entries: [
                    {
                      id: entry.id,
                      title: entry.title,
                      description: entry.description,
                      updatedAt: entry.updatedAt,
                    },
                  ],
                  total: 1,
                },
              ],
              errors: [],
            }
          case 'memory.list':
            return {
              answers: [{ items: [entry], hasMore: false, total: 1, mode: 'semantic' }],
              errors: [],
            }
          case 'memory.get':
            return { answers: [entry], errors: [] }
          case 'memory.create':
          case 'memory.update':
            return { answers: [{ ok: true, entry }], errors: [] }
          case 'memory.delete':
            return { answers: [{ ok: true, deleted: true }], errors: [] }
          default:
            return { answers: [], errors: [] }
        }
      },
    })

    const scope = { layer: 'project' as const, projectKey: 'kettu', projectName: 'Kettu' }

    const status = await dispatcher.getStatus(FULL_ID)
    expect(status).toEqual({
      ok: true,
      result: { healthy: true, summary: 'ok', counts: { global: 2 } },
    })
    expect(activate).toHaveBeenCalledWith(PLUGIN_ID, memoryBackendTrigger(BACKEND_ID))

    const ctx = await dispatcher.getSessionContext(FULL_ID, {
      scope,
      maxBytes: 4000,
      projectName: 'Kettu',
    })
    expect(ctx.ok).toBe(true)

    const list = await dispatcher.list(FULL_ID, { scope, query: 'pnpm', offset: 0, limit: 20 })
    expect(list).toMatchObject({ ok: true, result: { mode: 'semantic', hasMore: false, total: 1 } })

    const got = await dispatcher.get(FULL_ID, { scope, id: entry.id })
    expect(got).toEqual({ ok: true, result: entry })

    const created = await dispatcher.create(FULL_ID, {
      scope,
      draft: { title: entry.title, description: entry.description, body: entry.body },
      source: { agentId: 'claude-code', sessionId: 's1' },
    })
    expect(created).toEqual({ ok: true, result: entry })

    const updated = await dispatcher.update(FULL_ID, {
      scope,
      id: entry.id,
      draft: { title: entry.title, description: entry.description, body: entry.body },
      source: { agentId: null, sessionId: null },
    })
    expect(updated).toEqual({ ok: true, result: entry })

    const deleted = await dispatcher.delete(FULL_ID, { scope, id: entry.id })
    expect(deleted).toEqual({ ok: true, result: { deleted: true } })
    expect(hookReply).toHaveBeenCalledTimes(7)
  })

  it('retries once when plugin script is concurrently deactivated (not_active)', async () => {
    let calls = 0
    const { dispatcher, activate } = makeHarness({
      hookReply: async () => {
        calls++
        if (calls === 1) {
          throw new PluginRequestError({ code: 'not_active', message: 'unloaded' })
        }
        return { answers: [{ healthy: true }], errors: [] }
      },
    })
    const res = await dispatcher.getStatus(FULL_ID)
    expect(res).toEqual({ ok: true, result: { healthy: true } })
    expect(activate).toHaveBeenCalledTimes(2)
  })

  it('enforces hard fail-open timeout on getSessionContext and status timeout on getStatus', async () => {
    const never = () => new Promise<PluginHookReply>(() => {})
    const { dispatcher, logs } = makeHarness({
      hookReply: never,
      timings: { sessionContextMs: 30, statusMs: 40 },
    })

    const t0 = Date.now()
    const ctx = await dispatcher.getSessionContext(FULL_ID, {
      scope: { layer: 'global' },
      maxBytes: 4000,
    })
    expect(ctx.ok).toBe(false)
    if (!ctx.ok) expect(ctx.code).toBe('timeout')
    expect(Date.now() - t0).toBeLessThan(500)

    const status = await dispatcher.getStatus(FULL_ID)
    expect(status.ok).toBe(false)
    if (!status.ok) expect(status.code).toBe('timeout')
    expect(logs.some((l) => l.level === 'warn' && l.message.includes('timeout'))).toBe(true)
  })

  it('short-circuits degraded plugin states (needs_setup, disabled, error, missing) without activating', async () => {
    for (const [state, expectedCode] of [
      ['needs_setup', 'needs_setup'],
      ['disabled', 'failed'],
      ['error', 'failed'],
    ] as const) {
      const { dispatcher, activate } = makeHarness({ state })
      const res = await dispatcher.list(FULL_ID, {
        scope: { layer: 'global' },
        offset: 0,
        limit: 10,
      })
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.code).toBe(expectedCode)
      expect(activate).not.toHaveBeenCalled()
    }

    const { dispatcher: missingDisp, activate: missingAct } = makeHarness({ installed: null })
    const missing = await missingDisp.getStatus(FULL_ID)
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.code).toBe('not_found')
    expect(missingAct).not.toHaveBeenCalled()
  })

  it('enforces declared layers, capabilities, and portable scope prechecks', async () => {
    const { dispatcher, activate } = makeHarness({
      decl: makeDecl({
        layers: ['global'],
        capabilities: {
          semanticSearch: false,
          write: false,
          update: false,
          delete: false,
          sessionContext: false,
        },
      }),
    })

    const badLayer = await dispatcher.list(FULL_ID, {
      scope: { layer: 'project', projectKey: 'kettu', projectName: 'Kettu' },
      offset: 0,
      limit: 10,
    })
    expect(badLayer).toMatchObject({ ok: false, code: 'invalid_params' })

    const badPathScope = await dispatcher.list(FULL_ID, {
      scope: { layer: 'project', projectKey: '/Users/alice/kettu', projectName: 'Kettu' },
      offset: 0,
      limit: 10,
    })
    expect(badPathScope).toMatchObject({ ok: false, code: 'invalid_params' })

    const readOnlyCreate = await dispatcher.create(FULL_ID, {
      scope: { layer: 'global' },
      draft: { title: 'A', description: '', body: 'B' },
      source: { agentId: null, sessionId: null },
    })
    expect(readOnlyCreate).toMatchObject({ ok: false, code: 'read_only' })

    const readOnlyUpdate = await dispatcher.update(FULL_ID, {
      scope: { layer: 'global' },
      id: 'm1',
      draft: { title: 'A', description: '', body: 'B' },
      source: { agentId: null, sessionId: null },
    })
    expect(readOnlyUpdate).toMatchObject({ ok: false, code: 'read_only' })

    const readOnlyDelete = await dispatcher.delete(FULL_ID, {
      scope: { layer: 'global' },
      id: 'm1',
    })
    expect(readOnlyDelete).toMatchObject({ ok: false, code: 'read_only' })

    const noSessionCtx = await dispatcher.getSessionContext(FULL_ID, {
      scope: { layer: 'global' },
      maxBytes: 4000,
    })
    expect(noSessionCtx).toMatchObject({ ok: false, code: 'invalid_params' })
    expect(activate).not.toHaveBeenCalled()
  })

  it('converges invalid responses (e.g. non-https externalUrl) to invalid_response and forwards structured plugin errors', async () => {
    const { dispatcher } = makeHarness({
      hookReply: async (_id, event) => {
        if (event === 'memory.get') {
          return {
            answers: [makeEntry({ externalUrl: 'http://insecure.example.com/1' })],
            errors: [],
          }
        }
        if (event === 'memory.create') {
          return {
            answers: [{ ok: false, code: 'auth_failed', message: 'Invalid Mem0 API key' }],
            errors: [],
          }
        }
        return { answers: [null], errors: [] }
      },
    })

    const badUrl = await dispatcher.get(FULL_ID, {
      scope: { layer: 'global' },
      id: 'mem0:entry-1',
    })
    expect(badUrl).toMatchObject({ ok: false, code: 'invalid_response' })

    const authErr = await dispatcher.create(FULL_ID, {
      scope: { layer: 'global' },
      draft: { title: 'T', description: '', body: 'B' },
      source: { agentId: null, sessionId: null },
    })
    expect(authErr).toEqual({ ok: false, code: 'auth_failed', message: 'Invalid Mem0 API key' })
  })
})
