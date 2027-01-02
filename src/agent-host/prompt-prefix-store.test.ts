import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { replyCardsPrompt, type ReplyCardMode } from '@shared/reply-cards'
import type { ConfigOption } from '@shared/thread'
import type { AgentManager } from './agents'
import { deliveryContext } from './bots/delivery'
import { CodexConnection } from './codex/connection'
import {
  AgentRequestError,
  type ConnectionHooks,
  type SessionOptions,
  type SessionTarget,
} from './connection'
import { Diagnostics } from './diagnostics'
import type { Projects } from './projects'
import { hashPromptPrefixPayload, PromptPrefixStore } from './prompt-prefix-store'
import type { ScratchFolders } from './scratch'
import { SessionManager } from './sessions'
import type { SessionEvents, SessionManagerDeps } from './sessions/deps'
import { returnedFile, sessionsFile, type PromptPrefixPayload, type SessionRecord } from './storage'
import { FakeAppServer, threadResponse, turn } from './testing/fake-app-server'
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

describe('Bot frozen prompt prefix validation on upgrade and resume (#6863)', () => {
  const LEGACY_INPLACE_BOT_CONTEXT = [
    '<kettu-bot-work>',
    'You are doing work for Kettu Bot "Ops" (@ops). This session changes code in its own git worktree on branch kettu/legacy-work; keep every change there and commit it.',
    'Before delivering, run the checks the role file names.',
    'When the checks pass, call report_delivery once with a one-line summary of what was done.',
    '',
    '## Role instructions (ROLE.md)',
    '你只负责统筹调度和结果验证。收到新会话先读 `rules/triage.md`，再把具体任务分派给工作会话执行。',
    '',
    '## Delivery rules',
    '- Run `pnpm test` before opening a PR into `dev`.',
    '</kettu-bot-work>',
  ].join('\n')

  const MODERN_WORKTREE_BOT_CONTEXT = deliveryContext({
    botName: 'Ops',
    botHandle: 'ops',
    branch: 'kettu/active-wt',
    role: '## Delivery rules\n- Run `pnpm test` before opening a PR into `dev`.',
  })

  const MAIN_BOT_CONTEXT = [
    '<kettu-bot-context>',
    'You are Kettu Bot "Ops" (@ops, id=bot-ops).',
    'This is your main chat.',
    '',
    '## Role instructions (ROLE.md)',
    '你只负责统筹调度和结果验证。收到新会话先读 `rules/triage.md`，再把具体任务分派给工作会话执行。',
    '</kettu-bot-context>',
  ].join('\n')

  function makeMemoryThreads(): ThreadStore {
    const stored = new Map<
      string,
      { head: unknown; session: unknown; entries: Map<number, unknown> }
    >()
    return {
      load: async (id: string) => {
        const saved = stored.get(id)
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
        let saved = stored.get(id)
        if (!saved || delta.replace) {
          saved = { head: delta.head, session: delta.session, entries: new Map() }
          stored.set(id, saved)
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
        for (const id of ids) stored.delete(id)
      },
      origins: async () => [],
      usages: async () => ({}),
    } as unknown as ThreadStore
  }

  function makeRecord(repoDir: string, overrides: Partial<SessionRecord>): SessionRecord {
    return {
      id: 'bot-work-1',
      agentId: 'codex',
      acpSessionId: 'thread-legacy-1',
      projectPath: repoDir,
      title: 'In-place Bot work',
      createdAt: 1,
      updatedAt: 2,
      lastViewedAt: null,
      parentId: null,
      origin: 'bot_work',
      bot: {
        botId: 'bot-ops',
        role: 'work',
        requestId: 'req-1',
        botName: 'Ops',
        botHandle: 'ops',
        sourceKind: 'main',
      },
      description: null,
      branch: null,
      ...overrides,
    }
  }

  it('drops stale frozen botContext on Codex thread/resume for legacy in-place bot_work sessions on both direct resume and model switch', async () => {
    const repoDir = path.join(dir, 'repo-codex-inplace')
    await mkdir(repoDir, { recursive: true })
    const prefixDir = path.join(dir, 'state', 'prompt-prefixes')
    const store = new PromptPrefixStore(prefixDir, { log })

    const legacyPayload: PromptPrefixPayload = {
      memory: { text: '<kettu-memory>legacy-mem-v1</kettu-memory>' },
      botContext: LEGACY_INPLACE_BOT_CONTEXT,
    }
    const controlPayload: PromptPrefixPayload = {
      memory: { text: '<kettu-memory>control-mem-v1</kettu-memory>' },
      botContext: null,
    }
    const { hash: legacyHash } = await store.put(legacyPayload)
    const { hash: controlHash } = await store.put(controlPayload)

    const seed = sessionsFile(dir, log)
    seed.save({
      version: 1,
      sessions: [
        // 1. Persisted v0.1.80 in-place Bot work session referencing stale external blob (direct resume).
        makeRecord(repoDir, {
          id: 'inplace-direct',
          acpSessionId: 'thread-inplace-direct',
          promptPrefixRef: { acpSessionId: 'thread-inplace-direct', hash: legacyHash },
        }),
        // 2. Persisted v0.1.80 in-place Bot work session with legacy inline snapshot (model switch before prompt).
        makeRecord(repoDir, {
          id: 'inplace-model-switch',
          acpSessionId: 'thread-inplace-switch',
          model: 'gpt-6.1-sol',
          promptPrefixSnapshot: {
            acpSessionId: 'thread-inplace-switch',
            ...legacyPayload,
          },
        }),
        // 3. Normal in-place Bot work control sample with botContext: null (must keep frozen memory).
        makeRecord(repoDir, {
          id: 'inplace-control',
          acpSessionId: 'thread-inplace-control',
          promptPrefixRef: { acpSessionId: 'thread-inplace-control', hash: controlHash },
        }),
      ],
    })
    await seed.flush()

    const server = new FakeAppServer()
    server.on('thread/resume', (params) =>
      threadResponse(params.threadId as string, { cwd: repoDir }),
    )
    server.on('turn/start', (params, srv) => {
      const started = turn(srv.nextTurnId())
      queueMicrotask(() => {
        srv.notify('turn/completed', {
          threadId: params.threadId,
          turn: { ...started, status: 'completed' },
        })
      })
      return { turn: started }
    })
    const codexHooks: ConnectionHooks = {
      traffic: () => {},
      account: () => {},
      balances: () => {},
      codexCredits: () => {},
      ignored: () => {},
      log: () => {},
    }
    const codexConnection = new CodexConnection(server.transport, codexHooks, {
      spec: {
        command: '/opt/codex/bin/codex',
        args: ['app-server'],
        env: {},
        shell: false,
        display: { command: '/opt/codex/bin/codex', args: ['app-server'], env: {} },
      },
      env: { HOME: dir },
      platform: 'darwin',
    })
    const init = await codexConnection.initialize('1.0.0')
    const runtime = {
      agentId: 'codex' as const,
      kettu: true,
      init,
      connection: codexConnection,
      harnessVersion: '1.0.0',
    }

    let liveMemory = '<kettu-memory>fresh-mem-v2</kettu-memory>'
    const botWorkContextSpy = vi.fn(async () => MODERN_WORKTREE_BOT_CONTEXT)
    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        assertEnabled: () => {},
        runningConfig: () => null,
        environmentConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: ConfigOption[]) => config,
        status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: () => runtime,
        ensureReady: async () => runtime,
        name: () => 'Codex',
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
      file: sessionsFile(dir, log),
      returned: returnedFile(dir, log),
      portOpen: () => false,
      threads: makeMemoryThreads(),
      reportsDir: path.join(dir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, { get: () => () => {} }),
      settings: () => ({ startModes: {} }) as never,
      timings: { releaseHiddenMs: 20, releaseShownMs: 20, releaseUnusedMs: 20 },
      memory: {
        enabled: true,
        index: async () => liveMemory,
        save: async () => ({ id: 'm1', written: true }),
        remove: async () => false,
        undo: async () => false,
      } as unknown as SessionManagerDeps['memory'],
      botWorkContext: botWorkContextSpy,
      mcp: {
        servers: () => [
          {
            type: 'http',
            name: 'kettu',
            url: 'http://127.0.0.1:1/mcp',
            headers: [],
            prompt: ['<kettu-guide>Static Codex guide.</kettu-guide>'],
          },
        ],
        library: () => [],
        detached: () => {},
        turnEnded: () => {},
        guide: () => 'Static Codex guide.',
      } as unknown as SessionManagerDeps['mcp'],
    })
    managers.push(sessions)

    await sessions.load()
    await sessions.flush()

    // Startup migration proactively dropped stale bot_work refs/snapshots and swept the legacy blob,
    // while keeping the clean control blob untouched.
    expect(await readdir(prefixDir)).toEqual([`${controlHash}.json`])

    // 1. Direct resume of the legacy in-place session: thread/resume developerInstructions MUST NOT
    //    contain either coordinator ROLE.md directives or git worktree delivery instructions.
    await sessions.prompt('inplace-direct', [{ type: 'text', text: 'Continue in place' }])
    await vi.waitFor(() => expect(sessions.summary('inplace-direct').status).toBe('closed'))
    await sessions.flush()

    const directResume = server
      .sent('thread/resume')
      .find((params) => params.threadId === 'thread-inplace-direct')
    expect(directResume).toBeDefined()
    const directInstructions = String(directResume!.developerInstructions ?? '')
    expect(directInstructions).toContain('<kettu-guide>Static Codex guide.</kettu-guide>')
    expect(directInstructions).toContain('<kettu-memory>fresh-mem-v2</kettu-memory>')
    expect(directInstructions).not.toContain('<kettu-bot-work>')
    expect(directInstructions).not.toContain('report_delivery')
    expect(directInstructions).not.toContain('## Role instructions (ROLE.md)')
    expect(directInstructions).not.toContain('rules/triage.md')
    expect(directInstructions).not.toContain('统筹调度')
    expect(botWorkContextSpy).not.toHaveBeenCalled()

    // Verify a clean prefix (botContext: null) was re-frozen and reused on the next follow-up turn.
    liveMemory = '<kettu-memory>mutated-after-refreeze</kettu-memory>'
    await sessions.prompt('inplace-direct', [{ type: 'text', text: 'Second turn in place' }])
    await vi.waitFor(() => expect(sessions.summary('inplace-direct').status).toBe('closed'))
    const directResumes = server
      .sent('thread/resume')
      .filter((params) => params.threadId === 'thread-inplace-direct')
    expect(directResumes.length).toBeGreaterThanOrEqual(2)
    const secondDirectInstructions = String(directResumes.at(-1)!.developerInstructions ?? '')
    expect(secondDirectInstructions).toContain('<kettu-memory>fresh-mem-v2</kettu-memory>')
    expect(secondDirectInstructions).not.toContain('mutated-after-refreeze')
    expect(secondDirectInstructions).not.toContain('<kettu-bot-work>')
    liveMemory = '<kettu-memory>fresh-mem-v2</kettu-memory>'

    // 2. Model switch before follow-up on the second legacy in-place session: neither the resume
    //    triggered by switching models nor the follow-up turn carries stale botContext.
    await sessions.setConfigOption('inplace-model-switch', 'model', 'gpt-5.6-luna')
    await sessions.prompt('inplace-model-switch', [
      { type: 'text', text: 'Continue after model switch' },
    ])
    await vi.waitFor(() => expect(sessions.summary('inplace-model-switch').status).toBe('closed'))

    const switchResumes = server
      .sent('thread/resume')
      .filter((params) => params.threadId === 'thread-inplace-switch')
    expect(switchResumes.length).toBeGreaterThanOrEqual(1)
    for (const resumeParams of switchResumes) {
      const instructions = String(resumeParams.developerInstructions ?? '')
      expect(instructions).not.toContain('<kettu-bot-work>')
      expect(instructions).not.toContain('report_delivery')
      expect(instructions).not.toContain('## Role instructions (ROLE.md)')
      expect(instructions).not.toContain('rules/triage.md')
      expect(instructions).not.toContain('统筹调度')
    }

    // 3. Normal control in-place session (botContext: null) retains its frozen v1 memory byte-for-byte
    //    even though live memory changed to mutated-mem-v3.
    liveMemory = '<kettu-memory>mutated-mem-v3</kettu-memory>'
    await sessions.prompt('inplace-control', [{ type: 'text', text: 'Control follow-up' }])
    await vi.waitFor(() => expect(sessions.summary('inplace-control').status).toBe('closed'))

    const controlResume = server
      .sent('thread/resume')
      .find((params) => params.threadId === 'thread-inplace-control')
    expect(controlResume).toBeDefined()
    const controlInstructions = String(controlResume!.developerInstructions ?? '')
    expect(controlInstructions).toContain('<kettu-memory>control-mem-v1</kettu-memory>')
    expect(controlInstructions).not.toContain('mutated-mem-v3')
    expect(controlInstructions).not.toContain('<kettu-bot-work>')
    expect(botWorkContextSpy).not.toHaveBeenCalled()

    server.close()
  })

  it('rejects stale frozen botContext directly in loadFrozenPromptPrefix and attachOptions without startup migration (including after model mutation and worktree removal)', async () => {
    const repoDir = path.join(dir, 'repo-direct-check')
    const removedWtDir = path.join(dir, 'wt-removed')
    await mkdir(repoDir, { recursive: true })
    await mkdir(removedWtDir, { recursive: true })
    const prefixDir = path.join(dir, 'state', 'prompt-prefixes')
    const store = new PromptPrefixStore(prefixDir, { log })

    const legacyPayload: PromptPrefixPayload = {
      memory: { text: '<kettu-memory>v1</kettu-memory>' },
      botContext: LEGACY_INPLACE_BOT_CONTEXT,
      systemPromptAppend: `<kettu-guide>\nStatic guide.\n</kettu-guide>\n\n<kettu-memory>v1</kettu-memory>\n\n${LEGACY_INPLACE_BOT_CONTEXT}`,
    }
    const cleanInPlacePayload: PromptPrefixPayload = {
      memory: { text: '<kettu-memory>clean-v1</kettu-memory>' },
      botContext: null,
      systemPromptAppend:
        '<kettu-guide>\nStatic guide.\n</kettu-guide>\n\n<kettu-memory>clean-v1</kettu-memory>',
    }
    const modernWorktreePayload: PromptPrefixPayload = {
      memory: { text: '<kettu-memory>wt-v1</kettu-memory>' },
      botContext: MODERN_WORKTREE_BOT_CONTEXT,
      systemPromptAppend: `<kettu-guide>\nStatic guide.\n</kettu-guide>\n\n<kettu-memory>wt-v1</kettu-memory>\n\n${MODERN_WORKTREE_BOT_CONTEXT}`,
    }
    const { hash: legacyHash } = await store.put(legacyPayload)
    const { hash: cleanHash } = await store.put(cleanInPlacePayload)
    const { hash: modernWtHash } = await store.put(modernWorktreePayload)

    const connection = {
      isClosed: false,
      systemPromptAppend: true,
      ownInstructions: true,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
    }
    const runtime = {
      agentId: 'codex' as const,
      kettu: true,
      init: { capabilities: { resumeSession: true, mcpHttp: true } },
      connection,
      harnessVersion: '1.0.0',
    }
    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        assertEnabled: () => {},
        runningConfig: () => null,
        environmentConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: ConfigOption[]) => config,
        status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: () => runtime,
        ensureReady: async () => runtime,
        name: () => 'Codex',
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
      file: sessionsFile(dir, log),
      returned: returnedFile(dir, log),
      portOpen: () => false,
      threads: makeMemoryThreads(),
      reportsDir: path.join(dir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, { get: () => () => {} }),
      settings: () => ({ startModes: {} }) as never,
      memory: {
        enabled: true,
        index: async () => '<kettu-memory>live-v2</kettu-memory>',
        save: async () => ({ id: 'm1', written: true }),
        remove: async () => false,
        undo: async () => false,
      } as unknown as SessionManagerDeps['memory'],
      botWorkContext: async () => MODERN_WORKTREE_BOT_CONTEXT,
      mcp: {
        servers: () => [{ type: 'http', name: 'kettu', url: 'http://127.0.0.1:1/mcp' }],
        library: () => [],
        detached: () => {},
        turnEnded: () => {},
        guide: () => 'Static guide.',
      } as unknown as SessionManagerDeps['mcp'],
    })
    managers.push(sessions)

    type InternalPrefixApi = {
      frozenPrefixes: {
        loadFrozenPromptPrefix(
          record: SessionRecord,
          freshPrefix: boolean,
        ): Promise<PromptPrefixPayload | null>
      }
      attachOptions(
        sessionId: string,
        record: SessionRecord,
        rt: typeof runtime,
        options?: { freshPrefix?: boolean },
      ): Promise<SessionOptions>
    }
    const internal = sessions as unknown as InternalPrefixApi

    // 1. Offline/direct call on stale in-place record (before and after changing record.model):
    //    loadFrozenPromptPrefix returns null and attachOptions emits no botContext or <kettu-bot-work>.
    const staleRecordBefore = makeRecord(repoDir, {
      id: 'offline-stale',
      acpSessionId: 'thread-offline-stale',
      model: 'gpt-6.1-sol',
      promptPrefixRef: { acpSessionId: 'thread-offline-stale', hash: legacyHash },
    })
    expect(
      await internal.frozenPrefixes.loadFrozenPromptPrefix(staleRecordBefore, false),
    ).toBeNull()
    expect(staleRecordBefore.promptPrefixRef).toBeUndefined()

    const staleRecordAfterModelSwitch = makeRecord(repoDir, {
      id: 'offline-stale-model',
      acpSessionId: 'thread-offline-stale',
      model: 'gpt-5.6-luna',
      promptPrefixRef: { acpSessionId: 'thread-offline-stale', hash: legacyHash },
    })
    const attachAfterSwitch = await internal.attachOptions(
      staleRecordAfterModelSwitch.id,
      staleRecordAfterModelSwitch,
      runtime,
    )
    expect(attachAfterSwitch.botContext).toBeUndefined()
    expect(attachAfterSwitch.systemPromptAppend ?? '').not.toContain('<kettu-bot-work>')
    expect(attachAfterSwitch.systemPromptAppend ?? '').not.toContain('report_delivery')
    expect(attachAfterSwitch.systemPromptAppend ?? '').not.toContain(
      '## Role instructions (ROLE.md)',
    )

    // 2. Trailing <kettu-bot-work> embedded only in systemPromptAppend (botContext: null) on an
    //    in-place bot_work session is also rejected.
    const appendOnlyStale = makeRecord(repoDir, {
      id: 'offline-append-only',
      acpSessionId: 'thread-append-only',
      promptPrefixSnapshot: {
        acpSessionId: 'thread-append-only',
        memory: { text: '<kettu-memory>v1</kettu-memory>' },
        botContext: null,
        systemPromptAppend: `<kettu-guide>\nStatic guide.\n</kettu-guide>\n\n${MODERN_WORKTREE_BOT_CONTEXT}`,
      },
    })
    expect(await internal.frozenPrefixes.loadFrozenPromptPrefix(appendOnlyStale, false)).toBeNull()

    // 3. Previously active worktree bot_work session whose worktree was removed must not reuse
    //    its old frozen <kettu-bot-work> prefix.
    const removedWorktreeRecord = makeRecord(repoDir, {
      id: 'removed-wt-work',
      acpSessionId: 'thread-removed-wt',
      branch: 'kettu/active-wt',
      worktree: {
        path: removedWtDir,
        branch: 'kettu/active-wt',
        base: 'dev',
        baseOid: 'a'.repeat(40),
        removed: 'worktree',
      },
      promptPrefixRef: { acpSessionId: 'thread-removed-wt', hash: modernWtHash },
    })
    const attachRemovedWt = await internal.attachOptions(
      removedWorktreeRecord.id,
      removedWorktreeRecord,
      runtime,
    )
    expect(attachRemovedWt.botContext).toBeUndefined()
    expect(attachRemovedWt.systemPromptAppend ?? '').not.toContain('<kettu-bot-work>')
    expect(removedWorktreeRecord.promptPrefixRef).toBeUndefined()

    // 4. Mismatched Bot tags across roles (bot_main with <kettu-bot-work>, or active-worktree
    //    bot_work with <kettu-bot-context>) are also rejected.
    const mainWithWorkTag = makeRecord(repoDir, {
      id: 'offline-main-wrong-tag',
      acpSessionId: 'thread-main-wrong-tag',
      origin: 'bot_main',
      bot: { botId: 'bot-ops', role: 'main', botName: 'Ops', botHandle: 'ops' },
      promptPrefixRef: { acpSessionId: 'thread-main-wrong-tag', hash: modernWtHash },
    })
    expect(await internal.frozenPrefixes.loadFrozenPromptPrefix(mainWithWorkTag, false)).toBeNull()

    const workWithMainTag = makeRecord(repoDir, {
      id: 'offline-work-wrong-tag',
      acpSessionId: 'thread-work-wrong-tag',
      branch: 'kettu/active-wt',
      worktree: {
        path: removedWtDir,
        branch: 'kettu/active-wt',
        base: 'dev',
        baseOid: 'b'.repeat(40),
      },
      promptPrefixSnapshot: {
        acpSessionId: 'thread-work-wrong-tag',
        memory: { text: '<kettu-memory>v1</kettu-memory>' },
        botContext: MAIN_BOT_CONTEXT,
      },
    })
    expect(await internal.frozenPrefixes.loadFrozenPromptPrefix(workWithMainTag, false)).toBeNull()

    // 5. Normal in-place control sample (botContext: null) hits frozen cache byte-for-byte before
    //    and after model change.
    const cleanRecord = makeRecord(repoDir, {
      id: 'offline-clean',
      acpSessionId: 'thread-offline-clean',
      model: 'gpt-5.6-luna',
      promptPrefixRef: { acpSessionId: 'thread-offline-clean', hash: cleanHash },
    })
    const loadedClean = await internal.frozenPrefixes.loadFrozenPromptPrefix(cleanRecord, false)
    expect(loadedClean).toEqual(cleanInPlacePayload)
    const attachClean = await internal.attachOptions(cleanRecord.id, cleanRecord, runtime)
    expect(attachClean.botContext).toBeUndefined()
    expect(attachClean.memory).toEqual(cleanInPlacePayload.memory)
    expect(attachClean.systemPromptAppend).toBe(cleanInPlacePayload.systemPromptAppend)
  })

  it('keeps valid active-worktree bot_work, bot_main, and user memory caches intact while upgrading legacy ROLE.md worktree prefixes', async () => {
    const repoDir = path.join(dir, 'repo-preserve-valid')
    const activeWtDir = path.join(dir, 'wt-active')
    const legacyLocalWtDir = path.join(dir, 'wt-legacy-local')
    const legacyRemoteWtDir = path.join(dir, 'wt-legacy-remote')
    await Promise.all([
      mkdir(repoDir, { recursive: true }),
      mkdir(activeWtDir, { recursive: true }),
      mkdir(legacyLocalWtDir, { recursive: true }),
      mkdir(legacyRemoteWtDir, { recursive: true }),
    ])
    const prefixDir = path.join(dir, 'state', 'prompt-prefixes')
    const store = new PromptPrefixStore(prefixDir, { log })

    const modernWtPayload: PromptPrefixPayload = {
      memory: { text: '<kettu-memory>wt-frozen-v1</kettu-memory>' },
      botContext: MODERN_WORKTREE_BOT_CONTEXT,
      systemPromptAppend: `<kettu-guide>\nStatic guide.\n</kettu-guide>\n\n<kettu-memory>wt-frozen-v1</kettu-memory>\n\n${MODERN_WORKTREE_BOT_CONTEXT}`,
    }
    const legacyWtPayload: PromptPrefixPayload = {
      memory: { text: '<kettu-memory>legacy-wt-v1</kettu-memory>' },
      botContext: LEGACY_INPLACE_BOT_CONTEXT,
      systemPromptAppend: `<kettu-guide>\nStatic guide.\n</kettu-guide>\n\n<kettu-memory>legacy-wt-v1</kettu-memory>\n\n${LEGACY_INPLACE_BOT_CONTEXT}`,
    }
    const mainBotPayload: PromptPrefixPayload = {
      memory: { text: '<kettu-memory>main-frozen-v1</kettu-memory>' },
      botContext: MAIN_BOT_CONTEXT,
      systemPromptAppend: `<kettu-guide>\nStatic guide.\n</kettu-guide>\n\n<kettu-memory>main-frozen-v1</kettu-memory>\n\n${MAIN_BOT_CONTEXT}`,
    }
    const userMentioningTagsPayload: PromptPrefixPayload = {
      memory: {
        text: '<kettu-memory>\nNote: fixed <kettu-bot-work> and <kettu-bot-context> leakage.\n</kettu-memory>',
      },
      botContext: null,
      systemPromptAppend:
        '<kettu-guide>\nStatic guide.\n</kettu-guide>\n\n<kettu-memory>\nNote: fixed <kettu-bot-work> and <kettu-bot-context> leakage.\n</kettu-memory>',
    }
    const leakedUserPayload: PromptPrefixPayload = {
      memory: { text: '<kettu-memory>leaked-user-v1</kettu-memory>' },
      botContext: MODERN_WORKTREE_BOT_CONTEXT,
      systemPromptAppend: `<kettu-guide>\nStatic guide.\n</kettu-guide>\n\n${MODERN_WORKTREE_BOT_CONTEXT}`,
    }

    const { hash: modernWtHash } = await store.put(modernWtPayload)
    const { hash: legacyWtHash } = await store.put(legacyWtPayload)
    const { hash: mainBotHash } = await store.put(mainBotPayload)
    const { hash: userTagsHash } = await store.put(userMentioningTagsPayload)
    const { hash: leakedUserHash } = await store.put(leakedUserPayload)

    const seed = sessionsFile(dir, log)
    seed.save({
      version: 1,
      sessions: [
        // 1. Valid active-worktree bot_work (post-#6628): MUST preserve frozen prefix byte-for-byte.
        makeRecord(repoDir, {
          id: 'wt-valid',
          agentId: 'claude-code',
          acpSessionId: 'acp-wt-valid',
          branch: 'kettu/active-wt',
          worktree: {
            path: activeWtDir,
            branch: 'kettu/active-wt',
            base: 'dev',
            baseOid: 'b'.repeat(40),
          },
          promptPrefixRef: { acpSessionId: 'acp-wt-valid', hash: modernWtHash },
        }),
        // 2. Legacy pre-#6628 active-worktree local bot_work: MUST upgrade to clean delivery context.
        makeRecord(repoDir, {
          id: 'wt-legacy-local',
          agentId: 'claude-code',
          acpSessionId: 'acp-wt-legacy-local',
          branch: 'kettu/legacy-work',
          worktree: {
            path: legacyLocalWtDir,
            branch: 'kettu/legacy-work',
            base: 'dev',
            baseOid: 'c'.repeat(40),
          },
          promptPrefixRef: { acpSessionId: 'acp-wt-legacy-local', hash: legacyWtHash },
        }),
        // 3. Legacy pre-#6628 active-worktree remote bot_work: MUST sanitize persisted record.botContext.
        makeRecord(repoDir, {
          id: 'wt-legacy-remote',
          agentId: 'claude-code',
          acpSessionId: 'acp-wt-legacy-remote',
          branch: 'kettu/legacy-work',
          bot: {
            botId: 'bot-ops',
            role: 'work',
            requestId: 'req-remote',
            homeHostId: 'host-home',
            botName: 'Ops',
            botHandle: 'ops',
            sourceKind: 'main',
          },
          botContext: LEGACY_INPLACE_BOT_CONTEXT,
          worktree: {
            path: legacyRemoteWtDir,
            branch: 'kettu/legacy-work',
            base: 'dev',
            baseOid: 'd'.repeat(40),
          },
          promptPrefixRef: { acpSessionId: 'acp-wt-legacy-remote', hash: legacyWtHash },
        }),
        // 4. Normal bot_main session with ROLE.md inside <kettu-bot-context>: MUST keep frozen prefix.
        makeRecord(repoDir, {
          id: 'bot-main-valid',
          agentId: 'claude-code',
          acpSessionId: 'acp-bot-main',
          origin: 'bot_main',
          bot: {
            botId: 'bot-ops',
            role: 'main',
            botName: 'Ops',
            botHandle: 'ops',
          },
          promptPrefixRef: { acpSessionId: 'acp-bot-main', hash: mainBotHash },
        }),
        // 5. Normal user session whose memory mentions `<kettu-bot-work>`: MUST NOT false-positive.
        {
          id: 'user-mentioning-tags',
          agentId: 'claude-code',
          acpSessionId: 'acp-user-tags',
          projectPath: repoDir,
          title: 'User discussing tags',
          createdAt: 1,
          updatedAt: 2,
          lastViewedAt: null,
          parentId: null,
          origin: 'user',
          description: null,
          branch: 'dev',
          promptPrefixRef: { acpSessionId: 'acp-user-tags', hash: userTagsHash },
        },
        // 6. Regular user session with a leaked frozen botContext: MUST drop it on resume.
        {
          id: 'user-leaked-bot',
          agentId: 'claude-code',
          acpSessionId: 'acp-user-leaked',
          projectPath: repoDir,
          title: 'Legacy copied user session',
          createdAt: 1,
          updatedAt: 2,
          lastViewedAt: null,
          parentId: null,
          origin: 'user',
          description: null,
          branch: 'dev',
          promptPrefixRef: { acpSessionId: 'acp-user-leaked', hash: leakedUserHash },
        },
      ],
    })
    await seed.flush()

    const resumeCalls = new Map<string, SessionOptions[]>()
    const connection = {
      isClosed: false,
      systemPromptAppend: true,
      ownInstructions: true,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: vi.fn(async () => ({ sessionId: 'acp-unused', config: [] })),
      resumeSession: vi.fn(async (sid: string, _cwd: string, options: SessionOptions) => {
        const list = resumeCalls.get(sid) ?? []
        list.push(options)
        resumeCalls.set(sid, list)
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
    let liveMemory = '<kettu-memory>changed-live-v2</kettu-memory>'
    let liveMainBotContext = '<kettu-bot-context>changed-main-v2</kettu-bot-context>'
    let liveWorkContext = deliveryContext({
      botName: 'Ops',
      botHandle: 'ops',
      branch: 'kettu/legacy-work',
      role: '## Delivery rules\n- Run `pnpm lint` and open a PR into `dev`.',
    })

    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        assertEnabled: () => {},
        runningConfig: () => null,
        environmentConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: ConfigOption[]) => config,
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
      file: sessionsFile(dir, log),
      returned: returnedFile(dir, log),
      portOpen: () => false,
      threads: makeMemoryThreads(),
      reportsDir: path.join(dir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, { get: () => () => {} }),
      settings: () => ({ startModes: {} }) as never,
      timings: { releaseHiddenMs: 20, releaseShownMs: 20, releaseUnusedMs: 20 },
      memory: {
        enabled: true,
        index: async () => liveMemory,
        save: async () => ({ id: 'm1', written: true }),
        remove: async () => false,
        undo: async () => false,
      } as unknown as SessionManagerDeps['memory'],
      botMainContext: async () => liveMainBotContext,
      botWorkContext: async (_botId: string, sessionId: string) =>
        sessionId === 'wt-legacy-remote' ? null : liveWorkContext,
      mcp: {
        servers: () => [{ type: 'http', name: 'kettu', url: 'http://127.0.0.1:1/mcp' }],
        library: () => [],
        detached: () => {},
        turnEnded: () => {},
        guide: () => 'Static guide.',
      } as unknown as SessionManagerDeps['mcp'],
    })
    managers.push(sessions)

    await sessions.load()
    await sessions.flush()

    // 1. Valid active-worktree bot_work preserves its frozen prefix byte-for-byte.
    await sessions.prompt('wt-valid', [{ type: 'text', text: 'Resume valid worktree' }])
    await vi.waitFor(() => expect(sessions.summary('wt-valid').status).toBe('closed'))
    const wtValidCall = resumeCalls.get('acp-wt-valid')![0]!
    expect(wtValidCall.botContext).toBe(modernWtPayload.botContext)
    expect(wtValidCall.memory).toEqual(modernWtPayload.memory)
    expect(wtValidCall.systemPromptAppend).toBe(modernWtPayload.systemPromptAppend)

    // 2. Legacy pre-#6628 active-worktree local bot_work upgrades to clean post-#6628 delivery
    //    context, re-freezes it, and keeps the newly frozen prefix stable on subsequent resumes.
    await sessions.prompt('wt-legacy-local', [{ type: 'text', text: 'Resume legacy local wt' }])
    await vi.waitFor(() => expect(sessions.summary('wt-legacy-local').status).toBe('closed'))
    const localUpgradeCall = resumeCalls.get('acp-wt-legacy-local')![0]!
    expect(localUpgradeCall.botContext).toBe(liveWorkContext)
    expect(localUpgradeCall.botContext).toContain('<kettu-bot-work>')
    expect(localUpgradeCall.botContext).not.toContain('## Role instructions (ROLE.md)')
    expect(localUpgradeCall.botContext).not.toContain('rules/triage.md')
    expect(localUpgradeCall.systemPromptAppend).not.toContain('## Role instructions (ROLE.md)')

    // Mutate live work context & memory, then resume again: must hit newly re-frozen cache.
    const frozenAfterLocalUpgrade = localUpgradeCall.botContext
    liveWorkContext = '<kettu-bot-work>\nmutated-after-upgrade\n</kettu-bot-work>'
    liveMemory = '<kettu-memory>mutated-after-upgrade</kettu-memory>'
    await sessions.prompt('wt-legacy-local', [{ type: 'text', text: 'Second turn after upgrade' }])
    await vi.waitFor(() => expect(resumeCalls.get('acp-wt-legacy-local')).toHaveLength(2))
    await vi.waitFor(() => expect(sessions.summary('wt-legacy-local').status).toBe('closed'))
    expect(resumeCalls.get('acp-wt-legacy-local')![1]!.botContext).toBe(frozenAfterLocalUpgrade)
    expect(resumeCalls.get('acp-wt-legacy-local')![1]!.memory).toEqual(localUpgradeCall.memory)

    // 3. Legacy pre-#6628 active-worktree remote bot_work sanitizes persisted record.botContext,
    //    re-freezes it, and does not cache-miss on subsequent resumes.
    await sessions.prompt('wt-legacy-remote', [{ type: 'text', text: 'Resume legacy remote wt' }])
    await vi.waitFor(() => expect(sessions.summary('wt-legacy-remote').status).toBe('closed'))
    const remoteUpgradeCall = resumeCalls.get('acp-wt-legacy-remote')![0]!
    expect(remoteUpgradeCall.botContext).toContain('<kettu-bot-work>')
    expect(remoteUpgradeCall.botContext).toContain(
      '## Delivery & check rules (apply only when changing code)',
    )
    expect(remoteUpgradeCall.botContext).toContain(
      'Run `pnpm test` before opening a PR into `dev`.',
    )
    expect(remoteUpgradeCall.botContext).not.toContain('## Role instructions (ROLE.md)')
    expect(remoteUpgradeCall.botContext).not.toContain('rules/triage.md')

    liveMemory = '<kettu-memory>mutated-again-v4</kettu-memory>'
    await sessions.prompt('wt-legacy-remote', [{ type: 'text', text: 'Second remote turn' }])
    await vi.waitFor(() => expect(resumeCalls.get('acp-wt-legacy-remote')).toHaveLength(2))
    await vi.waitFor(() => expect(sessions.summary('wt-legacy-remote').status).toBe('closed'))
    expect(resumeCalls.get('acp-wt-legacy-remote')![1]!.botContext).toBe(
      remoteUpgradeCall.botContext,
    )
    expect(resumeCalls.get('acp-wt-legacy-remote')![1]!.memory).toEqual(remoteUpgradeCall.memory)

    // 4. Normal bot_main session preserves its frozen <kettu-bot-context> (with ROLE.md) byte-for-byte.
    liveMainBotContext = '<kettu-bot-context>mutated-main-v3</kettu-bot-context>'
    await sessions.prompt('bot-main-valid', [{ type: 'text', text: 'Resume bot main' }])
    await vi.waitFor(() => expect(sessions.summary('bot-main-valid').status).toBe('closed'))
    const mainCall = resumeCalls.get('acp-bot-main')![0]!
    expect(mainCall.botContext).toBe(mainBotPayload.botContext)
    expect(mainCall.memory).toEqual(mainBotPayload.memory)
    expect(mainCall.systemPromptAppend).toBe(mainBotPayload.systemPromptAppend)

    // 5. Normal user session whose memory mentions `<kettu-bot-work>` preserves its frozen prefix.
    await sessions.prompt('user-mentioning-tags', [{ type: 'text', text: 'Resume user tags' }])
    await vi.waitFor(() => expect(sessions.summary('user-mentioning-tags').status).toBe('closed'))
    const userTagsCall = resumeCalls.get('acp-user-tags')![0]!
    expect(userTagsCall.botContext).toBeUndefined()
    expect(userTagsCall.memory).toEqual(userMentioningTagsPayload.memory)
    expect(userTagsCall.systemPromptAppend).toBe(userMentioningTagsPayload.systemPromptAppend)

    // 6. Regular user session with a leaked frozen botContext drops it and never injects it.
    await sessions.prompt('user-leaked-bot', [{ type: 'text', text: 'Resume leaked user' }])
    await vi.waitFor(() => expect(sessions.summary('user-leaked-bot').status).toBe('closed'))
    const leakedUserCall = resumeCalls.get('acp-user-leaked')![0]!
    expect(leakedUserCall.botContext).toBeUndefined()
    expect(leakedUserCall.systemPromptAppend ?? '').not.toContain('<kettu-bot-work>')
  })

  it('refreshes frozen prefixes holding current or legacy reply-cards prompts when replyCards is off while keeping bot_main context and ignoring memory quotes', async () => {
    const repoDir = path.join(dir, 'repo-reply-cards')
    await mkdir(repoDir, { recursive: true })
    const prefixDir = path.join(dir, 'state', 'prompt-prefixes')
    const store = new PromptPrefixStore(prefixDir, { log })

    const legacyV1Cards =
      'Draw cards right in your reply: a fenced `ui` block is shown as one. First its settings, one per line, then its data as a Markdown table.'
    const currentCards = replyCardsPrompt('auto')
    const userLegacyPayload: PromptPrefixPayload = {
      memory: { text: '<kettu-memory>mem-v1</kettu-memory>' },
      botContext: null,
      systemPromptAppend: `<kettu-guide>\nYou are working in Kettu.\n\n${legacyV1Cards}\n</kettu-guide>\n\n<kettu-memory>mem-v1</kettu-memory>`,
    }
    const botMainCardsPayload: PromptPrefixPayload = {
      memory: { text: '<kettu-memory>bot-mem-v1</kettu-memory>' },
      botContext: MAIN_BOT_CONTEXT,
      systemPromptAppend: `<kettu-guide>\nYou are working in Kettu.\n\n${currentCards}\n</kettu-guide>\n\n<kettu-memory>bot-mem-v1</kettu-memory>\n\n${MAIN_BOT_CONTEXT}`,
    }
    const diagramCardsPayload: PromptPrefixPayload = {
      memory: null,
      botContext: null,
      systemPromptAppend: `<diagram-note>\nWrite Mermaid or SVG.\n\n${currentCards}\n</diagram-note>`,
    }
    const memoryQuotePayload: PromptPrefixPayload = {
      memory: { text: `<kettu-memory>Note: ${legacyV1Cards}</kettu-memory>` },
      botContext: null,
      systemPromptAppend: `<kettu-guide>\nYou are working in Kettu.\n</kettu-guide>\n\n<kettu-memory>Note: ${legacyV1Cards}</kettu-memory>`,
    }

    const [
      { hash: userLegacyHash },
      { hash: botMainHash },
      { hash: diagramHash },
      { hash: quoteHash },
    ] = await Promise.all([
      store.put(userLegacyPayload),
      store.put(botMainCardsPayload),
      store.put(diagramCardsPayload),
      store.put(memoryQuotePayload),
    ])

    let replyCards: ReplyCardMode = 'auto'
    const resumeCalls = new Map<string, SessionOptions[]>()
    const connection = {
      isClosed: false,
      systemPromptAppend: true,
      ownInstructions: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      resumeSession: vi.fn(async (sid: string, _cwd: string, options: SessionOptions) => {
        const list = resumeCalls.get(sid) ?? []
        list.push(options)
        resumeCalls.set(sid, list)
        return { config: [] }
      }),
      closeSession: vi.fn(async () => {}),
      prompt: vi.fn(async () => ({ stopReason: 'end_turn' as const, tokens: null })),
      cancel: async () => {},
    }
    const runtime = {
      agentId: 'antigravity' as const,
      kettu: true,
      init: { capabilities: { resumeSession: true, closeSession: true, mcpHttp: true } },
      connection,
      harnessVersion: '1.5.20',
    }

    const seed = sessionsFile(dir, log)
    seed.save({
      version: 1,
      sessions: [
        makeRecord(repoDir, {
          id: 'user-legacy-cards',
          agentId: 'antigravity',
          origin: 'user',
          acpSessionId: 'acp-user-legacy',
          systemPromptSentTo: 'acp-user-legacy',
          promptPrefixRef: { acpSessionId: 'acp-user-legacy', hash: userLegacyHash },
        }),
        makeRecord(repoDir, {
          id: 'bot-main-cards',
          agentId: 'antigravity',
          origin: 'bot_main',
          bot: { botId: 'bot-ops', role: 'main', botName: 'Ops', botHandle: 'ops' },
          acpSessionId: 'acp-bot-cards',
          promptPrefixRef: { acpSessionId: 'acp-bot-cards', hash: botMainHash },
        }),
        makeRecord(repoDir, {
          id: 'user-memory-quote',
          agentId: 'antigravity',
          origin: 'user',
          acpSessionId: 'acp-memory-quote',
          systemPromptSentTo: 'acp-memory-quote',
          promptPrefixRef: { acpSessionId: 'acp-memory-quote', hash: quoteHash },
        }),
      ],
    })
    await seed.flush()

    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        assertEnabled: () => {},
        runningConfig: () => null,
        environmentConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: ConfigOption[]) => config,
        status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: () => runtime,
        ensureReady: async () => runtime,
        name: () => 'Antigravity',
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
      file: sessionsFile(dir, log),
      returned: returnedFile(dir, log),
      portOpen: () => false,
      threads: makeMemoryThreads(),
      reportsDir: path.join(dir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, { get: () => () => {} }),
      settings: () => ({ startModes: {}, replyCards }) as never,
      timings: { releaseHiddenMs: 20, releaseShownMs: 20, releaseUnusedMs: 20 },
      memory: {
        enabled: true,
        index: async () => '<kettu-memory>mem-rebuilt</kettu-memory>',
        save: async () => ({ id: 'm1', written: true }),
        remove: async () => false,
        undo: async () => false,
      } as unknown as SessionManagerDeps['memory'],
      botMainContext: async () => MAIN_BOT_CONTEXT,
      mcp: {
        servers: () => [{ type: 'http', name: 'kettu', url: 'http://127.0.0.1:1/mcp' }],
        library: () => [],
        detached: () => {},
        turnEnded: () => {},
        guide: () => {
          const cards = replyCardsPrompt(replyCards)
          return cards ? `You are working in Kettu.\n\n${cards}` : 'You are working in Kettu.'
        },
      } as unknown as SessionManagerDeps['mcp'],
    })
    managers.push(sessions)
    await sessions.load()
    await sessions.flush()

    type InternalApi = {
      frozenPrefixes: {
        loadFrozenPromptPrefix(
          record: SessionRecord,
          freshPrefix: boolean,
        ): Promise<PromptPrefixPayload | null>
      }
      attachOptions(
        sessionId: string,
        record: SessionRecord,
        rt: typeof runtime,
      ): Promise<SessionOptions>
    }
    const internal = sessions as unknown as InternalApi

    // 1. While replyCards is 'auto', the legacy frozen prefix stays intact byte-for-byte.
    const autoCheckRecord = makeRecord(repoDir, {
      id: 'offline-auto',
      agentId: 'antigravity',
      origin: 'user',
      acpSessionId: 'acp-auto',
      promptPrefixRef: { acpSessionId: 'acp-auto', hash: userLegacyHash },
    })
    expect(await internal.frozenPrefixes.loadFrozenPromptPrefix(autoCheckRecord, false)).toEqual(
      userLegacyPayload,
    )

    // 2. Switching replyCards to 'off' drops stale prefixes on <diagram-note>, cloned fork records,
    //    normal long sessions, and Bot main sessions, while keeping memory-only quotes untouched.
    replyCards = 'off'

    const diagramRecord = makeRecord(repoDir, {
      id: 'offline-diagram',
      agentId: 'antigravity',
      origin: 'user',
      acpSessionId: 'acp-diagram',
      promptPrefixRef: { acpSessionId: 'acp-diagram', hash: diagramHash },
    })
    expect(await internal.frozenPrefixes.loadFrozenPromptPrefix(diagramRecord, false)).toBeNull()
    expect(diagramRecord.promptPrefixRef).toBeUndefined()

    const legacySnapshotRecord = makeRecord(repoDir, {
      id: 'offline-legacy-snapshot',
      agentId: 'antigravity',
      origin: 'user',
      acpSessionId: 'acp-legacy-snap',
      promptPrefixSnapshot: {
        acpSessionId: 'acp-legacy-snap',
        ...userLegacyPayload,
      },
    })
    expect(
      await internal.frozenPrefixes.loadFrozenPromptPrefix(legacySnapshotRecord, false),
    ).toBeNull()
    expect(legacySnapshotRecord.promptPrefixSnapshot).toBeUndefined()

    const forkClone = makeRecord(repoDir, {
      id: 'user-legacy-cards',
      agentId: 'antigravity',
      origin: 'user',
      acpSessionId: 'acp-user-legacy',
      promptPrefixRef: { acpSessionId: 'acp-user-legacy', hash: userLegacyHash },
    })
    const forkAttach = await internal.attachOptions(forkClone.id, forkClone, runtime)
    expect(forkAttach.systemPromptAppend).not.toContain('Draw cards right in your reply')

    await sessions.prompt('user-legacy-cards', [{ type: 'text', text: 'Continue plain' }])
    await vi.waitFor(() => expect(sessions.summary('user-legacy-cards').status).toBe('closed'))
    const userCall = resumeCalls.get('acp-user-legacy')![0]!
    expect(userCall.systemPromptAppend).toContain(
      '<kettu-guide>\nYou are working in Kettu.\n</kettu-guide>',
    )
    expect(userCall.systemPromptAppend).not.toContain('Draw cards right in your reply')
    expect(userCall.systemPromptAppend).not.toContain('ui chart')

    await sessions.prompt('bot-main-cards', [{ type: 'text', text: 'Continue bot main' }])
    await vi.waitFor(() => expect(sessions.summary('bot-main-cards').status).toBe('closed'))
    const botCall = resumeCalls.get('acp-bot-cards')![0]!
    expect(botCall.systemPromptAppend).toContain(MAIN_BOT_CONTEXT)
    expect(botCall.systemPromptAppend).not.toContain('Default to plain Markdown')
    expect(botCall.systemPromptAppend).not.toContain('ui chart')

    await sessions.prompt('user-memory-quote', [{ type: 'text', text: 'Check memory quote' }])
    await vi.waitFor(() => expect(sessions.summary('user-memory-quote').status).toBe('closed'))
    const quoteCall = resumeCalls.get('acp-memory-quote')![0]!
    expect(quoteCall.systemPromptAppend).toBe(memoryQuotePayload.systemPromptAppend)

    // 3. Re-frozen clean hashes persist on disk and hit the cache on subsequent resumes.
    await sessions.flush()
    const saved = JSON.parse(await readFile(path.join(dir, 'state', 'sessions.json'), 'utf8')) as {
      sessions: SessionRecord[]
    }
    const savedUser = saved.sessions.find((s) => s.id === 'user-legacy-cards')!
    expect(savedUser.promptPrefixRef?.hash).toBeDefined()
    expect(savedUser.promptPrefixRef?.hash).not.toBe(userLegacyHash)
    expect(savedUser.replyCardsState).toEqual({ acpSessionId: 'acp-user-legacy', state: 'off' })
    const savedQuote = saved.sessions.find((s) => s.id === 'user-memory-quote')!
    expect(savedQuote.replyCardsState).toEqual({ acpSessionId: 'acp-memory-quote', state: 'never' })
  })
})
