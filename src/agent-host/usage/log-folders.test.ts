// A scan that was told what changed has to store what a scan that walks every log folder stores.

import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AgentId } from '@shared/thread'
import { afterEach, describe, expect, it } from 'vitest'
import { inUsageWorker } from '../testing/usage-worker'
import { ASKED_IN_TURN, LogFolders, readdir, realpath, stat, withLogFolders } from './log-folders'
import type { LogReader } from './model'
import type { LogChanges, ScanRequest } from './protocol'
import { claudeReader } from './readers/claude'
import { clineReader } from './readers/cline'
import { codebuddyReader } from './readers/codebuddy'
import { codexReader } from './readers/codex'
import { deepseekReader } from './readers/deepseek'
import { geminiReader } from './readers/gemini'
import { grokReader } from './readers/grok'
import { kimiReader } from './readers/kimi'
import { mistralVibeReader } from './readers/mistral-vibe'
import { ompReader } from './readers/omp'
import { piReader } from './readers/pi'
import { qoderReader } from './readers/qoder'
import { qwenReader } from './readers/qwen'
import { UsageStore } from './store'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-usage-folders-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface Logs {
  name: string
  reader: LogReader
  /** Under the home; it holds a folder per project, day or session. */
  root: string
  /** A session's log in such a folder. */
  file(session: string): string
  /** What the log holds after so many requests. */
  text(session: string, requests: number): string
}

const cwd = '/repo/demo'
const at = (n: number): number => Date.UTC(2026, 11, 20, 10) + n * 60_000
const iso = (n: number): string => new Date(at(n)).toISOString()
const numbers = (count: number): number[] => Array.from({ length: count }, (_, i) => i + 1)
const lines = (...values: unknown[]): string =>
  values.map((value) => `${JSON.stringify(value)}\n`).join('')

const messages: Logs['text'] = (session, requests) =>
  lines(
    ...numbers(requests).map((n) => ({
      type: 'assistant',
      timestamp: iso(n),
      sessionId: session,
      cwd,
      message: {
        id: `${session}-${n}`,
        model: 'claude-sonnet-4-6',
        stop_reason: 'end_turn',
        usage: { input_tokens: 100 * n, output_tokens: n },
      },
    })),
  )

const piMessages: Logs['text'] = (session, requests) =>
  lines(
    { type: 'session', version: 3, id: session, cwd },
    ...numbers(requests).map((n) => ({
      type: 'message',
      id: `${session}-${n}`,
      timestamp: iso(n),
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        usage: { input: 100 * n, output: n, cacheRead: 0, cacheWrite: 0 },
      },
    })),
  )

const LOGS: Logs[] = [
  {
    name: 'Claude Code',
    reader: claudeReader,
    root: '.claude/projects',
    file: (session) => `${session}.jsonl`,
    text: messages,
  },
  {
    name: 'Claude Code subagent',
    reader: claudeReader,
    root: '.claude/projects',
    file: (session) => `${session}/subagents/agent-1.jsonl`,
    text: messages,
  },
  {
    name: 'Claude Code workflow',
    reader: claudeReader,
    root: '.claude/projects',
    file: (session) => `${session}/subagents/workflows/w1/agent-1.jsonl`,
    text: messages,
  },
  {
    name: 'Codex',
    reader: codexReader,
    root: '.codex/sessions/2026/12',
    file: (session) => `rollout-2026-12-20T10-00-00-${session}.jsonl`,
    text: (session, requests) =>
      lines(
        { type: 'session_meta', timestamp: iso(0), payload: { id: session, cwd } },
        { type: 'turn_context', timestamp: iso(0), payload: { model: 'gpt-5.4' } },
        ...numbers(requests).map((n) => ({
          type: 'event_msg',
          timestamp: iso(n),
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 100 * n, output_tokens: 10 * n },
              last_token_usage: { input_tokens: 100, output_tokens: 10 },
            },
          },
        })),
      ),
  },
  {
    name: 'CodeBuddy',
    reader: codebuddyReader,
    root: '.codebuddy/projects',
    file: (session) => `${session}.jsonl`,
    text: (session, requests) =>
      lines(
        ...numbers(requests).map((n) => ({
          id: `${session}-${n}`,
          type: 'message',
          role: 'assistant',
          sessionId: session,
          cwd,
          timestamp: at(n),
          providerData: {
            stepSeq: n,
            model: 'claude-sonnet-4-6',
            rawUsage: { prompt_tokens: 100 * n, completion_tokens: n },
          },
        })),
      ),
  },
  {
    name: 'Qwen Code',
    reader: qwenReader,
    root: '.qwen/projects',
    file: (session) => `chats/${session}.jsonl`,
    text: (session, requests) =>
      lines(
        ...numbers(requests).map((n) => ({
          uuid: `${session}-${n}`,
          sessionId: session,
          timestamp: iso(n),
          type: 'system',
          subtype: 'ui_telemetry',
          cwd,
          systemPayload: {
            uiEvent: {
              'event.name': 'qwen-code.api_response',
              'event.timestamp': iso(n),
              response_id: `${session}-${n}`,
              model: 'qwen3-coder-plus',
              input_token_count: 100 * n,
              output_token_count: n,
              auth_type: 'openai',
            },
          },
        })),
      ),
  },
  {
    name: 'Qoder',
    reader: qoderReader,
    root: '.qoder/projects',
    file: (session) => `${session}/subagents/agent-1.jsonl`,
    text: messages,
  },
  {
    name: 'Pi',
    reader: piReader,
    root: '.pi/agent/sessions',
    file: (session) => `${session}.jsonl`,
    text: piMessages,
  },
  {
    name: 'Oh My Pi',
    reader: ompReader,
    root: '.omp/agent/sessions',
    file: (session) => `${session}.jsonl`,
    text: (session, requests) =>
      lines({ type: 'title', v: 1, title: 'Task' }) + piMessages(session, requests),
  },
  {
    name: 'Kimi Code',
    reader: kimiReader,
    root: '.kimi-code/sessions',
    file: (session) => `${session}/agents/main/wire.jsonl`,
    text: (session, requests) =>
      lines(
        ...numbers(requests).map((n) => ({
          type: 'context.append_loop_event',
          time: at(n) / 1000,
          event: {
            type: 'step.end',
            messageId: `${session}-${n}`,
            model: 'kimi-k2.5',
            usage: { inputOther: 100 * n, output: n },
          },
        })),
      ),
  },
  {
    name: 'DeepSeek Harness',
    reader: deepseekReader,
    root: '.dsh/sessions',
    file: (session) => `${session}/session.v4.jsonl`,
    text: (session, requests) =>
      lines(
        { type: 'session', version: 4, id: session, cwd },
        ...numbers(requests).map((n) => ({
          type: 'assistant/message',
          time: at(n),
          data: {
            turn: n,
            step: 1,
            message: { id: `${session}-${n}`, source: { model: 'deepseek-reasoner' } },
            usage: { inputTokens: 100 * n, outputTokens: n },
          },
        })),
      ),
  },
  {
    name: 'Gemini CLI',
    reader: geminiReader,
    root: '.gemini/tmp',
    file: (session) => `chats/session-${session}.jsonl`,
    text: (session, requests) =>
      lines(
        { sessionId: session, kind: 'main' },
        ...numbers(requests).map((n) => ({
          id: `m${n}`,
          type: 'gemini',
          model: 'gemini-2.5-pro',
          timestamp: iso(n),
          tokens: { input: 100 * n, output: n, cached: 0, thoughts: 0 },
        })),
      ),
  },
  {
    name: 'Grok',
    reader: grokReader,
    root: '.grok/sessions',
    file: (session) => `${session}/updates.jsonl`,
    text: (session, requests) =>
      lines(
        ...numbers(requests).map((n) => ({
          timestamp: at(n) / 1000,
          method: '_x.ai/session/update',
          params: {
            sessionId: session,
            update: {
              sessionUpdate: 'turn_completed',
              prompt_id: `p${n}`,
              usage: {
                modelUsage: { 'grok-4.6-build': { inputTokens: 100 * n, outputTokens: n } },
              },
            },
          },
        })),
      ),
  },
  {
    name: 'Cline',
    reader: clineReader,
    root: '.cline/data/sessions',
    file: (session) => `${session}.messages.json`,
    text: (session, requests) =>
      JSON.stringify({
        version: 1,
        sessionId: session,
        messages: numbers(requests).map((n) => ({
          id: `a${n}`,
          role: 'assistant',
          content: [],
          ts: at(n),
          modelInfo: { id: 'anthropic/claude-sonnet-4-5', provider: 'anthropic' },
          metrics: { inputTokens: 100 * n, outputTokens: n },
        })),
      }),
  },
  {
    name: 'Mistral Vibe',
    reader: mistralVibeReader,
    root: '.vibe/logs/session/unified',
    file: () => 'meta.json',
    text: (session, requests) =>
      JSON.stringify({
        session_id: session,
        start_time: iso(0),
        end_time: iso(requests),
        environment: { working_directory: cwd },
        config: { active_model: 'devstral', model_name: 'devstral-2-2512' },
        token_usage: { input_tokens: 100 * requests, output_tokens: requests },
      }),
  },
]

let writes = 0

/** Writes a file and returns what the system names then: it, and the folders made for it. */
function write(file: string, text: string): string[] {
  const made = mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text)
  // Two writes of the same length can fall into one tick of the file system's clock.
  const time = new Date(Date.now() + ++writes * 1000)
  utimesSync(file, time, time)
  const named = [file]
  for (let dir = path.dirname(file); made && dir.length >= made.length; dir = path.dirname(dir)) {
    named.push(dir)
  }
  return named
}

/** A folder that is moved is named as it was and as it is, and nothing in it. */
function move(from: string, to: string): string[] {
  renameSync(from, to)
  return [from, to]
}

function remove(target: string): string[] {
  rmSync(target, { recursive: true })
  return [target]
}

function openStore(...readers: LogReader[]): UsageStore {
  return new UsageStore({
    file: path.join(tempDir(), 'usage.db'),
    createWorker: (file) => inUsageWorker(file, readers),
    log: () => {},
    onChanged: () => {},
    onProgress: () => {},
    onStatus: () => {},
  })
}

/** What a store holds after a scan; without `changes` it walks the folders. */
async function scan(
  store: UsageStore,
  request: Partial<ScanRequest> & Pick<ScanRequest, 'agents' | 'home'>,
  changes?: LogChanges,
) {
  const changed = Object.fromEntries(request.agents.map((id) => [id, changes]))
  await store.scan({
    envs: {},
    platform: process.platform,
    ...request,
    ...(changes ? { changed } : {}),
  })
  const { rows } = await store.buckets({ from: 0, to: Date.UTC(2100, 0), limit: 1_000 })
  return { rows, stats: await store.stats() }
}

describe('a scan that was told what changed', () => {
  it.each(LOGS)('stores what a walk of the $name logs does', async (logs) => {
    const home = tempDir()
    const request = { agents: [logs.reader.agentId], home }
    const folder = (name: string): string => path.join(home, logs.root, name)
    const file = (name: string, n: number): string =>
      path.join(folder(name), logs.file(`0a1b2c3d-0000-4000-8000-00000000000${n}`))
    const put = (name: string, n: number, requests: number): string[] =>
      write(file(name, n), logs.text(`0a1b2c3d-0000-4000-8000-00000000000${n}`, requests))

    const told = openStore(logs.reader)
    const walked = openStore(logs.reader)

    put('a', 1, 2)
    put('b', 2, 2)
    const steps: { what: string; change: () => string[]; adds?: true }[] = [
      { what: 'an append', change: () => put('a', 1, 3), adds: true },
      { what: 'a new log', change: () => put('a', 3, 4), adds: true },
      { what: 'a new folder', change: () => put('c', 4, 2), adds: true },
      { what: 'a log cut short', change: () => put('a', 1, 1) },
      { what: 'an append to it', change: () => put('a', 1, 5), adds: true },
      { what: 'a removed log', change: () => remove(file('b', 2)) },
      { what: 'a moved folder', change: () => move(folder('a'), folder('d')) },
      { what: 'an append in it', change: () => put('d', 1, 6), adds: true },
      { what: 'another file', change: () => write(path.join(folder('d'), 'notes.txt'), 'x') },
      { what: 'a removed folder', change: () => remove(folder('c')) },
      { what: 'a folder in its place', change: () => put('c', 4, 7), adds: true },
      { what: 'nothing', change: () => [] },
    ]
    try {
      expect(await scan(told, request)).toEqual(await scan(walked, request))
      let input = 0
      for (const { what, change, adds } of steps) {
        const paths = change()
        const found = await scan(told, request, { paths, followed: true })
        expect(found, what).toEqual(await scan(walked, request))
        const now = found.rows.reduce((sum, row) => sum + row.input, 0)
        if (adds) expect(now, what).toBeGreaterThan(input)
        input = now
      }
    } finally {
      await Promise.all([told.close(), walked.close()])
    }
  })

  it('passes a log Pi and Oh My Pi both list to its new owner', async () => {
    const home = tempDir()
    const shared = [path.join(home, 'shared')]
    const both = { pi: shared, omp: shared }
    const agents: AgentId[] = ['pi', 'omp']
    const request = { agents, home, extraPaths: both, peerPaths: both, peerFolders: both }
    const put = (session: string, text: string): string[] =>
      write(path.join(home, 'shared', 'demo', `${session}.jsonl`), text)
    const told = openStore(piReader, ompReader)
    const walked = openStore(piReader, ompReader)
    const owned = (stats: { agentId: AgentId; rows: number }[]) =>
      Object.fromEntries(stats.map(({ agentId, rows }) => [agentId, rows]))

    put('first', piMessages('first', 2))
    put('second', piMessages('second', 3))
    try {
      const before = await scan(told, request)
      expect(before).toEqual(await scan(walked, request))
      expect(owned(before.stats)).toEqual({ pi: 5 })
      const title = lines({ type: 'title', v: 1, title: 'Task' })
      const paths = put('first', title + piMessages('first', 4))
      const found = await scan(told, request, { paths, followed: true })
      expect(found).toEqual(await scan(walked, request))
      expect(owned(found.stats)).toEqual({ pi: 3, omp: 4 })
    } finally {
      await Promise.all([told.close(), walked.close()])
    }
  })
})

describe('LogFolders', () => {
  it('lists again what was named, whatever lies behind a link, and everything on a walk', async () => {
    const root = tempDir()
    const elsewhere = tempDir()
    for (const name of ['a', 'b']) mkdirSync(path.join(root, name))
    symlinkSync(elsewhere, path.join(root, 'link'), 'junction')
    const folders = new LogFolders('darwin')
    const names = (...in_: string[]): Promise<string[][]> =>
      withLogFolders(folders, async () => {
        await readdir(root)
        return Promise.all(in_.map((name) => readdir(path.join(root, name)).catch(() => ['-'])))
      })
    expect(await names('a', 'b', 'link', 'a/later')).toEqual([[], [], [], ['-']])

    for (const name of ['a', 'b', 'link']) writeFileSync(path.join(root, name, 'x.jsonl'), '')
    folders.refresh({ paths: [path.join(root, 'A', 'X.jsonl')], followed: true })
    expect(await names('a', 'b', 'link')).toEqual([['x.jsonl'], [], ['x.jsonl']])

    write(path.join(root, 'a', 'later', 'y.jsonl'), '')
    folders.refresh({ paths: [], followed: true })
    expect(await names('b', 'a/later')).toEqual([[], ['-']])
    folders.refresh({ paths: [path.join(root, 'a')], followed: true })
    expect(await names('b', 'a/later')).toEqual([[], ['y.jsonl']])
    folders.refresh(undefined)
    expect(await names('b')).toEqual([['x.jsonl']])
    writeFileSync(path.join(root, 'b', 'z.jsonl'), '')
    folders.refresh({ paths: [], followed: false })
    expect(await names('b')).toEqual([['x.jsonl', 'z.jsonl']])

    await withLogFolders(folders, async () => {
      const real = await realpath(path.join(root, 'a', 'x.jsonl'))
      expect(path.basename(real)).toBe('x.jsonl')
      expect(await realpath(path.join(root, 'link', 'x.jsonl'))).toBe(
        path.join(await realpath(elsewhere), 'x.jsonl'),
      )
    })
  })

  it('asks a log for its size when it was named, is in use, or has waited its turn', async () => {
    const root = tempDir()
    const old = new Date(Date.now() - 24 * 60 * 60_000)
    const files = numbers(ASKED_IN_TURN + 10).map((n) => path.join(root, `${n}.jsonl`))
    for (const file of files) {
      writeFileSync(file, 'x')
      utimesSync(file, old, old)
    }
    const last = files.at(-1)!
    const folders = new LogFolders(process.platform)
    const sizeAfter = (paths: string[]): Promise<number> =>
      withLogFolders(folders, async () => {
        folders.refresh({ paths, followed: true })
        await readdir(root)
        let size = 0n
        for (const file of files) size = (await stat(file, { bigint: true })).size
        return Number(size)
      })
    expect(await sizeAfter([])).toBe(1)

    appendFileSync(last, 'x')
    utimesSync(last, old, old)
    expect(await sizeAfter([])).toBe(1)
    expect(await sizeAfter([])).toBe(2)
    appendFileSync(last, 'x')
    expect(await sizeAfter([last])).toBe(3)
    appendFileSync(last, 'x')
    expect(await sizeAfter([])).toBe(4)
  })
})
