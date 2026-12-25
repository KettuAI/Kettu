// The session router as a process: each session gets an adapter process of its own, started where
// and with what the session asks.

import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { MainConfigFactory, loadConfigFromFile } from 'electron-vite'
import { build as viteBuild, mergeConfig, type Rolldown } from 'vite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { killPosixTree } from './router'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const ROUTER = path.resolve(REPO_ROOT, 'src/agent-host/session-router/router.ts')

// An adapter that answers with what it was sent, its arguments and where it started; with
// \`--help\` it prints \`AGENT_HELP\` and exits.
const CHILD = `
import { createInterface } from 'node:readline'
if (process.argv.includes('--help')) {
  process.stdout.write(process.env.AGENT_HELP ?? '')
  process.exit(0)
}
let initParams = null
const where = () => ({
  cwd: process.cwd(),
  electron: process.env.ELECTRON_RUN_AS_NODE ?? null,
  pid: process.pid,
  initParams,
})
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') initParams = message.params
  const seen = { params: message.params, args: process.argv.slice(2), ...where() }
  const result =
    message.method === 'session/new'
      ? { sessionId: 'session-' + process.pid, _meta: seen }
      : message.method === 'session/fork'
        ? { sessionId: 'fork-' + process.pid, _meta: seen }
        : message.method === 'initialize'
          ? { protocolVersion: 1, agentCapabilities: {}, _meta: seen }
          : { _meta: seen }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n')
})
`

interface Seen {
  params: Record<string, unknown>
  args: string[]
  cwd: string
  electron: string | null
  pid: number
  initParams: Record<string, unknown> | null
}

const dirs: string[] = []
const routers: ChildProcess[] = []

afterEach(async () => {
  for (const router of routers.splice(0)) {
    router.stdin?.end()
    if (router.exitCode === null) await new Promise((resolve) => router.once('exit', resolve))
  }
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function startRouter(
  options: {
    folderPerSession?: boolean
    sessionFlag?: string
    sessionArgs?: readonly string[]
    childArgs?: readonly string[]
    help?: string
    controlIdleMs?: number
  } = {},
) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-router-')))
  dirs.push(dir)
  const child = path.join(dir, 'adapter.mjs')
  await writeFile(child, CHILD)
  // A copy of the runtime under another name stands for a program of another kind.
  const program = path.join(dir, 'program')
  await writeFile(program, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 })
  const words = options.folderPerSession
    ? ['--folder-per-session', program, child, ...(options.childArgs ?? [])]
    : [process.execPath, child, ...(options.childArgs ?? [])]
  if (options.controlIdleMs !== undefined) {
    words.unshift(`--control-idle-ms=${options.controlIdleMs}`)
  }
  for (const arg of [...(options.sessionArgs ?? [])].reverse()) {
    words.unshift(`--session-arg=${arg}`)
  }
  if (options.sessionFlag) words.unshift(`--session-flag=${options.sessionFlag}`)
  const router = spawn(process.execPath, [ROUTER, ...words], {
    cwd: dir,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      AGENT_HELP: options.help ?? '',
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  routers.push(router)
  const waiting = new Map<number, (result: { _meta: Seen }) => void>()
  createInterface({ input: router.stdout! }).on('line', (line) => {
    const message = JSON.parse(line) as {
      id?: number
      result?: { _meta: Seen }
      error?: { message: string }
    }
    if (message.error) {
      waiting.get(message.id!)?.({ _meta: { error: message.error } } as never)
      return
    }
    if (message.id === undefined) return
    waiting.get(message.id)?.(message.result ?? { _meta: { error: message.error } as never })
  })
  let next = 1
  const request = (method: string, params: unknown) =>
    new Promise<{ sessionId?: string; _meta: Seen }>((resolve) => {
      const id = next++
      waiting.set(id, resolve)
      router.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  return { request, dir }
}

describe('the session router', () => {
  it.skipIf(process.platform === 'win32')(
    "starts each session's process in its folder, for new, load and resume",
    async () => {
      const { request, dir } = await startRouter({ folderPerSession: true })
      const control = await request('initialize', { protocolVersion: 1 })
      expect(control._meta.cwd).toBe(dir)
      const first = path.join(dir, 'first')
      const second = path.join(dir, 'second')
      await mkdir(first)
      await mkdir(second)

      const opened = await request('session/new', { cwd: first, mcpServers: [] })
      expect(opened._meta.cwd).toBe(first)
      // The runtime's switch to Node.js is not passed on to a program of another kind.
      expect(opened._meta.electron).toBeNull()
      const later = await request('session/prompt', { sessionId: opened.sessionId, prompt: [] })
      expect(later._meta.cwd).toBe(first)

      const loaded = await request('session/load', { sessionId: 'a', cwd: second, mcpServers: [] })
      expect(loaded._meta.cwd).toBe(second)
      const resumed = await request('session/resume', { sessionId: 'b', cwd: second })
      expect(resumed._meta.cwd).toBe(second)
      expect(resumed._meta.params).toEqual({ sessionId: 'b', cwd: second })
      const afterResume = await request('session/prompt', { sessionId: 'b', prompt: [] })
      expect(afterResume._meta.cwd).toBe(second)

      const missing = await request('session/new', {
        cwd: path.join(dir, 'gone'),
        mcpServers: [],
      })
      expect(missing.sessionId).toBeUndefined()
      // The failed request ended nothing else.
      const still = await request('session/prompt', { sessionId: opened.sessionId, prompt: [] })
      expect(still._meta.cwd).toBe(first)
    },
  )

  it("starts a session's process with the session flag when asked, once its help lists it", async () => {
    const help = 'Usage: agent acp [flags]\n  --dangerously-skip-permissions   Auto-approve all\n'
    const { request } = await startRouter({ sessionFlag: '--dangerously-skip-permissions', help })
    const control = await request('initialize', { protocolVersion: 1 })
    expect(
      (control as unknown as { _meta: Record<string, unknown> })._meta['sh.kettu/session-flag'],
    ).toBe('--dangerously-skip-permissions')
    expect(control._meta.args).not.toContain('--dangerously-skip-permissions')

    const opened = await request('session/new', { cwd: '/repo', mcpServers: [] })
    expect(opened._meta.args).not.toContain('--dangerously-skip-permissions')
    const sessionId = opened.sessionId!

    const flagged = await request('session/resume', {
      sessionId,
      cwd: '/repo',
      mcpServers: [],
      _meta: { 'sh.kettu/session-flag': true, other: 1 },
    })
    expect(flagged._meta.args).toContain('--dangerously-skip-permissions')
    expect(flagged._meta.params).toEqual({
      sessionId,
      cwd: '/repo',
      mcpServers: [],
      _meta: { other: 1 },
    })
    const prompt = await request('session/prompt', { sessionId, prompt: [] })
    expect(prompt._meta.args).toContain('--dangerously-skip-permissions')

    const plain = await request('session/resume', { sessionId, cwd: '/repo', mcpServers: [] })
    expect(plain._meta.args).not.toContain('--dangerously-skip-permissions')
  })

  it('refuses the session flag when its help does not list it or it was given none', async () => {
    const unlisted = await startRouter({
      sessionFlag: '--dangerously-skip-permissions',
      help: 'Usage: agent acp\n  --dangerously-skip-permissions-later   Something else\n',
    })
    const control = await unlisted.request('initialize', { protocolVersion: 1 })
    expect(
      (control as unknown as { _meta: Record<string, unknown> })._meta['sh.kettu/session-flag'],
    ).toBe(undefined)
    const refused = await unlisted.request('session/resume', {
      sessionId: 'a',
      cwd: '/repo',
      _meta: { 'sh.kettu/session-flag': true },
    })
    expect((refused._meta as unknown as { error?: unknown }).error).toBeDefined()

    const none = await startRouter()
    await none.request('initialize', { protocolVersion: 1 })
    const alsoRefused = await none.request('session/new', {
      cwd: '/repo',
      mcpServers: [],
      _meta: { 'sh.kettu/session-flag': true },
    })
    expect((alsoRefused._meta as unknown as { error?: unknown }).error).toBeDefined()
    expect(alsoRefused.sessionId).toBeUndefined()
  })

  it("loads a sub-agent in its parent's process, which keeps it until the parent goes", async () => {
    const { request } = await startRouter()
    await request('initialize', { protocolVersion: 1 })
    const parent = await request('session/new', { cwd: '/repo', mcpServers: [] })
    const other = await request('session/new', { cwd: '/repo', mcpServers: [] })
    const parentId = parent.sessionId!
    const asParent = { _meta: { 'sh.kettu/parent-session': parentId, other: 1 } }

    const loaded = await request('session/load', {
      sessionId: 'child',
      cwd: '/repo',
      mcpServers: [],
      ...asParent,
    })
    expect(loaded._meta.pid).toBe(parent._meta.pid)
    expect(loaded._meta.params).toEqual({
      sessionId: 'child',
      cwd: '/repo',
      mcpServers: [],
      _meta: { other: 1 },
    })
    const prompted = await request('session/prompt', { sessionId: 'child', prompt: [] })
    expect(prompted._meta.pid).toBe(parent._meta.pid)
    // A sub-agent of the sub-agent lives in the same process.
    const nested = await request('session/load', {
      sessionId: 'grandchild',
      cwd: '/repo',
      mcpServers: [],
      _meta: { 'sh.kettu/parent-session': 'child' },
    })
    expect(nested._meta.pid).toBe(parent._meta.pid)

    // Closing the sub-agent leaves the parent's process running.
    await request('session/close', { sessionId: 'child' })
    const still = await request('session/prompt', { sessionId: parentId, prompt: [] })
    expect(still._meta.pid).toBe(parent._meta.pid)
    const gone = await request('session/prompt', { sessionId: 'child', prompt: [] })
    expect((gone._meta as unknown as { error?: unknown }).error).toBeDefined()

    // The parent's process going takes its sub-agents with it, and leaves the other session's.
    await request('session/close', { sessionId: parentId })
    const orphan = await request('session/prompt', { sessionId: 'grandchild', prompt: [] })
    expect((orphan._meta as unknown as { error?: unknown }).error).toBeDefined()
    const unrelated = await request('session/prompt', { sessionId: other.sessionId, prompt: [] })
    expect(unrelated._meta.pid).toBe(other._meta.pid)

    const unknown = await request('session/load', {
      sessionId: 'lost',
      cwd: '/repo',
      mcpServers: [],
      _meta: { 'sh.kettu/parent-session': 'nobody' },
    })
    expect((unknown._meta as unknown as { error?: unknown }).error).toBeDefined()
  })

  it('keeps the runtime switch for a child that is the runtime itself', async () => {
    const { request } = await startRouter()
    await request('initialize', { protocolVersion: 1 })
    const opened = await request('session/new', { cwd: '/repo', mcpServers: [] })
    expect(opened._meta.electron).toBe('1')
  })

  it('routes per-session --app-data-dir isolated per worker and composes with --gemini-dir and sessionFlag', async () => {
    const help = [
      'Usage: agy acp [flags]',
      '  --app-data-dir                    Path where application data is stored',
      '  --dangerously-skip-permissions    Auto-approve all tool permission requests',
      '  --gemini-dir                      Path where Gemini files are stored',
    ].join('\n')
    const { request } = await startRouter({
      sessionFlag: '--dangerously-skip-permissions',
      sessionArgs: ['--app-data-dir'],
      childArgs: ['--gemini-dir', '/work/.gemini'],
      help,
    })
    const control = await request('initialize', { protocolVersion: 1 })
    const initMeta = (control as unknown as { _meta: Record<string, unknown> })._meta
    expect(initMeta['sh.kettu/session-flag']).toBe('--dangerously-skip-permissions')
    expect(initMeta['sh.kettu/session-args']).toEqual(['--app-data-dir'])
    expect(control._meta.args).toContain('--gemini-dir')
    expect(control._meta.args).not.toContain('--app-data-dir')

    // IDE session loads with --app-data-dir antigravity alongside --gemini-dir; internal _meta is stripped.
    const ide = await request('session/load', {
      sessionId: 'ide-1',
      cwd: '/repo',
      mcpServers: [],
      _meta: { 'sh.kettu/session-args': { '--app-data-dir': 'antigravity' }, keep: 1 },
    })
    expect(ide._meta.args).toEqual(
      expect.arrayContaining(['--gemini-dir', '/work/.gemini', '--app-data-dir', 'antigravity']),
    )
    expect(ide._meta.params).toEqual({
      sessionId: 'ide-1',
      cwd: '/repo',
      mcpServers: [],
      _meta: { keep: 1 },
    })

    // CLI session gets its own worker without --app-data-dir (never reuses the IDE worker).
    const cli = await request('session/load', {
      sessionId: 'cli-1',
      cwd: '/repo',
      mcpServers: [],
    })
    expect(cli._meta.pid).not.toBe(ide._meta.pid)
    expect(cli._meta.args).toEqual(expect.arrayContaining(['--gemini-dir', '/work/.gemini']))
    expect(cli._meta.args).not.toContain('--app-data-dir')

    // New sessions stay on default app_data_dir and get their own worker.
    const fresh = await request('session/new', { cwd: '/repo', mcpServers: [] })
    expect(fresh._meta.pid).not.toBe(ide._meta.pid)
    expect(fresh._meta.args).not.toContain('--app-data-dir')

    // Resuming the IDE session with full access composes both flags cleanly on a replaced worker.
    const resumed = await request('session/resume', {
      sessionId: 'ide-1',
      cwd: '/repo',
      mcpServers: [],
      _meta: {
        'sh.kettu/session-flag': true,
        'sh.kettu/session-args': { '--app-data-dir': 'antigravity' },
      },
    })
    expect(resumed._meta.pid).not.toBe(ide._meta.pid)
    expect(resumed._meta.args).toEqual(
      expect.arrayContaining([
        '--gemini-dir',
        '/work/.gemini',
        '--dangerously-skip-permissions',
        '--app-data-dir',
        'antigravity',
      ]),
    )
    expect(resumed._meta.params).toEqual({
      sessionId: 'ide-1',
      cwd: '/repo',
      mcpServers: [],
    })

    // A sub-agent guest runs inside its parent's IDE worker with internal _meta stripped.
    const guest = await request('session/load', {
      sessionId: 'ide-child',
      cwd: '/repo',
      mcpServers: [],
      _meta: {
        'sh.kettu/parent-session': 'ide-1',
        'sh.kettu/session-args': { '--app-data-dir': 'antigravity' },
      },
    })
    expect(guest._meta.pid).toBe(resumed._meta.pid)
    expect(guest._meta.params).toEqual({ sessionId: 'ide-child', cwd: '/repo', mcpServers: [] })
  })

  it('rejects unsafe, unconfigured, or unlisted per-session value flags', async () => {
    const { request } = await startRouter({
      sessionArgs: ['--app-data-dir'],
      help: 'Usage: agy acp\n  --app-data-dir   App data dir\n',
    })
    await request('initialize', { protocolVersion: 1 })

    const traversal = await request('session/load', {
      sessionId: 's1',
      cwd: '/repo',
      _meta: { 'sh.kettu/session-args': { '--app-data-dir': '../escape' } },
    })
    expect((traversal._meta as unknown as { error?: unknown }).error).toBeDefined()

    const unknownFlag = await request('session/load', {
      sessionId: 's2',
      cwd: '/repo',
      _meta: { 'sh.kettu/session-args': { '--other-flag': 'ok' } },
    })
    expect((unknownFlag._meta as unknown as { error?: unknown }).error).toBeDefined()

    const unlisted = await startRouter({
      sessionArgs: ['--app-data-dir'],
      help: 'Usage: old-agy acp\n',
    })
    const init = await unlisted.request('initialize', { protocolVersion: 1 })
    expect(
      (init as unknown as { _meta: Record<string, unknown> })._meta['sh.kettu/session-args'],
    ).toBeUndefined()
    const rejected = await unlisted.request('session/load', {
      sessionId: 's3',
      cwd: '/repo',
      _meta: { 'sh.kettu/session-args': { '--app-data-dir': 'antigravity' } },
    })
    expect((rejected._meta as unknown as { error?: unknown }).error).toBeDefined()
  })

  it('flushes crashed child stderr and preserves its non-zero exit code', async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-router-crash-')))
    dirs.push(dir)
    const crashingChild = path.join(dir, 'crash.mjs')
    await writeFile(
      crashingChild,
      `
import { createInterface } from 'node:readline'
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n')
    return
  }
  if (message.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessionId: 's-crash' } }) + '\\n')
    return
  }
  if (message.method === 'session/prompt') {
    process.stderr.write('Error: ENOSPC: no space left on device, write\\n')
    process.exit(42)
  }
})
`,
    )
    const router = spawn(process.execPath, [ROUTER, process.execPath, crashingChild], {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    routers.push(router)
    let stderr = ''
    router.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
    })
    const exited = new Promise<number | null>((resolve) =>
      router.once('exit', (code) => resolve(code)),
    )
    const waiting = new Map<number, () => void>()
    createInterface({ input: router.stdout! }).on('line', (line) => {
      const msg = JSON.parse(line) as { id?: number }
      if (msg.id !== undefined) waiting.get(msg.id)?.()
    })
    const send = (id: number, method: string, params: unknown) =>
      new Promise<void>((resolve) => {
        waiting.set(id, resolve)
        router.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })
    await send(1, 'initialize', { protocolVersion: 1 })
    await send(2, 'session/new', { cwd: dir, mcpServers: [] })
    router.stdin!.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 's-crash', prompt: [] } })}\n`,
    )
    const code = await exited
    expect(code).toBe(42)
    expect(stderr).toContain('ENOSPC: no space left on device')
  })

  it('preserves ACP v2 capabilities, returns -32002 for unknown sessions, and rejects JSON-RPC batches', async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-router-v2-')))
    dirs.push(dir)
    const v2Child = path.join(dir, 'v2-adapter.mjs')
    await writeFile(
      v2Child,
      `
import { createInterface } from 'node:readline'
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: 2,
        info: { name: 'v2-child', version: '1.0.0' },
        capabilities: { session: {} },
      },
    }) + '\\n')
    return
  }
  if (message.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'v2-1' } }) + '\\n')
    return
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\\n')
})
`,
    )
    const router = spawn(process.execPath, [ROUTER, process.execPath, v2Child], {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    routers.push(router)
    const replies: Record<string, unknown>[] = []
    const waiters = new Map<string, (msg: Record<string, unknown>) => void>()
    createInterface({ input: router.stdout! }).on('line', (line) => {
      const msg = JSON.parse(line) as Record<string, unknown>
      replies.push(msg)
      const key = String(msg.id)
      const fn = waiters.get(key)
      if (fn) {
        waiters.delete(key)
        fn(msg)
      }
    })
    const sendRaw = (idKey: string, payload: unknown) =>
      new Promise<Record<string, unknown>>((resolve) => {
        waiters.set(idKey, resolve)
        router.stdin!.write(`${JSON.stringify(payload)}\n`)
      })

    const init = await sendRaw('1', {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 2, info: { name: 'test', version: '1.0' }, capabilities: {} },
    })
    expect(init.result).toEqual({
      protocolVersion: 2,
      info: { name: 'v2-child', version: '1.0.0' },
      capabilities: { session: {} },
    })
    expect((init.result as Record<string, unknown>).agentCapabilities).toBeUndefined()

    const missing = await sendRaw('2', {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/prompt',
      params: { sessionId: 'does-not-exist', prompt: [{ type: 'text', text: 'hi' }] },
    })
    expect(missing.error).toEqual({
      code: -32002,
      message: 'Unknown session does-not-exist',
      data: { sessionId: 'does-not-exist' },
    })

    const batch = await sendRaw('null', [
      { jsonrpc: '2.0', id: 3, method: 'session/list', params: {} },
    ])
    expect(batch).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600 },
    })
  })

  it('keeps sibling sessions alive when an ACP v2 child exits on session/close (#7544)', async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-router-v2-close-')))
    dirs.push(dir)
    const v2CloseChild = path.join(dir, 'v2-close-adapter.mjs')
    await writeFile(
      v2CloseChild,
      `
import { createInterface } from 'node:readline'
let closeMode = 'eof'
let seq = 0
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: 2,
        info: { name: 'v2-close-child', version: '1.0.0' },
        capabilities: { session: {} },
      },
    }) + '\\n')
    return
  }
  if (message.method === 'session/new') {
    closeMode = message.params?._meta?.closeMode ?? 'eof'
    seq += 1
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { sessionId: 'v2-' + process.pid + '-' + seq, pid: process.pid },
    }) + '\\n')
    return
  }
  if (message.method === 'session/prompt') {
    const delayMs = message.params?.delayMs ?? 0
    const reply = () => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        result: { stopReason: 'end_turn', pid: process.pid, sessionId: message.params.sessionId },
      }) + '\\n')
    }
    if (delayMs > 0) setTimeout(reply, delayMs)
    else reply()
    return
  }
  if (message.method === 'session/close') {
    if (closeMode === 'reply-and-exit-0') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: message.params.sessionId, status: 'cancelled' },
      }) + '\\n')
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        result: {},
      }) + '\\n')
      process.exit(0)
    }
    if (closeMode === 'exit-0-no-reply') {
      process.exit(0)
    }
    if (closeMode === 'error-and-exit-0') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32603, message: 'close rejected' },
      }) + '\\n')
      process.exit(0)
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\\n')
    return
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\\n')
})
`,
    )
    const router = spawn(process.execPath, [ROUTER, process.execPath, v2CloseChild], {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    routers.push(router)
    const notifications: Record<string, unknown>[] = []
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>()
    const exited = new Promise<number | null>((resolve) =>
      router.once('exit', (code) => resolve(code)),
    )
    createInterface({ input: router.stdout! }).on('line', (line) => {
      const msg = JSON.parse(line) as Record<string, unknown>
      if (typeof msg.id === 'number') {
        const fn = waiters.get(msg.id)
        if (fn) {
          waiters.delete(msg.id)
          fn(msg)
        }
      } else {
        notifications.push(msg)
      }
    })
    let next = 1
    const send = (method: string, params: unknown) =>
      Promise.race([
        new Promise<Record<string, unknown>>((resolve) => {
          const id = next++
          waiters.set(id, resolve)
          router.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
        }),
        exited.then((code) => {
          throw new Error(`Router exited unexpectedly with code ${code} during ${method}`)
        }),
      ])

    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    const waitForExit = async (pid: number, timeoutMs = 10_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (!isAlive(pid)) return
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      throw new Error(`Process ${pid} did not exit within ${timeoutMs} ms`)
    }

    await send('initialize', {
      protocolVersion: 2,
      info: { name: 'test', version: '1.0' },
      capabilities: {},
    })

    const sessionA = (await send('session/new', { cwd: dir, mcpServers: [] })).result as {
      sessionId: string
      pid: number
    }
    const sessionB = (
      await send('session/new', {
        cwd: dir,
        mcpServers: [],
        _meta: { closeMode: 'reply-and-exit-0' },
      })
    ).result as { sessionId: string; pid: number }
    const sessionC = (
      await send('session/new', {
        cwd: dir,
        mcpServers: [],
        _meta: { closeMode: 'exit-0-no-reply' },
      })
    ).result as { sessionId: string; pid: number }
    const sessionD = (
      await send('session/new', {
        cwd: dir,
        mcpServers: [],
        _meta: { closeMode: 'error-and-exit-0' },
      })
    ).result as { sessionId: string; pid: number }
    const sessionE = (
      await send('session/new', {
        cwd: dir,
        mcpServers: [],
        _meta: { closeMode: 'reply-and-exit-0' },
      })
    ).result as { sessionId: string; pid: number }

    // Keep session A busy with an in-flight prompt while closing sibling sessions.
    const inFlightA = send('session/prompt', {
      sessionId: sessionA.sessionId,
      prompt: [],
      delayMs: 200,
    })

    const [closedB, closedC, closedD, closedE] = await Promise.all([
      send('session/close', { sessionId: sessionB.sessionId }),
      send('session/close', { sessionId: sessionC.sessionId }),
      send('session/close', { sessionId: sessionD.sessionId }),
      send('session/close', {
        sessionId: sessionE.sessionId,
        _meta: { 'sh.kettu/wait-exit': true },
      }),
    ])
    expect(closedB.error).toBeUndefined()
    expect(closedC.error).toBeUndefined()
    expect(closedD.error).toBeUndefined()
    expect(closedE.error).toBeUndefined()

    await Promise.all([
      waitForExit(sessionB.pid),
      waitForExit(sessionC.pid),
      waitForExit(sessionD.pid),
      waitForExit(sessionE.pid),
    ])

    // Session A's in-flight prompt and follow-up prompt still succeed on the original process.
    const resA = await inFlightA
    expect(resA.error).toBeUndefined()
    expect(resA.result).toMatchObject({ stopReason: 'end_turn', pid: sessionA.pid })

    const followUpA = await send('session/prompt', {
      sessionId: sessionA.sessionId,
      prompt: [],
    })
    expect(followUpA.error).toBeUndefined()
    expect(followUpA.result).toMatchObject({ stopReason: 'end_turn', pid: sessionA.pid })
    expect(router.exitCode).toBeNull()

    // Final v2 notification emitted by session B before exit was forwarded to the host.
    expect(notifications).toContainEqual({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: sessionB.sessionId, status: 'cancelled' },
    })

    // Closed session is no longer routed.
    const afterClose = await send('session/prompt', {
      sessionId: sessionB.sessionId,
      prompt: [],
    })
    expect(afterClose.error).toMatchObject({ code: -32002 })
  })

  it('recovers cleanly when an ACP v2 child ignores session/close until timeout (#7544)', async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-router-v2-timeout-')))
    dirs.push(dir)
    const childScript = path.join(dir, 'v2-timeout-adapter.mjs')
    await writeFile(
      childScript,
      `
import { createInterface } from 'node:readline'
let hangClose = false
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: 2,
        info: { name: 'v2-timeout-child', version: '1.0.0' },
        capabilities: { session: {} },
      },
    }) + '\\n')
    return
  }
  if (message.method === 'session/new') {
    hangClose = message.params?._meta?.hangClose === true
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { sessionId: 'v2-' + process.pid, pid: process.pid },
    }) + '\\n')
    return
  }
  if (message.method === 'session/close' && hangClose) {
    // Deliberately ignore session/close; exit only once stdin reaches EOF.
    return
  }
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: message.id,
    result: { pid: process.pid, sessionId: message.params?.sessionId },
  }) + '\\n')
})
`,
    )
    const router = spawn(process.execPath, [ROUTER, process.execPath, childScript], {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    routers.push(router)
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>()
    const exited = new Promise<number | null>((resolve) =>
      router.once('exit', (code) => resolve(code)),
    )
    createInterface({ input: router.stdout! }).on('line', (line) => {
      const msg = JSON.parse(line) as Record<string, unknown>
      if (typeof msg.id === 'number') {
        const fn = waiters.get(msg.id)
        if (fn) {
          waiters.delete(msg.id)
          fn(msg)
        }
      }
    })
    let next = 1
    const send = (method: string, params: unknown) =>
      Promise.race([
        new Promise<Record<string, unknown>>((resolve) => {
          const id = next++
          waiters.set(id, resolve)
          router.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
        }),
        exited.then((code) => {
          throw new Error(`Router exited unexpectedly with code ${code} during ${method}`)
        }),
      ])

    await send('initialize', {
      protocolVersion: 2,
      info: { name: 'test', version: '1.0' },
      capabilities: {},
    })
    const sessionA = (await send('session/new', { cwd: dir, mcpServers: [] })).result as {
      sessionId: string
      pid: number
    }
    const sessionH = (
      await send('session/new', { cwd: dir, mcpServers: [], _meta: { hangClose: true } })
    ).result as { sessionId: string; pid: number }

    const closedH = await send('session/close', {
      sessionId: sessionH.sessionId,
      _meta: { 'sh.kettu/wait-exit': true },
    })
    expect(closedH.error).toBeUndefined()

    let hAlive = true
    try {
      process.kill(sessionH.pid, 0)
    } catch {
      hAlive = false
    }
    expect(hAlive).toBe(false)

    const stillA = await send('session/prompt', { sessionId: sessionA.sessionId, prompt: [] })
    expect(stillA.error).toBeUndefined()
    expect(stillA.result).toMatchObject({ pid: sessionA.pid })
    expect(router.exitCode).toBeNull()
  }, 15_000)

  it('does not mark a shared host child as ending when closing an ACP v2 reuse-child guest (#7544)', async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-router-v2-guest-')))
    dirs.push(dir)
    const childScript = path.join(dir, 'v2-guest-adapter.mjs')
    await writeFile(
      childScript,
      `
import { createInterface } from 'node:readline'
let seq = 0
const closedIds = []
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: 2,
        info: { name: 'v2-guest-child', version: '1.0.0' },
        capabilities: { session: {} },
      },
    }) + '\\n')
    return
  }
  if (message.method === 'session/new') {
    seq += 1
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { sessionId: 'v2-' + process.pid + '-' + seq, pid: process.pid },
    }) + '\\n')
    return
  }
  if (message.method === 'session/close') {
    closedIds.push(message.params.sessionId)
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\\n')
    return
  }
  if (message.method === 'session/prompt') {
    if (message.params?.crash === true) {
      process.exit(0)
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { pid: process.pid, closedIds: [...closedIds] },
    }) + '\\n')
    return
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\\n')
})
`,
    )
    const router = spawn(process.execPath, [ROUTER, process.execPath, childScript], {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    routers.push(router)
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>()
    const exited = new Promise<number | null>((resolve) =>
      router.once('exit', (code) => resolve(code)),
    )
    createInterface({ input: router.stdout! }).on('line', (line) => {
      const msg = JSON.parse(line) as Record<string, unknown>
      if (typeof msg.id === 'number') {
        const fn = waiters.get(msg.id)
        if (fn) {
          waiters.delete(msg.id)
          fn(msg)
        }
      }
    })
    let next = 1
    const send = (method: string, params: unknown) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const id = next++
        waiters.set(id, resolve)
        router.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })

    await send('initialize', {
      protocolVersion: 2,
      info: { name: 'test', version: '1.0' },
      capabilities: {},
    })

    const primaryA = (await send('session/new', { cwd: dir, mcpServers: [] })).result as {
      sessionId: string
      pid: number
    }
    const guestG = (
      await send('session/new', {
        cwd: dir,
        mcpServers: [],
        _meta: { 'sh.kettu/reuse-child': true },
      })
    ).result as { sessionId: string; pid: number }
    expect(guestG.pid).toBe(primaryA.pid)
    expect(guestG.sessionId).not.toBe(primaryA.sessionId)

    const siblingB = (await send('session/new', { cwd: dir, mcpServers: [] })).result as {
      sessionId: string
      pid: number
    }
    expect(siblingB.pid).not.toBe(primaryA.pid)

    // Closing the guest forwards session/close to host without marking host as ending.
    const closedGuest = await send('session/close', { sessionId: guestG.sessionId })
    expect(closedGuest.error).toBeUndefined()

    const promptA = await send('session/prompt', { sessionId: primaryA.sessionId, prompt: [] })
    expect(promptA.error).toBeUndefined()
    expect(promptA.result).toEqual({ pid: primaryA.pid, closedIds: [guestG.sessionId] })

    const promptB = await send('session/prompt', { sessionId: siblingB.sessionId, prompt: [] })
    expect(promptB.error).toBeUndefined()
    expect(promptB.result).toMatchObject({ pid: siblingB.pid })

    // An unexpected exit from host afterwards must still be treated as a crash (ending === false).
    router.stdin!.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: next++,
        method: 'session/prompt',
        params: { sessionId: primaryA.sessionId, prompt: [], crash: true },
      })}\n`,
    )
    const exitCode = await exited
    expect(exitCode).toBe(1)
  })

  it('isolates concurrent session/new, session/load, and overlapping prompts for single-session adapters (issue #3427)', async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-router-cb-')))
    dirs.push(dir)
    const singleSessionChild = path.join(dir, 'single-session-adapter.mjs')
    // Mimics CodeBuddy Code's per-connection singleton admission slot and single active prompt:
    // any second session/new or session/load in the same process fails immediately, and a second
    // prompt while one is running fails immediately.
    await writeFile(
      singleSessionChild,
      `
import { createInterface } from 'node:readline'
let admitted = false
let activeSession = null
let prompting = false
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
    }) + '\\n')
    return
  }
  if (message.method === 'session/new' || message.method === 'session/load') {
    if (admitted) {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32603, message: 'session admission overwritten in same process' },
      }) + '\\n')
      return
    }
    admitted = true
    const sessionId = message.method === 'session/load'
      ? message.params.sessionId
      : 'new-' + process.pid
    activeSession = sessionId
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        result: message.method === 'session/new' ? { sessionId, pid: process.pid } : { pid: process.pid },
      }) + '\\n')
    }, 30)
    return
  }
  if (message.method === 'session/prompt') {
    if (prompting || message.params.sessionId !== activeSession) {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32603, message: 'prompt collided on shared process' },
      }) + '\\n')
      return
    }
    prompting = true
    setTimeout(() => {
      prompting = false
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        result: { stopReason: 'end_turn', pid: process.pid, sessionId: activeSession },
      }) + '\\n')
    }, 60)
    return
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\\n')
})
`,
    )

    const router = spawn(process.execPath, [ROUTER, process.execPath, singleSessionChild], {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    routers.push(router)
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>()
    createInterface({ input: router.stdout! }).on('line', (line) => {
      const msg = JSON.parse(line) as Record<string, unknown>
      if (typeof msg.id === 'number') {
        const fn = waiters.get(msg.id)
        if (fn) {
          waiters.delete(msg.id)
          fn(msg)
        }
      }
    })
    let next = 1
    const send = (method: string, params: unknown) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const id = next++
        waiters.set(id, resolve)
        router.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })

    const init = await send('initialize', { protocolVersion: 1 })
    expect(
      (init.result as { agentCapabilities?: { sessionCapabilities?: { close?: unknown } } })
        .agentCapabilities?.sessionCapabilities?.close,
    ).toEqual({})

    // Fire session/new and session/load concurrently (matching the 2 ms gap in issue #3427).
    const [created, loaded] = await Promise.all([
      send('session/new', { cwd: dir, mcpServers: [] }),
      send('session/load', { sessionId: 'existing-session', cwd: dir, mcpServers: [] }),
    ])
    expect(created.error).toBeUndefined()
    expect(loaded.error).toBeUndefined()
    const createdResult = created.result as { sessionId: string; pid: number }
    const loadedResult = loaded.result as { pid: number }
    expect(createdResult.pid).not.toBe(loadedResult.pid)

    // Start a prompt on the loaded session and concurrently open and prompt a third session.
    const promptA = send('session/prompt', {
      sessionId: 'existing-session',
      prompt: [{ type: 'text', text: 'first' }],
    })
    const third = await send('session/new', { cwd: dir, mcpServers: [] })
    expect(third.error).toBeUndefined()
    const thirdResult = third.result as { sessionId: string; pid: number }
    expect(thirdResult.pid).not.toBe(loadedResult.pid)
    const promptB = send('session/prompt', {
      sessionId: thirdResult.sessionId,
      prompt: [{ type: 'text', text: 'second' }],
    })

    const [resA, resB] = await Promise.all([promptA, promptB])
    expect(resA.error).toBeUndefined()
    expect(resB.error).toBeUndefined()
    expect(resA.result).toMatchObject({ stopReason: 'end_turn', sessionId: 'existing-session' })
    expect(resB.result).toMatchObject({ stopReason: 'end_turn', sessionId: thirdResult.sessionId })
  })

  it('retires an idle control child and respawns a single initialized one on demand', async () => {
    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    const waitForExit = async (pid: number, timeoutMs = 10_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (!isAlive(pid)) return
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      throw new Error(`Process ${pid} did not exit within ${timeoutMs} ms`)
    }

    const { request } = await startRouter({ controlIdleMs: 80 })
    const initParams = { protocolVersion: 1, clientInfo: { name: 'test', version: '1.0' } }
    const init = await request('initialize', initParams)
    const firstControlPid = init._meta.pid

    const opened = await request('session/new', { cwd: '/repo', mcpServers: [] })
    const sessionPid = opened._meta.pid
    expect(sessionPid).not.toBe(firstControlPid)

    // The idle control child exits cleanly without disturbing live session children.
    await waitForExit(firstControlPid)
    const prompted = await request('session/prompt', { sessionId: opened.sessionId, prompt: [] })
    expect(prompted._meta.pid).toBe(sessionPid)

    // Concurrent control requests after retirement share one freshly initialized control child.
    const [listed, authed, deleted] = await Promise.all([
      request('session/list', {}),
      request('auth/status', {}),
      request('session/delete', { sessionId: 'other-session' }),
    ])
    const secondControlPid = listed._meta.pid
    expect(secondControlPid).not.toBe(firstControlPid)
    expect(secondControlPid).not.toBe(sessionPid)
    expect(authed._meta.pid).toBe(secondControlPid)
    expect(deleted._meta.pid).toBe(secondControlPid)
    expect(listed._meta.initParams).toEqual(initParams)

    // The respawned control child retires again once idle.
    await waitForExit(secondControlPid)
    const stillPrompting = await request('session/prompt', {
      sessionId: opened.sessionId,
      prompt: [],
    })
    expect(stillPrompting._meta.pid).toBe(sessionPid)
  })

  it('keeps the control child alive while a control request awaits a host response', async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-router-ctrl-busy-')))
    dirs.push(dir)
    const childScript = path.join(dir, 'auth-adapter.mjs')
    await writeFile(
      childScript,
      `
import { createInterface } from 'node:readline'
const pending = new Map()
let next = 1
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { protocolVersion: 1, agentCapabilities: {}, _meta: { pid: process.pid } },
    }) + '\\n')
    return
  }
  if (message.method === 'authenticate') {
    const reqId = next++
    pending.set(reqId, message.id)
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: reqId,
      method: 'elicitation/create',
      params: { url: 'https://example.test/auth' },
    }) + '\\n')
    return
  }
  if (message.method === undefined && message.id !== undefined) {
    const callerId = pending.get(message.id)
    if (callerId !== undefined) {
      pending.delete(message.id)
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: callerId,
        result: { ok: true, pid: process.pid, hostAnswer: message.result },
      }) + '\\n')
    }
  }
})
`,
    )
    const router = spawn(
      process.execPath,
      [ROUTER, '--control-idle-ms=60', process.execPath, childScript],
      { cwd: dir, stdio: ['pipe', 'pipe', 'inherit'] },
    )
    routers.push(router)
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>()
    createInterface({ input: router.stdout! }).on('line', (line) => {
      const msg = JSON.parse(line) as Record<string, unknown>
      if (msg.method === 'elicitation/create' && msg.id !== undefined) {
        // Delay the host response well past the 60 ms control idle timeout.
        setTimeout(() => {
          router.stdin!.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { accepted: true } })}\n`,
          )
        }, 180)
        return
      }
      if (typeof msg.id === 'number') {
        const fn = waiters.get(msg.id)
        if (fn) {
          waiters.delete(msg.id)
          fn(msg)
        }
      }
    })
    let next = 1
    const send = (method: string, params: unknown) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const id = next++
        waiters.set(id, resolve)
        router.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })

    const init = await send('initialize', { protocolVersion: 1 })
    const controlPid = (init.result as { _meta: { pid: number } })._meta.pid
    const auth = await send('authenticate', { methodId: 'oauth' })
    expect(auth.error).toBeUndefined()
    expect(auth.result).toEqual({
      ok: true,
      pid: controlPid,
      hostAnswer: { accepted: true },
    })

    // Once authenticate settles, the idle timer retires the control child cleanly.
    const deadline = Date.now() + 10_000
    let exited = false
    while (Date.now() < deadline) {
      try {
        process.kill(controlPid, 0)
      } catch {
        exited = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(exited).toBe(true)
  })

  it.skipIf(process.platform === 'win32')(
    'kills descendant processes on POSIX when a hung session child ignores EOF',
    async () => {
      const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-router-tree-')))
      dirs.push(dir)
      const childScript = path.join(dir, 'hung-tree-adapter.mjs')
      await writeFile(
        childScript,
        `
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

let grandchild = null
// Keep stdin open and stay alive past EOF until forcibly killed.
const keepAlive = setInterval(() => {}, 60_000)
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { delete: {} } } },
    }) + '\\n')
    return
  }
  if (message.method === 'session/new') {
    grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
      stdio: 'ignore',
    })
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { sessionId: 'hung-1', pid: process.pid, grandchildPid: grandchild.pid },
    }) + '\\n')
    return
  }
  if (message.method === 'session/delete') {
    clearInterval(keepAlive)
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\\n')
    return
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\\n')
})
`,
      )
      const router = spawn(process.execPath, [ROUTER, process.execPath, childScript], {
        cwd: dir,
        stdio: ['pipe', 'pipe', 'inherit'],
      })
      routers.push(router)
      const waiters = new Map<number, (msg: Record<string, unknown>) => void>()
      createInterface({ input: router.stdout! }).on('line', (line) => {
        const msg = JSON.parse(line) as Record<string, unknown>
        if (typeof msg.id === 'number') {
          const fn = waiters.get(msg.id)
          if (fn) {
            waiters.delete(msg.id)
            fn(msg)
          }
        }
      })
      let next = 1
      const send = (method: string, params: unknown) =>
        new Promise<Record<string, unknown>>((resolve) => {
          const id = next++
          waiters.set(id, resolve)
          router.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
        })

      await send('initialize', { protocolVersion: 1 })
      const opened = await send('session/new', { cwd: dir, mcpServers: [] })
      const { pid, grandchildPid } = opened.result as { pid: number; grandchildPid: number }
      expect(pid).toBeGreaterThan(0)
      expect(grandchildPid).toBeGreaterThan(0)

      // Deleting the session ends the hung child via endChildAndWait -> killChild -> killPosixTree.
      const deleted = await send('session/delete', { sessionId: 'hung-1' })
      expect(deleted.error).toBeUndefined()

      const isAlive = (targetPid: number): boolean => {
        try {
          process.kill(targetPid, 0)
          return true
        } catch {
          return false
        }
      }
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline && (isAlive(pid) || isAlive(grandchildPid))) {
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      try {
        expect(isAlive(pid)).toBe(false)
        expect(isAlive(grandchildPid)).toBe(false)
      } finally {
        for (const leftover of [grandchildPid, pid]) {
          try {
            process.kill(leftover, 'SIGKILL')
          } catch {
            // Already exited.
          }
        }
      }
    },
    15_000,
  )

  it('forks sessions in an isolated worker process and routes subsequent prompts to the fork', async () => {
    const { dir, request } = await startRouter({
      folderPerSession: true,
      sessionFlag: '--dangerously-skip-permissions',
      sessionArgs: ['--app-data-dir'],
      help: [
        '  --dangerously-skip-permissions  Auto-approve',
        '  --app-data-dir                  Data directory',
      ].join('\n'),
    })
    const mainDir = path.join(dir, 'main-project')
    await mkdir(mainDir)
    await request('initialize', { protocolVersion: 1 })

    const main = await request('session/new', { cwd: mainDir, mcpServers: [] })
    const forked = await request('session/fork', {
      sessionId: main.sessionId,
      cwd: mainDir,
      mcpServers: [],
      _meta: {
        'sh.kettu/session-args': { '--app-data-dir': 'antigravity' },
        keep: true,
      },
    })
    expect(forked.sessionId).toMatch(/^fork-\d+$/)
    expect(forked._meta.pid).not.toBe(main._meta.pid)
    expect(forked._meta.cwd).toBe(mainDir)
    expect(forked._meta.args).toContain('--app-data-dir')
    expect(forked._meta.args).toContain('antigravity')
    expect(forked._meta.params._meta).toEqual({ keep: true })

    // 后续对分支与主会话的 prompt 分别路由到各自独立进程，互不干扰。
    const forkPrompt = await request('session/prompt', { sessionId: forked.sessionId, prompt: [] })
    const mainPrompt = await request('session/prompt', { sessionId: main.sessionId, prompt: [] })
    expect(forkPrompt._meta.pid).toBe(forked._meta.pid)
    expect(mainPrompt._meta.pid).toBe(main._meta.pid)

    // 带 sh.kettu/wait-exit 关闭分支会话时，返回前分支子进程已彻底退出，且主会话仍存活。
    await request('session/close', {
      sessionId: forked.sessionId,
      _meta: { 'sh.kettu/wait-exit': true },
    })
    let forkAlive = true
    try {
      process.kill(forked._meta.pid, 0)
    } catch {
      forkAlive = false
    }
    expect(forkAlive).toBe(false)

    const mainStillAlive = await request('session/prompt', {
      sessionId: main.sessionId,
      prompt: [],
    })
    expect(mainStillAlive._meta.pid).toBe(main._meta.pid)
  })

  it('reports per-session child process identity in _meta for new, load, resume, fork, and guest sessions', async () => {
    const { dir, request } = await startRouter()
    await request('initialize', { protocolVersion: 1 })

    const readProc = (response: unknown) =>
      ((response as { _meta?: Record<string, unknown> })._meta?.['sh.kettu/session-process'] as
        { pid: number; startedAt: number } | undefined) ?? null

    const created = await request('session/new', { cwd: dir, mcpServers: [] })
    const createdProc = readProc(created)
    expect(createdProc?.pid).toBe(created._meta.pid)
    expect(createdProc?.startedAt).toBeGreaterThan(0)

    const guest = await request('session/load', {
      sessionId: 'guest-1',
      cwd: dir,
      mcpServers: [],
      _meta: { 'sh.kettu/parent-session': created.sessionId },
    })
    expect(readProc(guest)).toEqual(createdProc)

    const loaded = await request('session/load', {
      sessionId: 'standalone-load',
      cwd: dir,
      mcpServers: [],
    })
    expect(readProc(loaded)?.pid).toBe(loaded._meta.pid)
    expect(readProc(loaded)?.pid).not.toBe(createdProc?.pid)

    const resumed = await request('session/resume', {
      sessionId: 'standalone-load',
      cwd: dir,
      mcpServers: [],
    })
    expect(readProc(resumed)?.pid).toBe(resumed._meta.pid)
    expect(readProc(resumed)?.pid).not.toBe(loaded._meta.pid)

    const forked = await request('session/fork', {
      sessionId: created.sessionId,
      cwd: dir,
      mcpServers: [],
    })
    expect(readProc(forked)?.pid).toBe(forked._meta.pid)
    expect(readProc(forked)?.pid).not.toBe(createdProc?.pid)
  })

  it('routes set_config_option, set_mode, and full-access resume on a forked session without Unknown session (#4288)', async () => {
    const { dir, request } = await startRouter({
      sessionFlag: '--dangerously-skip-permissions',
      sessionArgs: ['--app-data-dir'],
      help: [
        '  --dangerously-skip-permissions  Auto-approve',
        '  --app-data-dir                  Data directory',
      ].join('\n'),
    })
    await request('initialize', { protocolVersion: 1 })

    const main = await request('session/new', { cwd: dir, mcpServers: [] })

    // 1. 普通分支后立即修改审批配置与模式，均命中分支独立子进程且不报 Unknown session。
    const forked = await request('session/fork', {
      sessionId: main.sessionId,
      cwd: dir,
      mcpServers: [],
    })
    expect(forked.sessionId).toMatch(/^fork-\d+$/)
    expect(forked._meta.pid).not.toBe(main._meta.pid)
    expect(forked._meta.args).not.toContain('--dangerously-skip-permissions')

    const setModeOption = await request('session/set_config_option', {
      sessionId: forked.sessionId,
      configId: 'mode',
      value: 'accept-edits',
    })
    expect(setModeOption._meta.pid).toBe(forked._meta.pid)
    expect(setModeOption._meta.params).toMatchObject({
      sessionId: forked.sessionId,
      configId: 'mode',
      value: 'accept-edits',
    })

    const setModelOption = await request('session/set_config_option', {
      sessionId: forked.sessionId,
      configId: 'model',
      value: 'claude',
    })
    expect(setModelOption._meta.pid).toBe(forked._meta.pid)

    const setLegacyMode = await request('session/set_mode', {
      sessionId: forked.sessionId,
      modeId: 'plan',
    })
    expect(setLegacyMode._meta.pid).toBe(forked._meta.pid)

    // 2. 分支会话经 session/resume 切换完全访问后，路由更新到新子进程且源会话进程不受影响。
    const resumedFull = await request('session/resume', {
      sessionId: forked.sessionId,
      cwd: dir,
      mcpServers: [],
      _meta: { 'sh.kettu/session-flag': true },
    })
    expect(resumedFull._meta.pid).not.toBe(forked._meta.pid)
    expect(resumedFull._meta.args).toContain('--dangerously-skip-permissions')

    const afterResumeConfig = await request('session/set_config_option', {
      sessionId: forked.sessionId,
      configId: 'thought_level',
      value: 'high',
    })
    expect(afterResumeConfig._meta.pid).toBe(resumedFull._meta.pid)

    // 3. 带 sh.kettu/session-flag 的分支一步以完全访问启动，并剥离内部元信息。
    const fullFork = await request('session/fork', {
      sessionId: main.sessionId,
      cwd: dir,
      mcpServers: [],
      _meta: { 'sh.kettu/session-flag': true, keep: 'yes' },
    })
    expect(fullFork.sessionId).toMatch(/^fork-\d+$/)
    expect(fullFork._meta.args).toContain('--dangerously-skip-permissions')
    expect(fullFork._meta.params._meta).toEqual({ keep: 'yes' })

    const fullForkConfig = await request('session/set_config_option', {
      sessionId: fullFork.sessionId,
      configId: 'model',
      value: 'gemini',
    })
    expect(fullForkConfig._meta.pid).toBe(fullFork._meta.pid)

    const mainCheck = await request('session/set_config_option', {
      sessionId: main.sessionId,
      configId: 'mode',
      value: 'default',
    })
    expect(mainCheck._meta.pid).toBe(main._meta.pid)
  })

  it.skipIf(process.platform === 'win32')(
    'rejects empty sessionId on session/fork and preserves the live child when resume fails folder check',
    async () => {
      const { dir, request } = await startRouter({ folderPerSession: true })
      await request('initialize', { protocolVersion: 1 })

      const emptyFork = await request('session/fork', { sessionId: '', cwd: dir, mcpServers: [] })
      expect(
        (emptyFork._meta as { error?: { code: number; message: string } }).error,
      ).toMatchObject({
        code: -32602,
        message: 'session/fork names no session',
      })

      const live = await request('session/new', { cwd: dir, mcpServers: [] })
      const failedResume = await request('session/resume', {
        sessionId: live.sessionId,
        cwd: path.join(dir, 'missing-folder'),
        mcpServers: [],
      })
      expect(
        (failedResume._meta as { error?: { data?: { reason?: string } } }).error?.data?.reason,
      ).toBe('folder_missing')

      // 目录校验失败不应误杀原活进程，后续配置更新仍正常命中原进程。
      const stillAlive = await request('session/set_config_option', {
        sessionId: live.sessionId,
        configId: 'mode',
        value: 'plan',
      })
      expect(stillAlive._meta.pid).toBe(live._meta.pid)
    },
  )

  it.skipIf(process.platform === 'win32')(
    'exits cleanly on host stdout EPIPE without crashing and tears down active child processes (#4960)',
    async () => {
      const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-router-epipe-')))
      dirs.push(dir)
      const chattyChild = path.join(dir, 'chatty-adapter.mjs')
      await writeFile(
        chattyChild,
        `
import { createInterface } from 'node:readline'
const keepAlive = setInterval(() => {}, 60_000)
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { protocolVersion: 1, agentCapabilities: {}, _meta: { pid: process.pid } },
    }) + '\\n')
    return
  }
  if (message.method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { sessionId: 'epipe-session', _meta: { pid: process.pid } },
    }) + '\\n')
    return
  }
  if (message.method === 'session/prompt') {
    // 持续向 router stdout 刷出多条通知，确保在宿主关闭 stdout 后触发真实异步 EPIPE。
    let count = 0
    const burst = setInterval(() => {
      count += 1
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 'epipe-session', chunk: 'x'.repeat(16_384), seq: count },
      }) + '\\n')
      if (count >= 20) clearInterval(burst)
    }, 10)
  }
})
process.stdin.on('end', () => {
  clearInterval(keepAlive)
  process.exit(0)
})
`,
      )
      const router = spawn(process.execPath, [ROUTER, process.execPath, chattyChild], {
        cwd: dir,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      routers.push(router)
      let stderr = ''
      router.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk
      })
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve) => router.once('exit', (code, signal) => resolve({ code, signal })),
      )
      const waiters = new Map<number, (msg: Record<string, unknown>) => void>()
      const reader = createInterface({ input: router.stdout! })
      reader.on('line', (line) => {
        const msg = JSON.parse(line) as Record<string, unknown>
        if (typeof msg.id === 'number') {
          const fn = waiters.get(msg.id)
          if (fn) {
            waiters.delete(msg.id)
            fn(msg)
          }
        }
      })
      const send = (id: number, method: string, params: unknown) =>
        new Promise<Record<string, unknown>>((resolve) => {
          waiters.set(id, resolve)
          router.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
        })

      await send(1, 'initialize', { protocolVersion: 1 })
      const opened = await send(2, 'session/new', { cwd: dir, mcpServers: [] })
      const childPid = (opened.result as { _meta: { pid: number } })._meta.pid
      expect(childPid).toBeGreaterThan(0)

      // 保持 router.stdin 打开，主动销毁 router.stdout 读端，然后触发高频写入以产生异步 EPIPE。
      reader.close()
      router.stdout!.destroy()
      router.stdin!.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'epipe-session', prompt: [] } })}\n`,
      )

      const outcome = await exited
      expect(outcome.code).toBe(0)
      expect(outcome.signal).toBeNull()
      expect(stderr).not.toContain('Unhandled')
      expect(stderr).not.toContain('EPIPE')

      const isAlive = (pid: number): boolean => {
        try {
          process.kill(pid, 0)
          return true
        } catch {
          return false
        }
      }
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline && isAlive(childPid)) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      expect(isAlive(childPid)).toBe(false)
    },
    15_000,
  )

  it('routes session/list with per-session --app-data-dir through an isolated idle-retired control child (#4986)', async () => {
    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    const waitForExit = async (pid: number, timeoutMs = 10_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (!isAlive(pid)) return
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      throw new Error(`Process ${pid} did not exit within ${timeoutMs} ms`)
    }

    const help = [
      'Usage: agy acp [flags]',
      '  --app-data-dir   Path where application data is stored',
      '  --gemini-dir     Path where Gemini files are stored',
    ].join('\n')
    const { request } = await startRouter({
      sessionArgs: ['--app-data-dir'],
      childArgs: ['--gemini-dir', '/work/.gemini'],
      help,
      controlIdleMs: 120,
    })
    const init = await request('initialize', { protocolVersion: 1 })
    const defaultPid = init._meta.pid

    // Default session/list stays on the default control child without --app-data-dir.
    const cliList = await request('session/list', {})
    expect(cliList._meta.pid).toBe(defaultPid)
    expect(cliList._meta.args).not.toContain('--app-data-dir')

    // Scoped session/list spawns a dedicated control child with --app-data-dir and strips internal _meta.
    const [deskA, deskB] = await Promise.all([
      request('session/list', {
        _meta: { 'sh.kettu/session-args': { '--app-data-dir': 'antigravity' }, keep: 1 },
      }),
      request('session/list', {
        _meta: { 'sh.kettu/session-args': { '--app-data-dir': 'antigravity' } },
      }),
    ])
    expect(deskA._meta.pid).not.toBe(defaultPid)
    expect(deskB._meta.pid).toBe(deskA._meta.pid)
    expect(deskA._meta.args).toEqual(
      expect.arrayContaining(['--gemini-dir', '/work/.gemini', '--app-data-dir', 'antigravity']),
    )
    expect(deskA._meta.params).toEqual({ _meta: { keep: 1 } })
    expect(deskB._meta.params).toEqual({})

    // Unsafe session-args on session/list are rejected without spawning a child.
    const bad = await request('session/list', {
      _meta: { 'sh.kettu/session-args': { '--app-data-dir': '../escape' } },
    })
    expect((bad._meta as unknown as { error?: unknown }).error).toBeDefined()

    // Scoped control child retires cleanly once idle.
    await waitForExit(deskA._meta.pid)
  })

  it('isolates unexpected exit of a scoped control child so live sessions stay intact (#4986)', async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-router-scoped-crash-')))
    dirs.push(dir)
    const childScript = path.join(dir, 'scoped-crash.mjs')
    await writeFile(
      childScript,
      `
import { createInterface } from 'node:readline'
if (process.argv.includes('--help')) {
  process.stdout.write('  --app-data-dir  App data dir\\n')
  process.exit(0)
}
const crashOnList = process.argv.includes('antigravity-idea')
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { protocolVersion: 1, agentCapabilities: {}, _meta: { pid: process.pid } },
    }) + '\\n')
    return
  }
  if (message.method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { sessionId: 'live-' + process.pid, _meta: { pid: process.pid } },
    }) + '\\n')
    return
  }
  if (message.method === 'session/list' && crashOnList) {
    process.exit(1)
  }
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: message.id,
    result: { ok: true, _meta: { pid: process.pid } },
  }) + '\\n')
})
`,
    )
    const router = spawn(
      process.execPath,
      [ROUTER, '--session-arg=--app-data-dir', process.execPath, childScript],
      { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    routers.push(router)
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>()
    createInterface({ input: router.stdout! }).on('line', (line) => {
      const msg = JSON.parse(line) as Record<string, unknown>
      if (typeof msg.id === 'number') {
        const fn = waiters.get(msg.id)
        if (fn) {
          waiters.delete(msg.id)
          fn(msg)
        }
      }
    })
    const send = (id: number, method: string, params: unknown) =>
      new Promise<Record<string, unknown>>((resolve) => {
        waiters.set(id, resolve)
        router.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })

    await send(1, 'initialize', { protocolVersion: 1 })
    const live = await send(2, 'session/new', { cwd: dir, mcpServers: [] })
    const liveId = (live.result as { sessionId: string }).sessionId

    // Scoped control child crashes during session/list: only that call errors.
    const failedList = await send(3, 'session/list', {
      _meta: { 'sh.kettu/session-args': { '--app-data-dir': 'antigravity-idea' } },
    })
    expect(failedList.error).toBeDefined()

    // Existing live session and default session/list remain completely healthy.
    const promptRes = await send(4, 'session/prompt', { sessionId: liveId, prompt: [] })
    expect(promptRes.error).toBeUndefined()
    const okList = await send(5, 'session/list', {})
    expect(okList.error).toBeUndefined()
  })

  it('preserves raw U+2028 and U+2029 payloads across host stdin, child stdout, CRLF, and split UTF-8 chunks (#5194)', async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-router-u2028-')))
    dirs.push(dir)
    const childScript = path.join(dir, 'u2028-child.mjs')
    await writeFile(
      childScript,
      `
import { StringDecoder } from 'node:string_decoder'
const decoder = new StringDecoder('utf8')
let buf = ''
process.stdin.on('data', (chunk) => {
  buf += decoder.write(chunk)
  for (;;) {
    const nl = buf.indexOf('\\n')
    if (nl === -1) break
    const line = buf.slice(0, nl).replace(/\\r$/, '')
    buf = buf.slice(nl + 1)
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n')
      continue
    }
    if (msg.method === 'session/new') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'u2028-session' } }) + '\\n')
      continue
    }
    if (msg.method === 'session/prompt') {
      // Emit a child notification containing raw unescaped UTF-8 U+2028 and U+2029 with CRLF.
      const notif = JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: msg.params.sessionId, text: 'child\\u2028line\\u2029para' },
      }) + '\\r\\n'
      const rawBytes = Buffer.from(notif, 'utf8')
      // Split right inside the 3-byte UTF-8 sequence for U+2028 (0xE2 0x80 0xA8).
      const seqIdx = rawBytes.indexOf(Buffer.from([0xe2, 0x80, 0xa8]))
      process.stdout.write(rawBytes.subarray(0, seqIdx + 2))
      process.stdout.write(rawBytes.subarray(seqIdx + 2))
      // Echo the prompt payload back with raw unescaped U+2028/U+2029.
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { echoed: msg.params.prompt },
      }) + '\\n')
    }
  }
})
`,
    )
    const router = spawn(process.execPath, [ROUTER, process.execPath, childScript], {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    routers.push(router)

    const waiters = new Map<number, (msg: Record<string, unknown>) => void>()
    const notifications: Record<string, unknown>[] = []
    let outBuf = ''
    router.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      outBuf += chunk
      for (;;) {
        const nl = outBuf.indexOf('\n')
        if (nl === -1) break
        const line = outBuf.slice(0, nl).replace(/\r$/, '')
        outBuf = outBuf.slice(nl + 1)
        if (!line.trim()) continue
        const msg = JSON.parse(line) as Record<string, unknown>
        if (typeof msg.id === 'number') {
          const fn = waiters.get(msg.id)
          if (fn) {
            waiters.delete(msg.id)
            fn(msg)
          }
        } else {
          notifications.push(msg)
        }
      }
    })

    const sendRaw = (id: number, payload: Buffer) =>
      new Promise<Record<string, unknown>>((resolve) => {
        waiters.set(id, resolve)
        // Split right inside U+2028 (0xE2 0x80 0xA8) if present to verify streaming UTF-8 decoding.
        const seqIdx = payload.indexOf(Buffer.from([0xe2, 0x80, 0xa8]))
        if (seqIdx >= 0) {
          router.stdin!.write(payload.subarray(0, seqIdx + 1))
          router.stdin!.write(payload.subarray(seqIdx + 1))
        } else {
          router.stdin!.write(payload)
        }
      })

    await sendRaw(
      1,
      Buffer.from(
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })}\n`,
        'utf8',
      ),
    )
    const opened = await sendRaw(
      2,
      Buffer.from(
        `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: dir, mcpServers: [] } })}\r\n`,
        'utf8',
      ),
    )
    const sessionId = (opened.result as { sessionId: string }).sessionId

    const textWithSeparators = 'hello\u2028line-sep\u2029para-sep'
    const rawWire = Buffer.from(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: { sessionId, prompt: [{ type: 'text', text: textWithSeparators }] },
      })}\r\n`,
      'utf8',
    )
    // Confirm the wire bytes actually contain raw unescaped UTF-8 U+2028 and U+2029.
    expect(rawWire.includes(Buffer.from([0xe2, 0x80, 0xa8]))).toBe(true)
    expect(rawWire.includes(Buffer.from([0xe2, 0x80, 0xa9]))).toBe(true)

    const promptRes = await sendRaw(3, rawWire)
    expect(promptRes.error).toBeUndefined()
    expect(promptRes.result).toEqual({
      echoed: [{ type: 'text', text: textWithSeparators }],
    })
    expect(notifications).toContainEqual({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, text: 'child\u2028line\u2029para' },
    })
  })

  it('logs malformed JSON-RPC lines from host and child to stderr without hanging subsequent calls (#5194)', async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-router-badjson-')))
    dirs.push(dir)
    const childScript = path.join(dir, 'badjson-child.mjs')
    await writeFile(
      childScript,
      `
let buf = ''
process.stdin.setEncoding('utf8').on('data', (chunk) => {
  buf += chunk
  for (;;) {
    const nl = buf.indexOf('\\n')
    if (nl === -1) break
    const line = buf.slice(0, nl).replace(/\\r$/, '')
    buf = buf.slice(nl + 1)
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.method === 'initialize') {
      process.stdout.write('not-valid-child-json\\n')
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n')
      continue
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n')
  }
})
`,
    )
    const router = spawn(process.execPath, [ROUTER, process.execPath, childScript], {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    routers.push(router)

    let stderr = ''
    router.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
    })

    const waiters = new Map<number, (msg: Record<string, unknown>) => void>()
    let outBuf = ''
    router.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      outBuf += chunk
      for (;;) {
        const nl = outBuf.indexOf('\n')
        if (nl === -1) break
        const line = outBuf.slice(0, nl).replace(/\r$/, '')
        outBuf = outBuf.slice(nl + 1)
        if (!line.trim()) continue
        const msg = JSON.parse(line) as Record<string, unknown>
        if (typeof msg.id === 'number') {
          waiters.get(msg.id)?.(msg)
          waiters.delete(msg.id)
        }
      }
    })

    const send = (id: number, method: string, params: unknown) =>
      new Promise<Record<string, unknown>>((resolve) => {
        waiters.set(id, resolve)
        router.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })

    // Send a malformed line from host first, then a valid initialize request.
    router.stdin!.write('{broken-host-json\n')
    const initRes = await send(1, 'initialize', { protocolVersion: 1 })
    expect(initRes.error).toBeUndefined()
    await expect.poll(() => stderr).toContain('failed to parse host JSON-RPC line')
    await expect.poll(() => stderr).toContain('failed to parse child JSON-RPC line')
  })
})

describe('killPosixTree', () => {
  it('kills rootPid and descendants when live and owned by selfPid', async () => {
    const killed: Array<[number, NodeJS.Signals]> = []
    await killPosixTree(100, () => false, {
      selfPid: 50,
      readPs: async () => ['  50   1', ' 100  50', ' 101 100', ' 102 101', ' 200   1'].join('\n'),
      kill: (pid, signal) => {
        killed.push([pid, signal])
      },
    })
    expect(killed).toEqual([
      [100, 'SIGKILL'],
      [101, 'SIGKILL'],
      [102, 'SIGKILL'],
    ])
  })

  it('skips ps and kills nothing when isExited() is already true', async () => {
    const readPs = vi.fn(async () => ' 100 50\n')
    const kill = vi.fn()
    await killPosixTree(100, () => true, { selfPid: 50, readPs, kill })
    expect(readPs).not.toHaveBeenCalled()
    expect(kill).not.toHaveBeenCalled()
  })

  it('skips walking descendants and skips killing rootPid when isExited() flips true during ps', async () => {
    let exited = false
    const kill = vi.fn()
    await killPosixTree(100, () => exited, {
      selfPid: 50,
      readPs: async () => {
        exited = true
        return [' 100  50', ' 101 100'].join('\n')
      },
      kill,
    })
    expect(kill).not.toHaveBeenCalled()

    // Also skips fallback SIGKILL when ps fails/times out after child already exited.
    exited = false
    await killPosixTree(100, () => exited, {
      selfPid: 50,
      readPs: async () => {
        exited = true
        throw new Error('ps timed out')
      },
      kill,
    })
    expect(kill).not.toHaveBeenCalled()
  })

  it('refuses to walk or kill a recycled rootPid whose ppid is not selfPid', async () => {
    const kill = vi.fn()
    await killPosixTree(100, () => false, {
      selfPid: 50,
      // PID 100 was recycled under an unrelated parent (999) with its own child (101).
      readPs: async () => ['  50   1', ' 100 999', ' 101 100'].join('\n'),
      kill,
    })
    expect(kill).not.toHaveBeenCalled()

    // Also skips when rootPid is absent from ps altogether.
    await killPosixTree(100, () => false, {
      selfPid: 50,
      readPs: async () => ['  50   1', ' 101 100'].join('\n'),
      kill,
    })
    expect(kill).not.toHaveBeenCalled()
  })

  it('falls back to killing only rootPid when ps fails and the child has not exited', async () => {
    const killed: Array<[number, NodeJS.Signals]> = []
    await killPosixTree(100, () => false, {
      selfPid: 50,
      readPs: async () => {
        throw new Error('ENOENT')
      },
      kill: (pid, signal) => {
        killed.push([pid, signal])
      },
    })
    expect(killed).toEqual([[100, 'SIGKILL']])
  })
})

describe('sh.kettu/reuse-child guest sessions', () => {
  it('reuses an active session child without spawning a new process and closes cleanly', async () => {
    const { dir, request } = await startRouter({ folderPerSession: true })
    await request('initialize', { protocolVersion: 1 })

    // With no active session child, reuse-child fails without spawning a process.
    const empty = await request('session/new', {
      cwd: dir,
      mcpServers: [],
      _meta: { 'sh.kettu/reuse-child': true },
    })
    expect((empty._meta as unknown as { error?: { message: string } }).error?.message).toMatch(
      /No active session process/i,
    )

    // Open a real session child, then open a reuse-child guest inside the same PID.
    const host = await request('session/new', { cwd: dir, mcpServers: [] })
    expect(host.sessionId).toBeTruthy()
    const hostPid = host._meta.pid

    const guest = await request('session/new', {
      cwd: dir,
      mcpServers: [],
      _meta: { 'sh.kettu/reuse-child': true },
    })
    expect(guest._meta.pid).toBe(hostPid)
    // Internal router metadata is stripped before reaching the adapter.
    expect(guest._meta.params._meta).toBeUndefined()

    // Closing the guest forwards session/close without killing the host session process.
    await request('session/close', { sessionId: guest.sessionId })
    const followUp = await request('session/prompt', {
      sessionId: host.sessionId,
      prompt: [{ type: 'text', text: 'still alive' }],
    })
    expect(followUp._meta.pid).toBe(hostPid)
  })
})

async function buildRouterChunkAsMainModulePath(): Promise<{ fileName: string; code: string }> {
  const loaded = await loadConfigFromFile(
    { command: 'build', mode: 'test' },
    path.join(REPO_ROOT, 'electron.vite.config.ts'),
    REPO_ROOT,
    'silent',
  )
  const mainConfig = loaded.config.main
  if (!mainConfig) throw new Error('electron.vite.config.ts is missing main config')

  const factory = new MainConfigFactory(
    mainConfig,
    { mode: 'test', logLevel: 'silent' },
    { root: REPO_ROOT },
  )
  const cleanConfig = await factory.build(true)
  const viteConfig = mergeConfig(cleanConfig, {
    build: {
      write: false,
      watch: false,
    },
    plugins: [
      {
        name: 'test:entry-file-name',
        outputOptions(output: Rolldown.OutputOptions) {
          output.hashCharacters = 'hex'
          output.entryFileNames = output.chunkFileNames
          return output
        },
      },
    ],
    logLevel: 'silent',
    configFile: false,
  })
  viteConfig.build = {
    ...viteConfig.build,
    rolldownOptions: {
      ...viteConfig.build?.rolldownOptions,
      input: ROUTER,
    },
  }

  const built = (await viteBuild(viteConfig)) as Rolldown.RolldownOutput | Rolldown.RolldownOutput[]
  const outputs = (Array.isArray(built) ? built[0]! : built).output
  const entry = outputs.find((item): item is Rolldown.OutputChunk => item.type === 'chunk')
  if (!entry) throw new Error('Router build emitted no JavaScript chunk')
  return { fileName: entry.fileName, code: entry.code }
}

async function runRouterInitializeAndNewSession(
  routerFile: string,
  adapterFile: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: { folderPerSession?: boolean } = {},
): Promise<{
  exitCode: number | null
  stderr: string
  responses: Array<{ id?: number; result?: Record<string, unknown>; error?: unknown }>
}> {
  const routerArgs = [
    routerFile,
    ...(options.folderPerSession ? ['--folder-per-session'] : []),
    process.execPath,
    adapterFile,
  ]
  const proc = spawn(process.execPath, routerArgs, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  routers.push(proc)
  proc.stdin?.on('error', () => {})

  let stderr = ''
  proc.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk
  })

  const responses: Array<{ id?: number; result?: Record<string, unknown>; error?: unknown }> = []
  const waiters = new Map<
    number,
    (msg: { id?: number; result?: Record<string, unknown>; error?: unknown }) => void
  >()
  createInterface({ input: proc.stdout! }).on('line', (line) => {
    if (!line.trim()) return
    const msg = JSON.parse(line) as {
      id?: number
      result?: Record<string, unknown>
      error?: unknown
    }
    responses.push(msg)
    if (msg.id !== undefined) {
      waiters.get(msg.id)?.(msg)
      waiters.delete(msg.id)
    }
  })

  const exited = new Promise<number | null>((resolve) => {
    proc.once('exit', (code) => resolve(code))
  })

  const send = (id: number, method: string, params: unknown) =>
    Promise.race([
      new Promise<{ id?: number; result?: Record<string, unknown>; error?: unknown }>((resolve) => {
        waiters.set(id, resolve)
        proc.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      }),
      exited.then(() => null),
    ])

  const init = await send(1, 'initialize', { protocolVersion: 1 })
  if (init && !init.error) {
    await send(2, 'session/new', { cwd, mcpServers: [] })
  }
  proc.stdin!.end()
  const exitCode = await exited
  return { exitCode, stderr, responses }
}

describe('bundled session router packaging and module format', () => {
  it('configures main chunks as .cjs and unpacks router-*.cjs in electron-builder.yml', async () => {
    const builderRaw = await readFile(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf8')
    const builder = parseYaml(builderRaw) as { asarUnpack?: string[] }
    expect(builder.asarUnpack).toContain('out/main/chunks/router-*.cjs')
    expect(builder.asarUnpack).not.toContain('out/main/chunks/router-*.js')

    const loaded = await loadConfigFromFile(
      { command: 'build', mode: 'production' },
      path.join(REPO_ROOT, 'electron.vite.config.ts'),
      REPO_ROOT,
      'silent',
    )
    const output = loaded.config.main?.build?.rolldownOptions?.output
    expect(output && !Array.isArray(output) ? output.chunkFileNames : undefined).toBe(
      'chunks/[name]-[hash].cjs',
    )
  })

  it('starts the bundled CJS router under an ancestor package.json with type=module', async () => {
    const { fileName, code } = await buildRouterChunkAsMainModulePath()
    expect(fileName).toMatch(/^chunks\/router-[0-9a-f]+\.cjs$/)
    expect(code).toContain('exports')

    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-router-esm-ancestor-')))
    dirs.push(root)
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ type: 'module' }))

    const unpackedMainDir = path.join(
      root,
      'AppData',
      'Local',
      'Programs',
      'Kettu',
      'resources',
      'app.asar.unpacked',
      'out',
      'main',
    )
    const unpackedRouter = path.join(unpackedMainDir, fileName)
    await mkdir(path.dirname(unpackedRouter), { recursive: true })
    await writeFile(unpackedRouter, code)

    const adapter = path.join(root, 'adapter.mjs')
    await writeFile(adapter, CHILD)

    // Verify both Electron-as-Node (binary per-session harnesses like agy) and plain Node.js
    // (package per-session harnesses) execute the unpacked .cjs bundle without ESM errors.
    for (const runAsElectronNode of [true, false]) {
      const env: NodeJS.ProcessEnv = { ...process.env }
      if (runAsElectronNode) env.ELECTRON_RUN_AS_NODE = '1'
      else delete env.ELECTRON_RUN_AS_NODE

      const run = await runRouterInitializeAndNewSession(unpackedRouter, adapter, root, env, {
        folderPerSession: runAsElectronNode,
      })
      expect(run.stderr).toBe('')
      expect(run.exitCode).toBe(0)
      expect(run.responses[0]?.result).toMatchObject({ protocolVersion: 1 })
      expect(run.responses[1]?.result).toMatchObject({ sessionId: expect.any(String) })
    }

    // Sanity check: the same CJS bundle with a .js extension reproduces the ancestor ESM crash.
    const legacyJsRouter = unpackedRouter.replace(/\.cjs$/, '.js')
    await writeFile(legacyJsRouter, code)
    const legacyRun = await runRouterInitializeAndNewSession(legacyJsRouter, adapter, root, {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
    })
    expect(legacyRun.exitCode).toBe(1)
    expect(legacyRun.stderr).toContain('exports is not defined in ES module scope')
  })
})

describe('deferred --help probing and transient timeout recovery (#7855)', () => {
  /** For a retry that starts a process of its own. */
  const PROCESS_WAIT = { timeout: 10_000 }

  async function startScriptedHelpRouter(options: {
    sessionFlag?: string
    sessionArgs?: readonly string[]
    helpTimeoutMs: number
    helpRetryDelayMs: number
    helpScript: string
    /** Answers `initialize` only once the second `--help` ran and the router saw it end. */
    initAfterRetry?: boolean
    emitSpoofNotification?: boolean
  }) {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-router-help-')))
    dirs.push(dir)
    const counterFile = path.join(dir, 'help-count.txt')
    const initFile = path.join(dir, 'init-answered')
    const pidFile = path.join(dir, 'help-pid.txt')
    const adapter = path.join(dir, 'adapter.mjs')
    await writeFile(
      adapter,
      `
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const counterFile = ${JSON.stringify(counterFile)}
const initFile = ${JSON.stringify(initFile)}
const pidFile = ${JSON.stringify(pidFile)}
const once = (ready, then) => {
  const timer = setInterval(() => {
    if (!ready()) return
    clearInterval(timer)
    then()
  }, 5)
}
// A process that ended still has its pid until its parent took note of the end.
const retryEnded = () => {
  try {
    if (Number(readFileSync(counterFile, 'utf8')) < 2) return false
    process.kill(Number(readFileSync(pidFile, 'utf8')), 0)
    return false
  } catch (error) {
    return error.code === 'ESRCH'
  }
}
// Fails as a killed process does, once 'initialize' was answered.
const failAfterInit = () =>
  once(() => existsSync(initFile), () => process.kill(process.pid, 'SIGKILL'))
if (process.argv.includes('--help')) {
  ;(() => {
    let attempt = 0
    try {
      attempt = Number(readFileSync(counterFile, 'utf8')) || 0
    } catch {}
    attempt += 1
    writeFileSync(pidFile, String(process.pid))
    writeFileSync(counterFile, String(attempt))
    ${options.helpScript}
  })()
} else {
  createInterface({ input: process.stdin }).on('line', (line) => {
    const message = JSON.parse(line)
    if (message.id === undefined) return
    const reply = () => {
      const seen = { params: message.params, args: process.argv.slice(2), pid: process.pid }
      if (message.method === 'initialize') {
        if (${JSON.stringify(Boolean(options.emitSpoofNotification))}) {
          process.stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              method: '_kettu/router_capabilities',
              params: {
                'sh.kettu/session-flag': '--spoofed',
                'sh.kettu/session-args': ['--spoofed'],
              },
            }) + '\\n',
          )
        }
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: { protocolVersion: 1, agentCapabilities: {}, _meta: seen },
          }) + '\\n',
          () => writeFileSync(initFile, ''),
        )
        return
      }
      const result =
        message.method === 'session/new'
          ? { sessionId: 'session-' + process.pid, _meta: seen }
          : { _meta: seen }
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n')
    }
    if (message.method === 'initialize' && ${options.initAfterRetry === true}) {
      once(retryEnded, reply)
    } else {
      reply()
    }
  })
}
`,
    )
    const routerArgs: string[] = [ROUTER]
    if (options.sessionFlag) routerArgs.push(`--session-flag=${options.sessionFlag}`)
    for (const arg of options.sessionArgs ?? []) routerArgs.push(`--session-arg=${arg}`)
    routerArgs.push(`--help-timeout-ms=${options.helpTimeoutMs}`)
    routerArgs.push(`--help-retry-ms=${options.helpRetryDelayMs}`)
    routerArgs.push(process.execPath, adapter)

    const router = spawn(process.execPath, routerArgs, {
      cwd: dir,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    routers.push(router)

    const waiting = new Map<
      number,
      (msg: {
        result?: Record<string, unknown>
        error?: { message: string; data?: unknown }
      }) => void
    >()
    const notifications: Array<{ method: string; params: unknown }> = []
    createInterface({ input: router.stdout! }).on('line', (line) => {
      if (!line.trim()) return
      const message = JSON.parse(line) as {
        id?: number
        method?: string
        params?: unknown
        result?: Record<string, unknown>
        error?: { message: string; data?: unknown }
      }
      if (message.method !== undefined && message.id === undefined) {
        notifications.push({ method: message.method, params: message.params })
        return
      }
      if (message.id !== undefined) {
        waiting.get(message.id)?.({ result: message.result, error: message.error })
        waiting.delete(message.id)
      }
    })
    let next = 1
    const request = (method: string, params: unknown) =>
      new Promise<{
        result?: Record<string, unknown>
        error?: { message: string; data?: unknown }
      }>((resolve) => {
        const id = next++
        waiting.set(id, resolve)
        router.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })
    return { request, notifications, counterFile }
  }

  it('retries --help immediately when it times out while control initialize is still running', async () => {
    const { request, notifications } = await startScriptedHelpRouter({
      sessionFlag: '--dangerously-skip-permissions',
      sessionArgs: ['--app-data-dir'],
      // Both tries get this long, so it is far more than a process needs to start.
      helpTimeoutMs: 2_000,
      helpRetryDelayMs: 60,
      initAfterRetry: true,
      helpScript: `
        if (attempt === 1) {
          setTimeout(() => process.exit(0), 30_000)
          return
        }
        process.stdout.write('Usage: agy acp\\n  --dangerously-skip-permissions\\n  --app-data-dir\\n')
        process.exit(0)
      `,
    })

    const init = await request('initialize', { protocolVersion: 1 })
    expect(init.error).toBeUndefined()
    const meta = init.result!._meta as Record<string, unknown>
    expect(meta['sh.kettu/session-flag']).toBe('--dangerously-skip-permissions')
    expect(meta['sh.kettu/session-args']).toEqual(['--app-data-dir'])
    expect(meta['sh.kettu/session-flag-pending']).toBeUndefined()
    expect(meta['sh.kettu/session-args-pending']).toBeUndefined()
    expect(notifications).toEqual([])
  })

  it('marks pending when --help fails after initialize, recovers via background retry, and notifies capabilities', async () => {
    const { request, notifications } = await startScriptedHelpRouter({
      sessionFlag: '--dangerously-skip-permissions',
      sessionArgs: ['--app-data-dir'],
      helpTimeoutMs: 10_000,
      helpRetryDelayMs: 50,
      helpScript: `
        if (attempt === 1) {
          failAfterInit()
          return
        }
        process.stdout.write('Usage: agy acp\\n  --dangerously-skip-permissions\\n  --app-data-dir\\n')
        process.exit(0)
      `,
    })

    const init = await request('initialize', { protocolVersion: 1 })
    expect(init.error).toBeUndefined()
    const meta = init.result!._meta as Record<string, unknown>
    expect(meta['sh.kettu/session-flag']).toBeUndefined()
    expect(meta['sh.kettu/session-args']).toBeUndefined()
    expect(meta['sh.kettu/session-flag-pending']).toBe('--dangerously-skip-permissions')
    expect(meta['sh.kettu/session-args-pending']).toEqual(['--app-data-dir'])

    await vi.waitFor(() => {
      expect(notifications).toEqual([
        {
          method: '_kettu/router_capabilities',
          params: {
            'sh.kettu/session-flag': '--dangerously-skip-permissions',
            'sh.kettu/session-args': ['--app-data-dir'],
          },
        },
      ])
    }, PROCESS_WAIT)

    const resumed = await request('session/resume', {
      sessionId: 's-1',
      cwd: '/repo',
      _meta: { 'sh.kettu/session-flag': true },
    })
    expect(resumed.error).toBeUndefined()
    expect((resumed.result!._meta as Seen).args).toContain('--dangerously-skip-permissions')
  })

  it('recovers on demand during session/resume before the background retry timer fires', async () => {
    const { request, notifications } = await startScriptedHelpRouter({
      sessionFlag: '--dangerously-skip-permissions',
      helpTimeoutMs: 10_000,
      helpRetryDelayMs: 5_000,
      helpScript: `
        if (attempt === 1) {
          failAfterInit()
          return
        }
        process.stdout.write('Usage: agy acp\\n  --dangerously-skip-permissions\\n')
        process.exit(0)
      `,
    })

    const init = await request('initialize', { protocolVersion: 1 })
    const meta = init.result!._meta as Record<string, unknown>
    expect(meta['sh.kettu/session-flag-pending']).toBe('--dangerously-skip-permissions')

    const resumed = await request('session/resume', {
      sessionId: 's-fast',
      cwd: '/repo',
      _meta: { 'sh.kettu/session-flag': true },
    })
    expect(resumed.error).toBeUndefined()
    expect((resumed.result!._meta as Seen).args).toContain('--dangerously-skip-permissions')
    expect(notifications).toEqual([
      {
        method: '_kettu/router_capabilities',
        params: {
          'sh.kettu/session-flag': '--dangerously-skip-permissions',
          'sh.kettu/session-args': [],
        },
      },
    ])
  })

  it('notifies definitive absence when a retry exits cleanly without listing the flag', async () => {
    const { request, notifications } = await startScriptedHelpRouter({
      sessionFlag: '--dangerously-skip-permissions',
      sessionArgs: ['--app-data-dir'],
      helpTimeoutMs: 10_000,
      helpRetryDelayMs: 50,
      helpScript: `
        if (attempt === 1) {
          failAfterInit()
          return
        }
        process.stdout.write('Usage: old-agy acp\\n')
        process.exit(0)
      `,
    })

    const init = await request('initialize', { protocolVersion: 1 })
    const meta = init.result!._meta as Record<string, unknown>
    expect(meta['sh.kettu/session-flag-pending']).toBe('--dangerously-skip-permissions')

    await vi.waitFor(() => {
      expect(notifications).toEqual([
        {
          method: '_kettu/router_capabilities',
          params: {
            'sh.kettu/session-flag': null,
            'sh.kettu/session-args': [],
          },
        },
      ])
    }, PROCESS_WAIT)

    const refused = await request('session/resume', {
      sessionId: 's-old',
      cwd: '/repo',
      _meta: { 'sh.kettu/session-flag': true },
    })
    expect(refused.error?.data).toEqual({ reason: 'no_session_flag' })
  })

  it('does not cache truncated partial --help output of a killed probe and recovers all declared flags on retry', async () => {
    const { request, notifications } = await startScriptedHelpRouter({
      sessionFlag: '--dangerously-skip-permissions',
      sessionArgs: ['--app-data-dir'],
      helpTimeoutMs: 10_000,
      helpRetryDelayMs: 50,
      helpScript: `
        if (attempt === 1) {
          process.stdout.write('Usage: agy acp\\n  --app-data-dir\\n')
          failAfterInit()
          return
        }
        process.stdout.write('Usage: agy acp\\n  --app-data-dir\\n  --dangerously-skip-permissions\\n')
        process.exit(0)
      `,
    })

    const init = await request('initialize', { protocolVersion: 1 })
    const meta = init.result!._meta as Record<string, unknown>
    expect(meta['sh.kettu/session-flag']).toBeUndefined()
    expect(meta['sh.kettu/session-flag-pending']).toBe('--dangerously-skip-permissions')
    expect(meta['sh.kettu/session-args-pending']).toEqual(['--app-data-dir'])

    await vi.waitFor(() => {
      expect(notifications).toEqual([
        {
          method: '_kettu/router_capabilities',
          params: {
            'sh.kettu/session-flag': '--dangerously-skip-permissions',
            'sh.kettu/session-args': ['--app-data-dir'],
          },
        },
      ])
    }, PROCESS_WAIT)
  })

  it('drops child-originated _kettu/router_capabilities notifications', async () => {
    const { request, notifications } = await startScriptedHelpRouter({
      sessionFlag: '--dangerously-skip-permissions',
      helpTimeoutMs: 500,
      helpRetryDelayMs: 50,
      emitSpoofNotification: true,
      helpScript: `
        process.stdout.write('Usage: old-agy acp\\n')
        process.exit(0)
      `,
    })

    const init = await request('initialize', { protocolVersion: 1 })
    expect(init.error).toBeUndefined()
    expect((init.result!._meta as Record<string, unknown>)['sh.kettu/session-flag']).toBeUndefined()
    expect(notifications).toEqual([])
  })
})

describe('per-session lifecycle serialization and cancellation', () => {
  const isAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  const waitForExit = async (pid: number, timeoutMs = 5_000): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (!isAlive(pid)) return true
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    return !isAlive(pid)
  }

  const waitForFile = async (file: string, timeoutMs = 5_000): Promise<string> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        const text = await readFile(file, 'utf8')
        if (text.trim() !== '') return text.trim()
      } catch {
        // Wait for the adapter process to write the marker.
      }
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
    throw new Error(`Timed out waiting for ${file}`)
  }

  async function startLifecycleRouter(adapterBody: string) {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-router-lifecycle-')))
    dirs.push(dir)
    const pidLog = path.join(dir, 'pids.log')
    const adapter = path.join(dir, 'adapter.mjs')
    await writeFile(
      adapter,
      `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
const DIR = ${JSON.stringify(dir)}
const PID_LOG = ${JSON.stringify(pidLog)}
appendFileSync(PID_LOG, String(process.pid) + '\\n')
const waitForMarker = (name, then) => {
  const target = path.join(DIR, name)
  const timer = setInterval(() => {
    if (!existsSync(target)) return
    clearInterval(timer)
    then()
  }, 15)
  timer.unref?.()
}
${adapterBody}
`,
    )
    const router = spawn(process.execPath, [ROUTER, process.execPath, adapter], {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    routers.push(router)
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>()
    const exited = new Promise<number | null>((resolve) =>
      router.once('exit', (code) => resolve(code)),
    )
    createInterface({ input: router.stdout! }).on('line', (line) => {
      if (!line.trim()) return
      const msg = JSON.parse(line) as Record<string, unknown>
      if (typeof msg.id === 'number') {
        const fn = waiters.get(msg.id)
        if (fn) {
          waiters.delete(msg.id)
          fn(msg)
        }
      }
    })
    let next = 1
    const send = (method: string, params: unknown) =>
      Promise.race([
        new Promise<Record<string, unknown>>((resolve) => {
          const id = next++
          waiters.set(id, resolve)
          router.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
        }),
        exited.then((code) => {
          throw new Error(`Router exited unexpectedly with code ${code} during ${method}`)
        }),
      ])
    const cleanupLeakedChildren = async () => {
      try {
        const raw = await readFile(pidLog, 'utf8')
        for (const line of raw.split('\n')) {
          const pid = Number(line.trim())
          if (Number.isSafeInteger(pid) && pid > 0 && isAlive(pid)) {
            try {
              process.kill(pid, 'SIGKILL')
            } catch {
              // Already exited.
            }
          }
        }
      } catch {
        // No pid log written.
      }
    }
    return { dir, router, send, exited, cleanupLeakedChildren }
  }

  it('serializes concurrent loads for the same session and retires the superseded child cleanly', async () => {
    const { dir, router, send, cleanupLeakedChildren } = await startLifecycleRouter(`
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { protocolVersion: 1, agentCapabilities: {} },
    }) + '\\n')
    return
  }
  if (message.method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { sessionId: 'sibling-' + process.pid, pid: process.pid },
    }) + '\\n')
    return
  }
  if (message.method === 'session/load') {
    const tag = message.params?._meta?.tag ?? 'default'
    writeFileSync(path.join(DIR, 'started-' + tag), String(process.pid))
    const reply = () => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        result: { pid: process.pid, tag },
      }) + '\\n')
    }
    if (tag === 'first') {
      waitForMarker('release-first', reply)
      return
    }
    reply()
    return
  }
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: message.id,
    result: { pid: process.pid },
  }) + '\\n')
})
`)
    try {
      await send('initialize', { protocolVersion: 1 })
      const sibling = (await send('session/new', { cwd: dir, mcpServers: [] })).result as {
        sessionId: string
        pid: number
      }

      const load1 = send('session/load', {
        sessionId: 'same-1',
        cwd: dir,
        mcpServers: [],
        _meta: { tag: 'first' },
      })
      const firstPid = Number(await waitForFile(path.join(dir, 'started-first')))

      // Fire a second overlapping load for the same session while the first is in flight.
      const load2 = send('session/load', {
        sessionId: 'same-1',
        cwd: dir,
        mcpServers: [],
        _meta: { tag: 'second' },
      })
      await writeFile(path.join(dir, 'release-first'), 'go')

      const [res1, res2] = await Promise.all([load1, load2])
      expect(res1.error).toBeUndefined()
      expect(res2.error).toBeUndefined()
      const pid1 = (res1.result as { pid: number }).pid
      const pid2 = (res2.result as { pid: number }).pid
      expect(pid1).toBe(firstPid)
      expect(pid2).not.toBe(pid1)

      // The superseded first child must be retired and exit without disturbing the router.
      expect(await waitForExit(pid1, 3_000)).toBe(true)
      expect(router.exitCode).toBeNull()

      const routed = await send('session/prompt', { sessionId: 'same-1', prompt: [] })
      expect(routed.error).toBeUndefined()
      expect((routed.result as { pid: number }).pid).toBe(pid2)

      const siblingPrompt = await send('session/prompt', {
        sessionId: sibling.sessionId,
        prompt: [],
      })
      expect(siblingPrompt.error).toBeUndefined()
      expect((siblingPrompt.result as { pid: number }).pid).toBe(sibling.pid)
    } finally {
      await cleanupLeakedChildren()
    }
  })

  it('aborts an in-flight load stuck in startup when session/close arrives without blocking close', async () => {
    const { dir, router, send, cleanupLeakedChildren } = await startLifecycleRouter(`
const hangInit = process.argv.includes('--hang-init')
let keepAlive = null
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') {
    if (hangInit) {
      // Simulate an adapter stuck during initialize that ignores stdin EOF.
      keepAlive = setInterval(() => {}, 60_000)
      writeFileSync(path.join(DIR, 'hung-init.pid'), String(process.pid))
      return
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { protocolVersion: 1, agentCapabilities: {} },
    }) + '\\n')
    return
  }
  if (message.method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { sessionId: 'sibling-' + process.pid, pid: process.pid },
    }) + '\\n')
    return
  }
  if (message.method === 'session/load') {
    writeFileSync(path.join(DIR, 'stuck-load.pid'), String(process.pid))
    // Hang forever on session/load until stdin closes.
    return
  }
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: message.id,
    result: { pid: process.pid },
  }) + '\\n')
})
if (keepAlive) keepAlive.ref()
`)
    try {
      await send('initialize', { protocolVersion: 1 })
      const sibling = (await send('session/new', { cwd: dir, mcpServers: [] })).result as {
        sessionId: string
        pid: number
      }

      const load = send('session/load', { sessionId: 'close-mid-load', cwd: dir, mcpServers: [] })
      const loadingPid = Number(await waitForFile(path.join(dir, 'stuck-load.pid')))

      const closeStartedAt = Date.now()
      const closed = await send('session/close', { sessionId: 'close-mid-load' })
      const closeElapsedMs = Date.now() - closeStartedAt
      expect(closed.error).toBeUndefined()
      expect(closeElapsedMs).toBeLessThan(2_000)

      const loadResult = await load
      expect(loadResult.error).toBeDefined()
      expect(await waitForExit(loadingPid, 3_000)).toBe(true)

      // Closed session must not have been registered.
      const promptClosed = await send('session/prompt', {
        sessionId: 'close-mid-load',
        prompt: [],
      })
      expect(promptClosed.error).toBeDefined()

      // Sibling session and router remain healthy.
      const siblingPrompt = await send('session/prompt', {
        sessionId: sibling.sessionId,
        prompt: [],
      })
      expect(siblingPrompt.error).toBeUndefined()
      expect((siblingPrompt.result as { pid: number }).pid).toBe(sibling.pid)
      expect(router.exitCode).toBeNull()
    } finally {
      await cleanupLeakedChildren()
    }
  })

  it('does not block session/close when the loading child hangs in initialize and ignores EOF', async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-router-hang-init-')))
    dirs.push(dir)
    const counterFile = path.join(dir, 'spawn-count')
    const hungPidFile = path.join(dir, 'hung-init.pid')
    const adapter = path.join(dir, 'adapter.mjs')
    await writeFile(
      adapter,
      `
import { readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
let count = 0
try { count = Number(readFileSync(${JSON.stringify(counterFile)}, 'utf8')) || 0 } catch {}
count += 1
writeFileSync(${JSON.stringify(counterFile)}, String(count))
// First child is the control child; second child hangs in initialize and ignores stdin EOF.
if (count === 2) {
  setInterval(() => {}, 60_000)
  writeFileSync(${JSON.stringify(hungPidFile)}, String(process.pid))
}
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (count === 2 && message.method === 'initialize') return
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: message.id,
    result: message.method === 'initialize'
      ? { protocolVersion: 1, agentCapabilities: {} }
      : { pid: process.pid },
  }) + '\\n')
})
`,
    )
    const router = spawn(process.execPath, [ROUTER, process.execPath, adapter], {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    routers.push(router)
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>()
    createInterface({ input: router.stdout! }).on('line', (line) => {
      if (!line.trim()) return
      const msg = JSON.parse(line) as Record<string, unknown>
      if (typeof msg.id === 'number') {
        const fn = waiters.get(msg.id)
        if (fn) {
          waiters.delete(msg.id)
          fn(msg)
        }
      }
    })
    let next = 1
    const send = (method: string, params: unknown) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const id = next++
        waiters.set(id, resolve)
        router.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })

    let hungPid = 0
    try {
      await send('initialize', { protocolVersion: 1 })
      const load = send('session/load', { sessionId: 'hung-init', cwd: dir, mcpServers: [] })
      hungPid = Number(await waitForFile(hungPidFile))

      const started = Date.now()
      const closed = await send('session/close', { sessionId: 'hung-init' })
      expect(closed.error).toBeUndefined()
      expect(Date.now() - started).toBeLessThan(1_500)

      const loadRes = await load
      expect(loadRes.error).toBeDefined()

      const after = await send('session/prompt', { sessionId: 'hung-init', prompt: [] })
      expect(after.error).toBeDefined()
    } finally {
      if (hungPid > 0 && isAlive(hungPid)) {
        try {
          process.kill(hungPid, 'SIGKILL')
        } catch {
          // Already exited.
        }
      }
    }
  })

  it('aborts an in-flight load and waits for the loading child to exit before session/delete runs', async () => {
    const { dir, router, send, cleanupLeakedChildren } = await startLifecycleRouter(`
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { delete: {} } } },
    }) + '\\n')
    return
  }
  if (message.method === 'session/load') {
    writeFileSync(path.join(DIR, 'delete-load.pid'), String(process.pid))
    waitForMarker('never-release', () => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        result: { pid: process.pid },
      }) + '\\n')
    })
    return
  }
  if (message.method === 'session/delete') {
    let loadingChildAlive = false
    try {
      const pid = Number(readFileSync(path.join(DIR, 'delete-load.pid'), 'utf8').trim())
      process.kill(pid, 0)
      loadingChildAlive = true
    } catch {
      loadingChildAlive = false
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { deleted: true, loadingChildAlive },
    }) + '\\n')
    return
  }
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: message.id,
    result: { pid: process.pid },
  }) + '\\n')
})
`)
    try {
      await send('initialize', { protocolVersion: 1 })
      const load = send('session/load', { sessionId: 'del-mid-load', cwd: dir, mcpServers: [] })
      const loadingPid = Number(await waitForFile(path.join(dir, 'delete-load.pid')))

      const deleted = await send('session/delete', { sessionId: 'del-mid-load' })
      expect(deleted.error).toBeUndefined()
      expect(deleted.result).toEqual({ deleted: true, loadingChildAlive: false })

      const loadRes = await load
      expect(loadRes.error).toBeDefined()
      expect(isAlive(loadingPid)).toBe(false)

      const promptDeleted = await send('session/prompt', {
        sessionId: 'del-mid-load',
        prompt: [],
      })
      expect(promptDeleted.error).toBeDefined()
      expect(router.exitCode).toBeNull()
    } finally {
      await cleanupLeakedChildren()
    }
  })

  it('keeps the router alive after startup failures and allows reloading the same session', async () => {
    const { dir, router, send, cleanupLeakedChildren } = await startLifecycleRouter(`
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') {
    if (existsSync(path.join(DIR, 'crash-next-init'))) {
      writeFileSync(path.join(DIR, 'crashed-init.pid'), String(process.pid))
      process.exit(1)
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { protocolVersion: 1, agentCapabilities: {} },
    }) + '\\n')
    return
  }
  if (message.method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { sessionId: 'sibling-' + process.pid, pid: process.pid },
    }) + '\\n')
    return
  }
  if (message.method === 'session/load') {
    if (message.params?._meta?.failLoad) {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32603, message: 'temporary load failure' },
      }) + '\\n')
      return
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { pid: process.pid },
    }) + '\\n')
    return
  }
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: message.id,
    result: { pid: process.pid },
  }) + '\\n')
})
`)
    try {
      await send('initialize', { protocolVersion: 1 })
      const sibling = (await send('session/new', { cwd: dir, mcpServers: [] })).result as {
        sessionId: string
        pid: number
      }

      // First attempt: child crashes unexpectedly during initialize before registering.
      await writeFile(path.join(dir, 'crash-next-init'), '1')
      const crashLoad = await send('session/load', {
        sessionId: 'retry-s',
        cwd: dir,
        mcpServers: [],
      })
      expect(crashLoad.error).toBeDefined()
      expect(router.exitCode).toBeNull()

      // Clear the crash trigger; second attempt fails with an RPC error on session/load.
      await rm(path.join(dir, 'crash-next-init'))
      const rpcFailLoad = await send('session/load', {
        sessionId: 'retry-s',
        cwd: dir,
        mcpServers: [],
        _meta: { failLoad: true },
      })
      expect(rpcFailLoad.error).toBeDefined()
      expect(router.exitCode).toBeNull()

      // Third attempt succeeds cleanly and routes subsequent prompts.
      const okLoad = await send('session/load', { sessionId: 'retry-s', cwd: dir, mcpServers: [] })
      expect(okLoad.error).toBeUndefined()
      const loadedPid = (okLoad.result as { pid: number }).pid

      const prompted = await send('session/prompt', { sessionId: 'retry-s', prompt: [] })
      expect(prompted.error).toBeUndefined()
      expect((prompted.result as { pid: number }).pid).toBe(loadedPid)

      // Sibling session stayed intact across both startup failures.
      const siblingPrompt = await send('session/prompt', {
        sessionId: sibling.sessionId,
        prompt: [],
      })
      expect(siblingPrompt.error).toBeUndefined()
      expect((siblingPrompt.result as { pid: number }).pid).toBe(sibling.pid)
    } finally {
      await cleanupLeakedChildren()
    }
  })

  it('loads two distinct sessions concurrently without blocking one behind the other', async () => {
    const { dir, send, cleanupLeakedChildren } = await startLifecycleRouter(`
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { protocolVersion: 1, agentCapabilities: {} },
    }) + '\\n')
    return
  }
  if (message.method === 'session/load') {
    const sid = message.params?.sessionId
    if (sid === 'slow-session') {
      writeFileSync(path.join(DIR, 'slow-started'), String(process.pid))
      waitForMarker('release-slow', () => {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: { pid: process.pid, sessionId: sid },
        }) + '\\n')
      })
      return
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { pid: process.pid, sessionId: sid },
    }) + '\\n')
    return
  }
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: message.id,
    result: { pid: process.pid },
  }) + '\\n')
})
`)
    try {
      await send('initialize', { protocolVersion: 1 })
      const slowLoad = send('session/load', { sessionId: 'slow-session', cwd: dir, mcpServers: [] })
      const slowPid = Number(await waitForFile(path.join(dir, 'slow-started')))

      // While slow-session is blocked mid-load, fast-session completes independently.
      const fastRes = await send('session/load', {
        sessionId: 'fast-session',
        cwd: dir,
        mcpServers: [],
      })
      expect(fastRes.error).toBeUndefined()
      const fastPid = (fastRes.result as { pid: number }).pid
      expect(fastPid).not.toBe(slowPid)

      const fastPrompt = await send('session/prompt', { sessionId: 'fast-session', prompt: [] })
      expect((fastPrompt.result as { pid: number }).pid).toBe(fastPid)

      // Now unblock slow-session and verify it finishes cleanly on its own process.
      await writeFile(path.join(dir, 'release-slow'), 'go')
      const slowRes = await slowLoad
      expect(slowRes.error).toBeUndefined()
      expect((slowRes.result as { pid: number }).pid).toBe(slowPid)

      const slowPrompt = await send('session/prompt', { sessionId: 'slow-session', prompt: [] })
      expect((slowPrompt.result as { pid: number }).pid).toBe(slowPid)
    } finally {
      await cleanupLeakedChildren()
    }
  })
})
