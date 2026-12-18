// Unit tests for AntigravityLoginManager (`agy acp --login` piped stdio login flow).

import { EventEmitter } from 'node:events'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess, spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { AntigravityLoginManager } from './antigravity-login'
import { tempFolder } from './testing/temp'

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  killed = false
  received = ''

  constructor() {
    super()
    this.stdin.on('data', (chunk) => {
      this.received += chunk.toString('utf8')
    })
  }

  kill(): boolean {
    this.killed = true
    return true
  }
}

describe('AntigravityLoginManager', () => {
  it('pre-creates antigravity-cli, captures the Google OAuth URL, and finishes on code submit', async () => {
    const dir = await tempFolder('kettu-agy-login-')
    const geminiDir = path.join(dir, '.gemini')
    const child = new FakeChild()
    const spawned: Array<{ command: string; args: readonly string[] }> = []

    const manager = new AntigravityLoginManager()
    const startPromise = manager.start({
      agentId: 'antigravity~work',
      program: '/usr/local/bin/agy',
      geminiDir,
      env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
      platform: 'darwin',
      spawnFn: ((command: string, args: readonly string[]) => {
        spawned.push({ command, args })
        return child as unknown as ChildProcess
      }) as unknown as typeof spawn,
    })

    // Wait a tick for async mkdir + spawn to complete.
    await new Promise((r) => setTimeout(r, 20))
    expect(spawned).toEqual([
      { command: '/usr/local/bin/agy', args: ['acp', '--login', '--gemini-dir', geminiDir] },
    ])
    const cliDir = await stat(path.join(geminiDir, 'antigravity-cli'))
    expect(cliDir.isDirectory()).toBe(true)

    const oauthUrl = 'https://accounts.google.com/o/oauth2/auth?client_id=abc&state=123'
    child.stdout.write(`Open this URL to sign in:\n${oauthUrl}\nEnter code: `)
    await expect(startPromise).resolves.toEqual({ url: oauthUrl })

    const finishPromise = manager.finish('antigravity~work', 'http://localhost:9999/?code=4/xyz')
    await new Promise((r) => setTimeout(r, 10))
    expect(child.received).toBe('http://localhost:9999/?code=4/xyz\n')
    child.emit('close', 0)
    await expect(finishPromise).resolves.toBeUndefined()
  })

  it('rejects newline injection and maps invalid_grant errors clearly', async () => {
    const child = new FakeChild()
    const manager = new AntigravityLoginManager()
    const startPromise = manager.start({
      agentId: 'antigravity',
      program: 'agy',
      geminiDir: null,
      env: {},
      platform: 'darwin',
      spawnFn: (() => child as unknown as ChildProcess) as unknown as typeof spawn,
    })

    await new Promise((r) => setTimeout(r, 10))
    child.stderr.write('https://accounts.google.com/o/oauth2/v2/auth?x=1\n')
    await startPromise

    await expect(manager.finish('antigravity', 'abc\ndef')).rejects.toThrow(
      /Paste the authorization/,
    )

    const finishPromise = manager.finish('antigravity', 'bad-code')
    await new Promise((r) => setTimeout(r, 10))
    child.stderr.write('oauth2: "invalid_grant" Bad Request\n')
    child.emit('close', 1)
    await expect(finishPromise).rejects.toThrow(/Google rejected the authorization code/)
  })

  it('explains when an older agy CLI prints Usage instead of a sign-in link', async () => {
    const child = new FakeChild()
    const manager = new AntigravityLoginManager()
    const startPromise = manager.start({
      agentId: 'antigravity~old',
      program: 'agy',
      geminiDir: null,
      env: {},
      platform: 'darwin',
      spawnFn: (() => child as unknown as ChildProcess) as unknown as typeof spawn,
    })
    await new Promise((r) => setTimeout(r, 10))
    child.stderr.write('Usage: agy acp [flags]\n')
    child.emit('close', 2)
    await expect(startPromise).rejects.toThrow(/does not support `agy acp --login`/)
  })

  it('cancels and kills the running login child process cleanly', async () => {
    const child = new FakeChild()
    const manager = new AntigravityLoginManager()
    const startPromise = manager.start({
      agentId: 'antigravity~work',
      program: 'agy',
      geminiDir: null,
      env: {},
      platform: 'darwin',
      spawnFn: (() => child as unknown as ChildProcess) as unknown as typeof spawn,
    })
    await new Promise((r) => setTimeout(r, 10))
    child.stdout.write('https://accounts.google.com/o/oauth2/auth?s=1\n')
    await startPromise

    manager.cancel('antigravity~work')
    expect(child.killed).toBe(true)
    await expect(manager.finish('antigravity~work', 'late')).rejects.toThrow(/expired/)
  })

  it('falls back to `agy login --no-browser` when `agy acp --login` reports an active unified Google session', async () => {
    const first = new FakeChild()
    const second = new FakeChild()
    const spawned: Array<{
      command: string
      args: readonly string[]
      env: Record<string, string | undefined>
    }> = []

    const manager = new AntigravityLoginManager()
    const startPromise = manager.start({
      agentId: 'antigravity',
      program: '/usr/local/bin/agy',
      geminiDir: null,
      env: { HOME: '/Users/demo' },
      platform: 'darwin',
      spawnFn: ((command: string, args: readonly string[], opts?: { env?: NodeJS.ProcessEnv }) => {
        spawned.push({ command, args, env: { ...(opts?.env ?? {}) } })
        return (spawned.length === 1 ? first : second) as unknown as ChildProcess
      }) as unknown as typeof spawn,
    })

    await new Promise((r) => setTimeout(r, 20))
    first.stderr.write("unified Google session is active; run 'agy login' to sign in again\n")
    first.emit('close', 1)

    await new Promise((r) => setTimeout(r, 20))
    expect(spawned).toHaveLength(2)
    expect(spawned[0]).toMatchObject({ command: '/usr/local/bin/agy', args: ['acp', '--login'] })
    expect(spawned[1]).toMatchObject({
      command: '/usr/local/bin/agy',
      args: ['login', '--no-browser'],
      env: { HOME: '/Users/demo' },
    })

    const oauthUrl = 'https://accounts.google.com/o/oauth2/auth?client_id=unified&state=xyz'
    second.stdout.write(`Open this URL in a browser to sign in with Google:\n\n  ${oauthUrl}\n`)
    await expect(startPromise).resolves.toEqual({ url: oauthUrl })

    const finishPromise = manager.finish('antigravity', '4/unified-code')
    await new Promise((r) => setTimeout(r, 10))
    expect(second.received).toBe('4/unified-code\n')
    second.emit('close', 0)
    await expect(finishPromise).resolves.toBeUndefined()
  })

  it('scopes `agy login --no-browser` fallback to isolated HOME/USERPROFILE and file token storage', async () => {
    const dir = await tempFolder('kettu-agy-unified-isolated-')
    const geminiDir = path.join(dir, '.gemini')
    const first = new FakeChild()
    const second = new FakeChild()
    const spawned: Array<{
      args: readonly string[]
      env: Record<string, string | undefined>
    }> = []

    const manager = new AntigravityLoginManager()
    const startPromise = manager.start({
      agentId: 'antigravity~work',
      program: 'agy',
      geminiDir,
      env: { HOME: '/Users/real', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
      platform: 'darwin',
      spawnFn: ((_command: string, args: readonly string[], opts?: { env?: NodeJS.ProcessEnv }) => {
        spawned.push({ args, env: { ...(opts?.env ?? {}) } })
        return (spawned.length === 1 ? first : second) as unknown as ChildProcess
      }) as unknown as typeof spawn,
    })

    await new Promise((r) => setTimeout(r, 20))
    first.stderr.write("unified Google session is active; run 'agy login' to sign in again\n")
    first.emit('close', 1)

    await new Promise((r) => setTimeout(r, 20))
    expect(spawned).toHaveLength(2)
    expect(spawned[1]?.args).toEqual(['login', '--no-browser'])
    expect(spawned[1]?.env.HOME).toBe(dir)
    expect(spawned[1]?.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')

    const oauthUrl = 'https://accounts.google.com/o/oauth2/auth?client_id=iso'
    second.stdout.write(`${oauthUrl}\n`)
    await expect(startPromise).resolves.toEqual({ url: oauthUrl })
    manager.cancel('antigravity~work')
  })

  it('returns an actionable message when unified-session fallback `agy login --no-browser` also exits early', async () => {
    const first = new FakeChild()
    const second = new FakeChild()
    let calls = 0

    const manager = new AntigravityLoginManager()
    const startPromise = manager.start({
      agentId: 'antigravity',
      program: 'agy',
      geminiDir: null,
      env: {},
      platform: 'win32',
      spawnFn: (() => {
        calls++
        return (calls === 1 ? first : second) as unknown as ChildProcess
      }) as unknown as typeof spawn,
    })

    await new Promise((r) => setTimeout(r, 20))
    first.stderr.write("unified Google session is active; run 'agy login' to sign in again\n")
    first.emit('close', 1)

    await new Promise((r) => setTimeout(r, 20))
    second.stderr.write('unknown flag: --no-browser\n')
    second.emit('close', 2)

    await expect(startPromise).rejects.toThrow(
      /unified Google session.*agy login --no-browser.*unknown flag: --no-browser.*agy login/i,
    )
  })

  it('does not spawn the unified-session fallback if cancelled while `agy acp --login` is exiting', async () => {
    const first = new FakeChild()
    let calls = 0

    const manager = new AntigravityLoginManager()
    const startPromise = manager.start({
      agentId: 'antigravity',
      program: 'agy',
      geminiDir: null,
      env: {},
      platform: 'darwin',
      spawnFn: (() => {
        calls++
        return first as unknown as ChildProcess
      }) as unknown as typeof spawn,
    })

    await new Promise((r) => setTimeout(r, 20))
    manager.cancel('antigravity')
    first.stderr.write("unified Google session is active; run 'agy login' to sign in again\n")
    first.emit('close', 1)

    await expect(startPromise).rejects.toThrow(/cancelled/i)
    await new Promise((r) => setTimeout(r, 20))
    expect(calls).toBe(1)
  })
})
