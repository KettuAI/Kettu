import { describe, expect, it } from 'vitest'
import {
  BUILTIN_MEMORY_BACKEND_ID,
  isValidExternalMemoryUrl,
  isValidMemoryBackendId,
  isValidPluginMemoryEntryId,
  isValidPluginMemoryScope,
  memoryBackendTrigger,
  normalizeMemoryProvidersConfig,
  parsePluginMemoryBackendId,
  parsePluginMemoryDelete,
  parsePluginMemoryEntry,
  parsePluginMemoryGet,
  parsePluginMemoryList,
  parsePluginMemorySessionContext,
  parsePluginMemoryStatus,
  parsePluginMemoryWrite,
  PLUGIN_MEMORY_DEADLINES,
  PLUGIN_MEMORY_EVENTS,
  PLUGIN_MEMORY_LIMITS,
  pluginMemoryBackendId,
} from './plugin-memory'

const PLUGIN_ID = 'p0123456789ab'

function validEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: 'mem_01:alpha/beta.v1',
    title: 'Use pnpm',
    description: 'Prefer pnpm over npm in this repo',
    body: 'Run pnpm test instead of npm test.',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    ...overrides,
  }
}

describe('plugin-memory IDs, triggers, and scope helpers', () => {
  it('builds and parses normalized backend IDs and activation triggers', () => {
    const full = pluginMemoryBackendId(PLUGIN_ID, 'mem0-cloud')
    expect(full).toBe(`plugin:${PLUGIN_ID}:mem0-cloud`)
    expect(parsePluginMemoryBackendId(full)).toEqual({
      pluginId: PLUGIN_ID,
      backendId: 'mem0-cloud',
    })
    expect(memoryBackendTrigger('mem0-cloud')).toBe('memoryBackend:mem0-cloud')
    expect(isValidMemoryBackendId(BUILTIN_MEMORY_BACKEND_ID)).toBe(true)
    expect(isValidMemoryBackendId(full)).toBe(true)

    expect(parsePluginMemoryBackendId('builtin')).toBeNull()
    expect(parsePluginMemoryBackendId('plugin:badid:mem0')).toBeNull()
    expect(parsePluginMemoryBackendId(`plugin:${PLUGIN_ID}:Bad_Id`)).toBeNull()
    expect(parsePluginMemoryBackendId(`plugin:${PLUGIN_ID}:`)).toBeNull()
    expect(isValidMemoryBackendId('plugin:not-valid')).toBe(false)
    expect(isValidMemoryBackendId(123)).toBe(false)
  })

  it('exposes exact event names and deadline constants', () => {
    expect(PLUGIN_MEMORY_EVENTS).toEqual({
      getStatus: 'memory.getStatus',
      getSessionContext: 'memory.getSessionContext',
      list: 'memory.list',
      get: 'memory.get',
      create: 'memory.create',
      update: 'memory.update',
      delete: 'memory.delete',
    })
    expect(PLUGIN_MEMORY_DEADLINES.sessionContextMs).toBe(1_500)
    expect(PLUGIN_MEMORY_DEADLINES.statusMs).toBe(5_000)
  })

  it('validates external entry IDs and rejects whitespace, brackets, oversized, and path traversal', () => {
    expect(isValidPluginMemoryEntryId('run-tests')).toBe(true)
    expect(isValidPluginMemoryEntryId('Mem0:UUID_1234/item.v2')).toBe(true)
    expect(isValidPluginMemoryEntryId('a'.repeat(128))).toBe(true)

    expect(isValidPluginMemoryEntryId('')).toBe(false)
    expect(isValidPluginMemoryEntryId('a'.repeat(129))).toBe(false)
    expect(isValidPluginMemoryEntryId('bad id')).toBe(false)
    expect(isValidPluginMemoryEntryId('bad[id]')).toBe(false)
    expect(isValidPluginMemoryEntryId('bad\nid')).toBe(false)
    expect(isValidPluginMemoryEntryId('../escape')).toBe(false)
    expect(isValidPluginMemoryEntryId('a/../b')).toBe(false)
    expect(isValidPluginMemoryEntryId('..')).toBe(false)
  })

  it('validates externalUrl as strictly https:// without credentials or control chars', () => {
    expect(isValidExternalMemoryUrl('https://app.mem0.ai/memories/abc-123?tab=detail')).toBe(true)
    expect(isValidExternalMemoryUrl('http://app.mem0.ai/memories/1')).toBe(false)
    expect(isValidExternalMemoryUrl('javascript:alert(1)')).toBe(false)
    expect(isValidExternalMemoryUrl('file:///etc/passwd')).toBe(false)
    expect(isValidExternalMemoryUrl('data:text/html,hi')).toBe(false)
    expect(isValidExternalMemoryUrl('https://user:pass@app.mem0.ai/m/1')).toBe(false)
    expect(isValidExternalMemoryUrl('https://app.mem0.ai/has space')).toBe(false)
    expect(isValidExternalMemoryUrl(`https://example.com/${'a'.repeat(2050)}`)).toBe(false)
    expect(isValidExternalMemoryUrl('')).toBe(false)
  })

  it('validates portable scopes and rejects local filesystem paths in projectKey', () => {
    expect(isValidPluginMemoryScope({ layer: 'global' })).toBe(true)
    expect(
      isValidPluginMemoryScope({
        layer: 'project',
        projectKey: 'kettu-a1b2c3d4e5f6',
        projectName: 'Kettu',
      }),
    ).toBe(true)
    expect(isValidPluginMemoryScope({ layer: 'bot', botId: 'bot-1', botName: 'Reviewer' })).toBe(
      true,
    )

    expect(
      isValidPluginMemoryScope({
        layer: 'project',
        projectKey: '/Users/alice/kettu',
        projectName: 'Kettu',
      }),
    ).toBe(false)
    expect(
      isValidPluginMemoryScope({
        layer: 'project',
        projectKey: 'C:\\Users\\alice\\kettu',
        projectName: 'Kettu',
      }),
    ).toBe(false)
    expect(
      isValidPluginMemoryScope({ layer: 'project', projectKey: '~/kettu', projectName: 'Kettu' }),
    ).toBe(false)
    expect(isValidPluginMemoryScope({ layer: 'global', extra: true })).toBe(false)
  })
})

describe('plugin-memory strict runtime parsers', () => {
  it('parses valid full and minimal PluginMemoryEntry payloads', () => {
    const full = parsePluginMemoryEntry(
      validEntry({
        source: { agentId: 'claude-code', sessionId: 'sess-1' },
        readOnly: true,
        externalUrl: 'https://example.com/memory/1',
      }),
    )
    expect(full.readOnly).toBe(true)
    expect(full.externalUrl).toBe('https://example.com/memory/1')
    expect(full.source).toEqual({ agentId: 'claude-code', sessionId: 'sess-1' })

    const minimal = parsePluginMemoryEntry(validEntry())
    expect(minimal.source).toBeUndefined()
    expect(minimal.readOnly).toBeUndefined()
    expect(minimal.externalUrl).toBeUndefined()
  })

  it.each([
    ['non-object', 'text'],
    ['bad id with spaces', validEntry({ id: 'has space' })],
    ['bad id with brackets', validEntry({ id: '[abc]' })],
    ['empty title', validEntry({ title: '   ' })],
    ['oversized title', validEntry({ title: 'x'.repeat(PLUGIN_MEMORY_LIMITS.entryTitle + 1) })],
    [
      'oversized description',
      validEntry({ description: 'x'.repeat(PLUGIN_MEMORY_LIMITS.entryDescription + 1) }),
    ],
    ['oversized body', validEntry({ body: 'x'.repeat(PLUGIN_MEMORY_LIMITS.entryBody + 1) })],
    ['negative createdAt', validEntry({ createdAt: -1 })],
    ['non-integer updatedAt', validEntry({ updatedAt: 1.5 })],
    ['http externalUrl', validEntry({ externalUrl: 'http://example.com/a' })],
    ['javascript externalUrl', validEntry({ externalUrl: 'javascript:alert(1)' })],
    ['non-boolean readOnly', validEntry({ readOnly: 'yes' })],
    ['invalid source', validEntry({ source: { agentId: 42, sessionId: null } })],
  ])('rejects invalid entry: %s', (_, raw) => {
    expect(() => parsePluginMemoryEntry(raw)).toThrow()
  })

  it('parses memory.getStatus and rejects invalid counts or quota', () => {
    expect(
      parsePluginMemoryStatus({
        healthy: true,
        summary: 'Connected',
        counts: { global: 3, project: 10, bot: 1 },
        quota: { used: 14, limit: 1000 },
      }),
    ).toEqual({
      healthy: true,
      summary: 'Connected',
      counts: { global: 3, project: 10, bot: 1 },
      quota: { used: 14, limit: 1000 },
    })
    expect(() => parsePluginMemoryStatus({ healthy: 'yes' })).toThrow()
    expect(() => parsePluginMemoryStatus({ healthy: true, counts: { global: -1 } })).toThrow()
    expect(() => parsePluginMemoryStatus({ healthy: true, quota: { used: 1.2 } })).toThrow()
  })

  it('parses memory.getSessionContext in entries and text modes', () => {
    expect(
      parsePluginMemorySessionContext({
        kind: 'entries',
        entries: [{ id: 'a1', title: 'T', description: 'D', updatedAt: 100 }],
        total: 5,
      }),
    ).toEqual({
      kind: 'entries',
      entries: [{ id: 'a1', title: 'T', description: 'D', updatedAt: 100 }],
      total: 5,
    })

    expect(
      parsePluginMemorySessionContext({
        kind: 'text',
        text: 'Summary of preferences',
        total: 3,
      }),
    ).toEqual({ kind: 'text', text: 'Summary of preferences', total: 3 })

    expect(() => parsePluginMemorySessionContext({ kind: 'other' })).toThrow()
    expect(() =>
      parsePluginMemorySessionContext({
        kind: 'entries',
        entries: [{ id: 'bad id', title: 'T', description: '', updatedAt: 1 }],
      }),
    ).toThrow()
    expect(() =>
      parsePluginMemorySessionContext({
        kind: 'text',
        text: 'x'.repeat(PLUGIN_MEMORY_LIMITS.maxSessionContextTextChars + 1),
      }),
    ).toThrow()
  })

  it('parses memory.list, memory.get, memory.create/update, and memory.delete', () => {
    expect(
      parsePluginMemoryList({
        items: [validEntry()],
        hasMore: true,
        total: 42,
        mode: 'semantic',
      }),
    ).toMatchObject({ hasMore: true, total: 42, mode: 'semantic' })

    expect(() =>
      parsePluginMemoryList({
        items: Array.from({ length: 101 }, (_, i) => validEntry({ id: `m-${i}` })),
        hasMore: false,
      }),
    ).toThrow()
    expect(() => parsePluginMemoryList({ items: [], hasMore: false, mode: 'fuzzy' })).toThrow()

    expect(parsePluginMemoryGet(null)).toBeNull()
    expect(parsePluginMemoryGet(validEntry())?.id).toBe('mem_01:alpha/beta.v1')

    expect(parsePluginMemoryWrite({ ok: true, entry: validEntry() })).toMatchObject({ ok: true })
    expect(
      parsePluginMemoryWrite({ ok: false, code: 'rate_limited', message: 'Slow down' }),
    ).toEqual({ ok: false, code: 'rate_limited', message: 'Slow down' })
    expect(() =>
      parsePluginMemoryWrite({ ok: false, code: 'unknown_code', message: 'Nope' }),
    ).toThrow()

    expect(parsePluginMemoryDelete({ ok: true, deleted: true })).toEqual({
      ok: true,
      deleted: true,
    })
    expect(
      parsePluginMemoryDelete({ ok: false, code: 'read_only', message: 'Cannot delete' }),
    ).toEqual({ ok: false, code: 'read_only', message: 'Cannot delete' })
  })

  it('normalizes MemoryProvidersConfig safely', () => {
    const pluginRef = pluginMemoryBackendId(PLUGIN_ID, 'mem0')
    expect(
      normalizeMemoryProvidersConfig({
        defaultBackend: pluginRef,
        layerOverrides: { global: 'builtin', project: null, bot: 'invalid-id' },
      }),
    ).toEqual({
      defaultBackend: pluginRef,
      layerOverrides: { global: 'builtin' },
    })
    expect(normalizeMemoryProvidersConfig({ defaultBackend: 'bad' })).toEqual({
      defaultBackend: 'builtin',
    })
  })
})
