import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentManager } from './agents'
import { AgentRequestError, type SessionOptions, type SessionTarget } from './connection'
import { Diagnostics } from './diagnostics'
import type { Projects } from './projects'
import { hashPromptPrefixPayload, PromptPrefixStore } from './prompt-prefix-store'
import type { ScratchFolders } from './scratch'
import { SessionManager, type SessionEvents, type SessionManagerDeps } from './sessions'
import { returnedFile, sessionsFile, type PromptPrefixPayload, type SessionRecord } from './storage'
import type { ThreadStore } from './threads/store'

let dir: string
let logs: string[]
const managers: SessionManager[] = []

const log = (level: string, message: string): void => {
  logs.push(`${level}: ${message}`)
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-prompt-prefix-'))
  logs = []
})

afterEach(async () => {
  while (managers.length > 0) {
    const mgr = managers.pop()!
    mgr.shutdown()
    await mgr.flush()
  }
  await rm(dir, { recursive: true, force: true })
})

describe('PromptPrefixStore', () => {
  it('deduplicates identical payloads into a single content-addressed file on disk', async () => {
    const storeDir = path.join(dir, 'prompt-prefixes')
    const store = new PromptPrefixStore(storeDir, { log })
    const payload: PromptPrefixPayload = {
      memory: { text: '<kettu-memory>shared</kettu-memory>' },
      botContext: '<kettu-bot-context>v1</kettu-bot-context>',
      systemPromptAppend: '<kettu-guide>shared-guide</kettu-guide>',
    }

    const first = await store.put(payload)
    const second = await store.put({
      memory: { text: '<kettu-memory>shared</kettu-memory>' },
      botContext: '<kettu-bot-context>v1</kettu-bot-context>',
      systemPromptAppend: '<kettu-guide>shared-guide</kettu-guide>',
    })

    expect(first.persisted).toBe(true)
    expect(second.persisted).toBe(true)
    expect(second.hash).toBe(first.hash)
    expect(await readdir(storeDir)).toEqual([`${first.hash}.json`])

    // Fresh store instance with empty memory cache reads back the exact payload.
    const reloaded = new PromptPrefixStore(storeDir, { log })
    expect(await reloaded.get(first.hash)).toEqual(payload)
  })

  it('preserves undefined, null, and string states for systemPromptAppend with distinct hashes', async () => {
    const storeDir = path.join(dir, 'prompt-prefixes')
    const store = new PromptPrefixStore(storeDir, { log })

    const omitted: PromptPrefixPayload = { memory: null, botContext: null }
    const explicitNull: PromptPrefixPayload = {
      memory: null,
      botContext: null,
      systemPromptAppend: null,
    }
    const textValue: PromptPrefixPayload = {
      memory: null,
      botContext: null,
      systemPromptAppend: 'Guide text',
    }

    const h1 = (await store.put(omitted)).hash
    const h2 = (await store.put(explicitNull)).hash
    const h3 = (await store.put(textValue)).hash
    expect(new Set([h1, h2, h3]).size).toBe(3)

    const reloaded = new PromptPrefixStore(storeDir, { log })
    const r1 = await reloaded.get(h1)
    const r2 = await reloaded.get(h2)
    const r3 = await reloaded.get(h3)
    expect(r1).toEqual(omitted)
    expect('systemPromptAppend' in (r1 ?? {})).toBe(false)
    expect(r2).toEqual(explicitNull)
    expect(r2?.systemPromptAppend).toBeNull()
    expect(r3).toEqual(textValue)
  })

  it('serves putQueued immediately before disk write finishes and reloads after LRU eviction', async () => {
    const storeDir = path.join(dir, 'prompt-prefixes')
    let releaseWrite!: () => void
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve
    })
    let writeCalls = 0
    const store = new PromptPrefixStore(storeDir, {
      log,
      maxCacheEntries: 1,
      writeFile: async (file, contents) => {
        writeCalls++
        await writeGate
        await mkdir(path.dirname(file), { recursive: true })
        await writeFile(file, contents, 'utf8')
      },
    })

    const first: PromptPrefixPayload = { memory: { text: 'm1' }, botContext: null }
    const second: PromptPrefixPayload = { memory: { text: 'm2' }, botContext: null }

    const h1 = store.putQueued(first)
    // Available immediately even while writeGate blocks persistence.
    const read1 = await store.get(h1)
    expect(read1).toEqual(first)
    // Mutating returned object does not corrupt the cache.
    if (read1?.memory) read1.memory.text = 'mutated'
    expect(await store.get(h1)).toEqual(first)

    const h2 = store.putQueued(second)
    // First entry was evicted from the 1-slot LRU cache, but pendingPayloads still serves it.
    expect(await store.get(h1)).toEqual(first)
    expect(await store.get(h2)).toEqual(second)

    releaseWrite()
    await store.flush()
    expect(writeCalls).toBe(2)

    // Evict h1 by reading h2, then verify h1 still reloads cleanly from disk.
    expect(await store.get(h2)).toEqual(second)
    expect(await store.get(h1)).toEqual(first)
  })

  it('rejects invalid hashes, detects corrupt files, and heals on subsequent write', async () => {
    const storeDir = path.join(dir, 'prompt-prefixes')
    const store = new PromptPrefixStore(storeDir, { log })

    for (const bad of ['', '../escape', 'A'.repeat(64), '0'.repeat(63), 'not-a-hash']) {
      expect(store.filePath(bad)).toBeNull()
      expect(await store.get(bad)).toBeNull()
    }

    // Missing valid hash returns null without warning.
    const missingHash = 'b'.repeat(64)
    expect(await store.get(missingHash)).toBeNull()
    expect(logs).toEqual([])

    const payload: PromptPrefixPayload = {
      memory: { text: 'valid-v1' },
      botContext: null,
      systemPromptAppend: 'guide',
    }
    const { hash, serialized } = hashPromptPrefixPayload(payload)
    await mkdir(storeDir, { recursive: true })
    // Write same-length tampered content to verify SHA-256 integrity validation.
    const tampered = serialized.replace('valid-v1', 'valid-v9')
    expect(Buffer.byteLength(tampered)).toBe(Buffer.byteLength(serialized))
    await writeFile(path.join(storeDir, `${hash}.json`), tampered, 'utf8')

    expect(await store.get(hash)).toBeNull()
    expect(logs.some((line) => line.includes('failed integrity check'))).toBe(true)

    // Re-writing the real payload heals the file on disk.
    const written = await store.put(payload)
    expect(written).toEqual({ hash, persisted: true })
    const fresh = new PromptPrefixStore(storeDir, { log })
    expect(await fresh.get(hash)).toEqual(payload)
  })

  it('handles ENOSPC write failures gracefully and retries on next put', async () => {
    const storeDir = path.join(dir, 'prompt-prefixes')
    let fail = true
    const store = new PromptPrefixStore(storeDir, {
      log,
      writeFile: async (file, contents) => {
        if (fail) {
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
        }
        await mkdir(path.dirname(file), { recursive: true })
        await writeFile(file, contents, 'utf8')
      },
    })

    const payload: PromptPrefixPayload = { memory: { text: 'disk-full-test' }, botContext: null }
    const attempt1 = await store.put(payload)
    expect(attempt1.persisted).toBe(false)
    expect(logs.some((line) => line.includes('ENOSPC'))).toBe(true)

    fail = false
    const attempt2 = await store.put(payload)
    expect(attempt2).toEqual({ hash: attempt1.hash, persisted: true })
    expect(await new PromptPrefixStore(storeDir).get(attempt2.hash)).toEqual(payload)
  })

  it('sweeps unreferenced hashes and orphan tmp files without removing referenced or in-flight blobs', async () => {
    const storeDir = path.join(dir, 'prompt-prefixes')
    let releaseSlowWrite!: () => void
    const slowGate = new Promise<void>((resolve) => {
      releaseSlowWrite = resolve
    })
    let delayTargetHash = ''

    const store = new PromptPrefixStore(storeDir, {
      log,
      writeFile: async (file, contents) => {
        if (delayTargetHash && file.endsWith(`${delayTargetHash}.json`)) {
          await slowGate
        }
        await mkdir(path.dirname(file), { recursive: true })
        await writeFile(file, contents, 'utf8')
      },
    })

    const kept = await store.put({ memory: { text: 'kept' }, botContext: null })
    const orphan = await store.put({ memory: { text: 'orphan' }, botContext: null })
    const inflightPayload: PromptPrefixPayload = { memory: { text: 'in-flight' }, botContext: null }
    delayTargetHash = hashPromptPrefixPayload(inflightPayload).hash
    // Pre-create an empty file so the in-flight hash is visible to readdir during sweep.
    await writeFile(path.join(storeDir, `${delayTargetHash}.json`), '', 'utf8')
    await writeFile(path.join(storeDir, `${orphan.hash}.json.deadbeef.tmp`), 'partial', 'utf8')

    const inflightHash = store.putQueued(inflightPayload)
    expect(inflightHash).toBe(delayTargetHash)

    const removed = await store.sweep(() => new Set([kept.hash]))
    expect(removed).toBe(1)

    releaseSlowWrite()
    await store.flush()

    const remaining = (await readdir(storeDir)).sort()
    expect(remaining).toEqual([`${inflightHash}.json`, `${kept.hash}.json`].sort())
    expect(await new PromptPrefixStore(storeDir).get(inflightHash)).toEqual(inflightPayload)
  })
})

describe('SessionManager prompt prefix externalization and lifecycle', () => {
  interface FakeHostState {
    memoryText: string
    botContextText: string
    nextAcp: number
    failResumeUnknown: boolean
    newAttachCalls: Array<{
      acpSessionId: string
      memory?: { text: string }
      botContext?: string
      systemPromptAppend?: string
    }>
    resumeAttachCalls: Array<{
      acpSessionId: string
      memory?: { text: string }
      botContext?: string
      systemPromptAppend?: string
    }>
    storedThreads: Map<string, { head: unknown; session: unknown; entries: Map<number, unknown> }>
  }

  function createHost(rootDir: string, repoDir: string, state: FakeHostState): SessionManager {
    const targets = new Map<string, SessionTarget>()
    const connection = {
      isClosed: false,
      systemPromptAppend: true,
      ownInstructions: true,
      closed: new Promise<void>(() => {}),
      register: (sid: string, target: SessionTarget) => {
        targets.set(sid, target)
      },
      unregister: (sid: string) => {
        targets.delete(sid)
      },
      reopen: () => {},
      newSession: vi.fn(async (_cwd: string, options: SessionOptions) => {
        const sid = `acp-ext-${state.nextAcp++}`
        state.newAttachCalls.push({
          acpSessionId: sid,
          memory: options.memory,
          botContext: options.botContext,
          systemPromptAppend: options.systemPromptAppend,
        })
        return { sessionId: sid, config: [] }
      }),
      resumeSession: vi.fn(async (sid: string, _cwd: string, options: SessionOptions) => {
        if (state.failResumeUnknown) {
          throw new AgentRequestError('agent_error', 'Session not found', -32002)
        }
        state.resumeAttachCalls.push({
          acpSessionId: sid,
          memory: options.memory,
          botContext: options.botContext,
          systemPromptAppend: options.systemPromptAppend,
        })
        return { config: [] }
      }),
      closeSession: vi.fn(async () => {}),
      prompt: vi.fn(async () => ({ stopReason: 'end_turn' as const, tokens: null })),
      cancel: async () => {},
    }
    const runtime = {
      agentId: 'claude-code' as const,
      kettu: true,
      init: { capabilities: { resumeSession: true, closeSession: true, mcpHttp: true } },
      connection,
      harnessVersion: '1.0.0',
    }
    const threads: Partial<ThreadStore> = {
      load: async (id: string) => {
        const saved = state.storedThreads.get(id)
        if (!saved || !saved.head) return null
        const entries = [...saved.entries.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([pos, entry]) => ({ pos, entry }))
        return {
          head: saved.head,
          session: saved.session,
          entries,
          setAside: [],
        } as never
      },
      write: async (id: string, change: unknown) => {
        const delta = change as {
          head?: unknown
          session?: unknown
          replace?: boolean
          cut?: number
          entries?: Array<{ pos: number; entry: unknown }>
        }
        let saved = state.storedThreads.get(id)
        if (!saved || delta.replace) {
          saved = { head: delta.head, session: delta.session, entries: new Map() }
          state.storedThreads.set(id, saved)
        }
        if (delta.head !== undefined) saved.head = delta.head
        if (delta.session !== undefined) saved.session = delta.session
        if (delta.cut !== undefined) {
          for (const pos of [...saved.entries.keys()]) {
            if (pos >= delta.cut) saved.entries.delete(pos)
          }
        }
        for (const item of delta.entries ?? []) {
          saved.entries.set(item.pos, item.entry)
        }
      },
      remove: async (ids: string[]) => {
        for (const id of ids) state.storedThreads.delete(id)
      },
      usages: async () => ({}),
    }

    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        assertEnabled: () => {},
        runningConfig: () => null,
        environmentConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: () => runtime,
        ensureReady: async () => runtime,
        name: () => 'Claude Code',
        signedIn: () => {},
        authRequired: () => {},
        hasContext: () => false,
        refreshLimits: async () => {},
      } as unknown as AgentManager,
      projects: {
        list: () => [{ path: repoDir, name: 'repo', addedAt: 1, lastOpenedAt: 1 }],
        find: (p: string) =>
          p === repoDir ? { path: repoDir, name: 'repo', addedAt: 1, lastOpenedAt: 1 } : undefined,
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(rootDir, log),
      returned: returnedFile(rootDir, log),
      portOpen: () => false,
      threads: threads as ThreadStore,
      reportsDir: path.join(rootDir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, { get: () => () => {} }),
      settings: () => ({ startModes: {} }) as never,
      timings: { releaseHiddenMs: 20, releaseShownMs: 20, releaseUnusedMs: 20 },
      memory: {
        enabled: true,
        index: async () => state.memoryText,
        save: async () => ({ id: 'm1', written: true }),
        remove: async () => false,
        undo: async () => false,
      } as unknown as SessionManagerDeps['memory'],
      botMainContext: async () => state.botContextText,
      mcp: {
        servers: () => [{ type: 'http', name: 'kettu', url: 'http://127.0.0.1:1/mcp' }],
        library: () => [],
        detached: () => {},
        turnEnded: () => {},
        guide: () => 'Static Kettu guide.',
      } as unknown as SessionManagerDeps['mcp'],
    })
    managers.push(sessions)
    return sessions
  }

  function baseRecord(overrides: Partial<SessionRecord>): SessionRecord {
    return {
      id: 's1',
      agentId: 'claude-code',
      acpSessionId: 'acp-1',
      projectPath: '/repo',
      title: 'Test',
      createdAt: 1,
      updatedAt: 2,
      lastViewedAt: null,
      parentId: null,
      origin: 'user',
      description: null,
      branch: 'main',
      ...overrides,
    }
  }

  it('migrates legacy inline promptPrefixSnapshot on load, deduplicates blobs, drops archived snapshots, and sweeps orphans', async () => {
    const repoDir = path.join(dir, 'repo-migrate')
    await mkdir(repoDir, { recursive: true })
    const prefixDir = path.join(dir, 'state', 'prompt-prefixes')
    const sharedPayload: PromptPrefixPayload = {
      memory: { text: '<kettu-memory>legacy-shared</kettu-memory>' },
      botContext: null,
      systemPromptAppend: '<kettu-guide>legacy-guide</kettu-guide>',
    }
    const archivedPayload: PromptPrefixPayload = {
      memory: { text: '<kettu-memory>archived-only</kettu-memory>' },
      botContext: null,
      systemPromptAppend: '<kettu-guide>archived-guide</kettu-guide>',
    }
    const staleHash = 'c'.repeat(64)
    await mkdir(prefixDir, { recursive: true })
    await writeFile(path.join(prefixDir, `${staleHash}.json`), '{}', 'utf8')

    // Seed a legacy sessions.json with inline promptPrefixSnapshot across active and archived rows.
    const seed = sessionsFile(dir, log)
    seed.save({
      version: 1,
      sessions: [
        baseRecord({
          id: 'active-1',
          acpSessionId: 'acp-active-1',
          projectPath: repoDir,
          promptPrefixSnapshot: { acpSessionId: 'acp-active-1', ...sharedPayload },
        }),
        baseRecord({
          id: 'active-2',
          acpSessionId: 'acp-active-2',
          projectPath: repoDir,
          promptPrefixSnapshot: { acpSessionId: 'acp-active-2', ...sharedPayload },
        }),
        baseRecord({
          id: 'archived-parent',
          acpSessionId: 'acp-archived-1',
          projectPath: repoDir,
          archivedAt: 100,
          promptPrefixSnapshot: { acpSessionId: 'acp-archived-1', ...archivedPayload },
        }),
        baseRecord({
          id: 'archived-child',
          parentId: 'archived-parent',
          acpSessionId: 'acp-archived-child',
          projectPath: repoDir,
          promptPrefixSnapshot: { acpSessionId: 'acp-archived-child', ...archivedPayload },
        }),
        baseRecord({
          id: 'stale-mismatch',
          acpSessionId: 'acp-current',
          projectPath: repoDir,
          promptPrefixSnapshot: { acpSessionId: 'acp-old', ...archivedPayload },
        }),
      ],
    })
    await seed.flush()

    const state: FakeHostState = {
      memoryText: '<kettu-memory>new-after-restart</kettu-memory>',
      botContextText: '',
      nextAcp: 1,
      failResumeUnknown: false,
      newAttachCalls: [],
      resumeAttachCalls: [],
      storedThreads: new Map(),
    }
    const sessions = createHost(dir, repoDir, state)
    await sessions.load()
    await sessions.flush()

    const expectedHash = hashPromptPrefixPayload(sharedPayload).hash
    const prefixFiles = await readdir(prefixDir)
    // Only one deduplicated file exists; archived and stale orphan files were dropped/swept.
    expect(prefixFiles).toEqual([`${expectedHash}.json`])

    const rawIndex = JSON.parse(
      await readFile(path.join(dir, 'state', 'sessions.json'), 'utf8'),
    ) as {
      sessions: SessionRecord[]
    }
    const byId = new Map(rawIndex.sessions.map((item) => [item.id, item]))
    for (const item of rawIndex.sessions) {
      expect(item.promptPrefixSnapshot).toBeUndefined()
    }
    expect(byId.get('active-1')?.promptPrefixRef).toEqual({
      acpSessionId: 'acp-active-1',
      hash: expectedHash,
    })
    expect(byId.get('active-2')?.promptPrefixRef).toEqual({
      acpSessionId: 'acp-active-2',
      hash: expectedHash,
    })
    expect(byId.get('archived-parent')?.promptPrefixRef).toBeUndefined()
    expect(byId.get('archived-child')?.promptPrefixRef).toBeUndefined()
    expect(byId.get('stale-mismatch')?.promptPrefixRef).toBeUndefined()

    // Reconnecting active-1 after migration still uses the migrated frozen prefix byte-for-byte.
    await sessions.prompt('active-1', [{ type: 'text', text: 'Resume after migration' }])
    await vi.waitFor(() => expect(state.resumeAttachCalls).toHaveLength(1))
    expect(state.resumeAttachCalls[0]!.memory).toEqual(sharedPayload.memory)
    expect(state.resumeAttachCalls[0]!.systemPromptAppend).toBe(sharedPayload.systemPromptAppend)
  })

  it('deduplicates active sessions on disk and sweeps hashes only when no live session references them', async () => {
    const repoDir = path.join(dir, 'repo-lifecycle')
    await mkdir(repoDir, { recursive: true })
    const prefixDir = path.join(dir, 'state', 'prompt-prefixes')

    const state: FakeHostState = {
      memoryText: '<kettu-memory>stable-v1</kettu-memory>',
      botContextText: '',
      nextAcp: 1,
      failResumeUnknown: false,
      newAttachCalls: [],
      resumeAttachCalls: [],
      storedThreads: new Map(),
    }
    const sessions = createHost(dir, repoDir, state)
    await sessions.load()

    // Two active sessions with identical static prefixes share one external blob file.
    const s1 = await sessions.create({
      agentId: 'claude-code',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'Hello from s1' }],
    })
    const s2 = await sessions.create({
      agentId: 'claude-code',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'Hello from s2' }],
    })
    await vi.waitFor(() => {
      expect(sessions.summary(s1.id).status).toBe('closed')
      expect(sessions.summary(s2.id).status).toBe('closed')
    })
    await sessions.flush()

    const initialFiles = await readdir(prefixDir)
    expect(initialFiles).toHaveLength(1)
    const sharedHash = initialFiles[0]!.replace(/\.json$/, '')

    // Confirm sessions.json stores only compact promptPrefixRef and zero inline snapshots.
    const savedIndex = JSON.parse(
      await readFile(path.join(dir, 'state', 'sessions.json'), 'utf8'),
    ) as { sessions: SessionRecord[] }
    for (const rec of savedIndex.sessions) {
      expect(rec.promptPrefixSnapshot).toBeUndefined()
      expect(rec.promptPrefixRef?.hash).toBe(sharedHash)
    }

    // Archive s1: s1 drops its ref, but the shared blob MUST stay because s2 still references it.
    await sessions.archive(s1.id)
    await sessions.flush()
    const afterArchiveS1 = JSON.parse(
      await readFile(path.join(dir, 'state', 'sessions.json'), 'utf8'),
    ) as { sessions: SessionRecord[] }
    expect(afterArchiveS1.sessions.find((r) => r.id === s1.id)?.promptPrefixRef).toBeUndefined()
    expect(afterArchiveS1.sessions.find((r) => r.id === s2.id)?.promptPrefixRef?.hash).toBe(
      sharedHash,
    )
    expect(await readdir(prefixDir)).toEqual([`${sharedHash}.json`])

    // s2 still reuses the frozen v1 prefix after memory changes.
    state.memoryText = '<kettu-memory>changed-v2</kettu-memory>'
    await sessions.prompt(s2.id, [{ type: 'text', text: 'Second turn on s2' }])
    await vi.waitFor(() => expect(state.resumeAttachCalls).toHaveLength(1))
    expect(state.resumeAttachCalls[0]!.memory).toEqual({
      text: '<kettu-memory>stable-v1</kettu-memory>',
    })
    await vi.waitFor(() => expect(sessions.summary(s2.id).status).toBe('closed'))

    // Delete s2 (last holder of sharedHash): the unreferenced hash file is swept on flush.
    await sessions.delete(s2.id)
    await sessions.flush()
    expect(await readdir(prefixDir)).toEqual([])
  })

  it('drops old prefix refs and sweeps unreferenced blobs when renew replaces acpSessionId', async () => {
    const repoDir = path.join(dir, 'repo-renew')
    await mkdir(repoDir, { recursive: true })
    const prefixDir = path.join(dir, 'state', 'prompt-prefixes')

    const state: FakeHostState = {
      memoryText: '<kettu-memory>renew-v1</kettu-memory>',
      botContextText: '',
      nextAcp: 1,
      failResumeUnknown: false,
      newAttachCalls: [],
      resumeAttachCalls: [],
      storedThreads: new Map(),
    }
    const sessions = createHost(dir, repoDir, state)
    await sessions.load()

    const s1 = await sessions.create({
      agentId: 'claude-code',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'Initial turn' }],
    })
    await vi.waitFor(() => expect(sessions.summary(s1.id).status).toBe('closed'))
    await sessions.flush()

    const v1Files = await readdir(prefixDir)
    expect(v1Files).toHaveLength(1)
    const v1Hash = v1Files[0]!.replace(/\.json$/, '')

    // Trigger unknown_session renew with updated memory: old v1 hash is replaced and swept.
    state.memoryText = '<kettu-memory>renew-v2</kettu-memory>'
    state.failResumeUnknown = true
    await sessions.prompt(s1.id, [{ type: 'text', text: 'Renew turn' }])
    await vi.waitFor(() => expect(state.newAttachCalls).toHaveLength(2))
    await vi.waitFor(() => expect(sessions.summary(s1.id).status).toBe('closed'))
    await sessions.flush()

    const v2Files = await readdir(prefixDir)
    expect(v2Files).toHaveLength(1)
    const v2Hash = v2Files[0]!.replace(/\.json$/, '')
    expect(v2Hash).not.toBe(v1Hash)

    const saved = JSON.parse(await readFile(path.join(dir, 'state', 'sessions.json'), 'utf8')) as {
      sessions: SessionRecord[]
    }
    expect(saved.sessions.find((r) => r.id === s1.id)?.promptPrefixRef).toEqual({
      acpSessionId: state.newAttachCalls[1]!.acpSessionId,
      hash: v2Hash,
    })
  })

  it('self-heals when an external prefix blob is missing on disk and never sweeps a readOnly newer index', async () => {
    const repoDir = path.join(dir, 'repo-heal')
    await mkdir(repoDir, { recursive: true })
    const prefixDir = path.join(dir, 'state', 'prompt-prefixes')

    const state: FakeHostState = {
      memoryText: '<kettu-memory>heal-v1</kettu-memory>',
      botContextText: '',
      nextAcp: 1,
      failResumeUnknown: false,
      newAttachCalls: [],
      resumeAttachCalls: [],
      storedThreads: new Map(),
    }
    const sessions = createHost(dir, repoDir, state)
    await sessions.load()

    const s1 = await sessions.create({
      agentId: 'claude-code',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'Start session' }],
    })
    await vi.waitFor(() => expect(sessions.summary(s1.id).status).toBe('closed'))
    await sessions.flush()
    sessions.shutdown()

    // Delete the external blob to simulate manual cleanup or lost cache file.
    const oldFiles = await readdir(prefixDir)
    expect(oldFiles).toHaveLength(1)
    await rm(path.join(prefixDir, oldFiles[0]!), { force: true })

    // Restart with updated memory: missing blob self-heals cleanly and re-freezes the fresh prefix.
    state.memoryText = '<kettu-memory>heal-v2</kettu-memory>'
    const restarted = createHost(dir, repoDir, state)
    await restarted.load()
    await restarted.prompt(s1.id, [{ type: 'text', text: 'Reconnect after missing blob' }])
    await vi.waitFor(() => expect(state.resumeAttachCalls).toHaveLength(1))
    expect(state.resumeAttachCalls[0]!.memory).toEqual({
      text: '<kettu-memory>heal-v2</kettu-memory>',
    })
    await vi.waitFor(() => expect(restarted.summary(s1.id).status).toBe('closed'))
    await restarted.flush()
    restarted.shutdown()

    const healedFiles = await readdir(prefixDir)
    expect(healedFiles).toHaveLength(1)

    // Write a future-version sessions.json (readOnly): loading must NOT sweep existing prefix blobs.
    await writeFile(
      path.join(dir, 'state', 'sessions.json'),
      JSON.stringify({ version: 99, sessions: [] }),
      'utf8',
    )
    const olderApp = createHost(dir, repoDir, state)
    await olderApp.load()
    await olderApp.flush()
    expect(await readdir(prefixDir)).toEqual(healedFiles)
  })
})
