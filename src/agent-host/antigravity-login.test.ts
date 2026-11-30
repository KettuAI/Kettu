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
})
