import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GATEWAY_KEY_PREFIX, type HostToGatewayMessage } from '@shared/gateway'
import { GatewayKeyStore, hashGatewayKey } from './keys'
import { encodeControlMessage, parseGatewayMessage } from './protocol'
import { GatewaySupervisor, type GatewayHelperProcess } from './supervisor'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-gateway-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

class FakeGatewayProcess implements GatewayHelperProcess {
  readonly sentLines: string[] = []
  readonly sentMessages: HostToGatewayMessage[] = []
  stdinEnded = false
  killedWith: NodeJS.Signals | null = null
  private stdoutListeners: ((chunk: Buffer | string) => void)[] = []
  private stderrListeners: ((text: string) => void)[] = []
  private exitListeners: ((code: number | null, signal: string | null) => void)[] = []
  private pendingStdout: string[] = []
  private exitState: { code: number | null; signal: string | null } | null = null

  write(line: string): void {
    this.sentLines.push(line)
    this.sentMessages.push(JSON.parse(line.trim()) as HostToGatewayMessage)
  }

  endStdin(): void {
    this.stdinEnded = true
    queueMicrotask(() => this.emitExit(0))
  }

  onStdout(listener: (chunk: Buffer | string) => void): void {
    this.stdoutListeners.push(listener)
    for (const chunk of this.pendingStdout.splice(0)) listener(chunk)
  }

  onStderr(listener: (text: string) => void): void {
    this.stderrListeners.push(listener)
  }

  onExit(listener: (code: number | null, signal: string | null) => void): void {
    this.exitListeners.push(listener)
    if (this.exitState) listener(this.exitState.code, this.exitState.signal)
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): void {
    this.killedWith = signal
    this.emitExit(null, signal)
  }

  emitLine(message: Record<string, unknown>): void {
    const chunk = `${JSON.stringify(message)}\n`
    if (this.stdoutListeners.length === 0) {
      this.pendingStdout.push(chunk)
      return
    }
    for (const listener of this.stdoutListeners) listener(chunk)
  }

  emitRawStdout(chunk: string): void {
    if (this.stdoutListeners.length === 0) {
      this.pendingStdout.push(chunk)
      return
    }
    for (const listener of this.stdoutListeners) listener(chunk)
  }

  emitExit(code: number | null, signal: string | null = null): void {
    if (this.exitState) return
    this.exitState = { code, signal }
    for (const listener of this.exitListeners) listener(code, signal)
  }
}

describe('gateway control protocol encoding and parsing', () => {
  it('encodes host -> gateway messages as single newline-delimited JSON lines', () => {
    const configLine = encodeControlMessage({
      type: 'config',
      providers: [
        {
          id: 'deepseek',
          endpoints: { anthropic: 'https://api.deepseek.com/anthropic' },
          key: 'sk-secret-1234',
          auth: 'bearer',
          headers: { 'X-Custom': 'a\nb' },
          local: false,
        },
      ],
    })
    expect(configLine.endsWith('\n')).toBe(true)
    expect(configLine.slice(0, -1)).not.toContain('\n')
    expect(JSON.parse(configLine)).toEqual({
      type: 'config',
      providers: [
        {
          id: 'deepseek',
          endpoints: { anthropic: 'https://api.deepseek.com/anthropic' },
          key: 'sk-secret-1234',
          auth: 'bearer',
          headers: { 'X-Custom': 'a\nb' },
          local: false,
        },
      ],
    })

    const sessionLine = encodeControlMessage({
      type: 'session.add',
      token: 'kgs_tok',
      source: { kind: 'session', agent: 'claude-code', session: 's1', project: '/p' },
      provider: 'deepseek',
    })
    expect(JSON.parse(sessionLine).type).toBe('session.add')
  })

  it('parses valid gateway -> host messages and rejects malformed lines', () => {
    expect(parseGatewayMessage('{"type":"ready","port":7425,"version":"0.1.56"}')).toEqual({
      type: 'ready',
      port: 7425,
      version: '0.1.56',
    })

    expect(
      parseGatewayMessage(
        JSON.stringify({
          type: 'request.end',
          id: 'req-1',
          start: 1700000000000,
          ttft_ms: 420,
          total_ms: 1200,
          source: { kind: 'key', key: 'gw_abc' },
          provider: 'deepseek',
          protocol: 'anthropic',
          model: 'deepseek-chat',
          served_model: 'deepseek-chat',
          status: 200,
          error_kind: null,
          error_text: null,
          response_id: 'msg_123',
          input: 1000,
          output: 250,
          cache_read: 500,
          cache_write: 0,
          reasoning: 0,
          stream: true,
        }),
      ),
    ).toMatchObject({
      type: 'request.end',
      id: 'req-1',
      provider: 'deepseek',
      protocol: 'anthropic',
      response_id: 'msg_123',
      stream: true,
    })

    expect(
      parseGatewayMessage('{"type":"error","code":"port_in_use","message":"address in use"}'),
    ).toEqual({
      type: 'error',
      code: 'port_in_use',
      message: 'address in use',
    })

    expect(parseGatewayMessage('not-json')).toBeNull()
    expect(parseGatewayMessage('{"type":"ready","port":99999,"version":"1"}')).toBeNull()
    expect(parseGatewayMessage('{"type":"unknown"}')).toBeNull()
    expect(parseGatewayMessage('{"type":"request.start","id":"x"}')).toBeNull()
  })
})

describe('GatewayKeyStore hashing, uniqueness, and revocation', () => {
  it('stores only SHA-256 hashes, enforces self-filled uniqueness/length, and omits hashes from client views', async () => {
    const dir = await makeTempDir()
    const store = new GatewayKeyStore({ userDataPath: dir })
    await store.load()

    // Generated key starts with kgw_, is returned once, and never stored in plaintext.
    const generated = await store.create({ name: 'cli-tool', providers: null })
    expect(generated.key.origin).toBe('generated')
    expect(generated.secret).toBeTruthy()
    expect(generated.secret!.startsWith(GATEWAY_KEY_PREFIX)).toBe(true)
    expect(generated.secret!.length).toBeGreaterThanOrEqual(24)

    // Self-filled key: >= 16 chars, not returned, unique by hash.
    const customSecret = 'my-existing-script-key-2026'
    const selfFilled = await store.create({
      name: 'nightly-eval',
      providers: ['openrouter'],
      monthlyCap: { amount: 30, currency: 'USD' },
      secret: customSecret,
    })
    expect(selfFilled.key.origin).toBe('self_filled')
    expect(selfFilled.secret).toBeNull()

    // Duplicate secret is rejected.
    await expect(
      store.create({ name: 'dup', providers: null, secret: customSecret }),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    // Too short secret is rejected.
    await expect(
      store.create({ name: 'short', providers: null, secret: 'too-short-123' }),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    // Managed terminal keys cannot be self-filled.
    await expect(
      store.create({
        name: 'terminal',
        providers: null,
        secret: 'another-valid-secret-key-999',
        managedForAgentId: 'claude-code',
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    // Public listing never includes raw secrets or hashes.
    const listed = store.listPublic()
    expect(listed).toHaveLength(2)
    const serializedPublic = JSON.stringify(listed)
    expect(serializedPublic).not.toContain(generated.secret!)
    expect(serializedPublic).not.toContain(customSecret)
    expect(serializedPublic).not.toContain(hashGatewayKey(generated.secret!))
    expect(serializedPublic).not.toContain(hashGatewayKey(customSecret))

    // Disk file stores only SHA-256 hashes with owner-only permissions.
    const file = path.join(dir, 'state', 'gateway-keys.json')
    const rawFile = await readFile(file, 'utf8')
    expect(rawFile).not.toContain(generated.secret!)
    expect(rawFile).not.toContain(customSecret)
    expect(rawFile).toContain(hashGatewayKey(generated.secret!))
    expect(rawFile).toContain(hashGatewayKey(customSecret))
    if (process.platform !== 'win32') {
      const mode = (await stat(file)).mode & 0o777
      expect(mode).toBe(0o600)
    }

    // Revocation removes the key immediately from public list and control keys.
    const revoked = await store.revoke(selfFilled.key.id)
    expect(revoked?.id).toBe(selfFilled.key.id)
    expect(store.listPublic().map((k) => k.id)).toEqual([generated.key.id])
    expect(store.toControlKeys().map((k) => k.id)).toEqual([generated.key.id])
  })
})

describe('GatewaySupervisor lifecycle, session tokens, restarts, and port retry', () => {
  it('pushes providers, keys, and session tokens on ready and handles revocation and live requests', async () => {
    const dir = await makeTempDir()
    const spawned: { port: number; proc: FakeGatewayProcess }[] = []

    const supervisor = new GatewaySupervisor({
      userDataPath: dir,
      helperPath: null,
      defaultPort: 7425,
      restartDelaysMs: [0, 0],
      getControlProviders: () => [
        {
          id: 'deepseek',
          endpoints: { anthropic: 'https://api.deepseek.com/anthropic' },
          key: 'sk-ds-secret-1234',
          auth: 'bearer',
          headers: {},
          local: false,
        },
      ],
      spawnHelper: async (port) => {
        const proc = new FakeGatewayProcess()
        spawned.push({ port, proc })
        queueMicrotask(() => proc.emitLine({ type: 'ready', port, version: '0.1.56' }))
        return proc
      },
    })
    await supervisor.load()

    const createdKey = await supervisor.createKey({ name: 'eval', providers: ['deepseek'] })
    const status = await supervisor.ensureRunning()
    expect(status.state).toBe('running')
    expect(status.port).toBe(7425)
    expect(status.url).toBe('http://127.0.0.1:7425')
    expect(spawned).toHaveLength(1)

    const proc = spawned[0]!.proc
    expect(proc.sentMessages.some((m) => m.type === 'config' && m.providers.length === 1)).toBe(
      true,
    )
    expect(proc.sentMessages.some((m) => m.type === 'keys' && m.keys.length === 1)).toBe(true)

    // Session token add and remove.
    const token = supervisor.issueSessionToken({
      agent: 'claude-code',
      session: 'sess-1',
      project: '/repo',
      provider: 'deepseek',
    })
    expect(proc.sentMessages.at(-1)).toEqual({
      type: 'session.add',
      token,
      source: { kind: 'session', agent: 'claude-code', session: 'sess-1', project: '/repo' },
      provider: 'deepseek',
    })
    supervisor.revokeSessionToken(token)
    expect(proc.sentMessages.at(-1)).toEqual({ type: 'session.remove', token })

    // Live request start/end updates active requests and key lastUsedAt.
    const ends: string[] = []
    supervisor.onRequestEnd((record) => ends.push(record.id))
    proc.emitLine({
      type: 'request.start',
      id: 'req-42',
      start: 1700000001000,
      source: { kind: 'key', key: createdKey.key.id },
      provider: 'deepseek',
      model: 'deepseek-chat',
    })
    expect(supervisor.activeRequests()).toHaveLength(1)
    proc.emitLine({
      type: 'request.end',
      id: 'req-42',
      start: 1700000001000,
      ttft_ms: 300,
      total_ms: 900,
      source: { kind: 'key', key: createdKey.key.id },
      provider: 'deepseek',
      protocol: 'anthropic',
      model: 'deepseek-chat',
      served_model: 'deepseek-chat',
      status: 200,
      error_kind: null,
      error_text: null,
      response_id: 'msg_42',
      input: 100,
      output: 50,
      cache_read: 0,
      cache_write: 0,
      reasoning: 0,
    })
    expect(supervisor.activeRequests()).toHaveLength(0)
    expect(ends).toEqual(['req-42'])
    expect(supervisor.listKeys()[0]?.lastUsedAt).toBe(1700000001900)

    // Revoking key immediately pushes updated empty keys list and triggers onKeyRevoked.
    const revokedIds: string[] = []
    supervisor.onKeyRevoked((k) => revokedIds.push(k.id))
    await supervisor.revokeKey(createdKey.key.id)
    expect(revokedIds).toEqual([createdKey.key.id])
    expect(proc.sentMessages.at(-1)).toEqual({ type: 'keys', keys: [] })

    // Graceful shutdown sends shutdown and does not restart.
    await supervisor.stop()
    expect(proc.sentMessages.some((m) => m.type === 'shutdown')).toBe(true)
    expect(proc.stdinEnded).toBe(true)
    expect(supervisor.status().state).toBe('stopped')
    expect(spawned).toHaveLength(1)
  })

  it('retries on the next port after port_in_use without spending crash restarts', async () => {
    const dir = await makeTempDir()
    const attemptedPorts: number[] = []
    const portChanges: { port: number; url: string }[] = []

    const supervisor = new GatewaySupervisor({
      userDataPath: dir,
      helperPath: null,
      defaultPort: 7425,
      restartDelaysMs: [0, 0],
      getControlProviders: () => [],
      spawnHelper: async (port) => {
        attemptedPorts.push(port)
        const proc = new FakeGatewayProcess()
        queueMicrotask(() => {
          if (port === 7425) {
            proc.emitLine({ type: 'error', code: 'port_in_use', message: 'port 7425 in use' })
            proc.emitExit(1)
          } else {
            proc.emitLine({ type: 'ready', port, version: '0.1.56' })
          }
        })
        return proc
      },
    })
    await supervisor.load()
    supervisor.onPortChanged((port, url) => portChanges.push({ port, url }))

    const status = await supervisor.ensureRunning()
    expect(attemptedPorts).toEqual([7425, 7426])
    expect(status.state).toBe('running')
    expect(status.port).toBe(7426)
    expect(status.restarts).toBe(0)
    expect(portChanges).toEqual([{ port: 7426, url: 'http://127.0.0.1:7426' }])
    await supervisor.stop()
  })

  it('restarts at most twice per start, then enters error state until manual retry()', async () => {
    const dir = await makeTempDir()
    let launches = 0
    let shouldSucceed = false

    const supervisor = new GatewaySupervisor({
      userDataPath: dir,
      helperPath: null,
      defaultPort: 7425,
      restartDelaysMs: [0, 0],
      getControlProviders: () => [],
      spawnHelper: async (port) => {
        launches++
        const proc = new FakeGatewayProcess()
        queueMicrotask(() => {
          if (shouldSucceed) {
            proc.emitLine({ type: 'ready', port, version: '0.1.56' })
          } else {
            proc.emitExit(1)
          }
        })
        return proc
      },
    })
    await supervisor.load()

    const failed = await supervisor.ensureRunning()
    // 1 initial start + 2 automatic restarts = 3 total spawns, then stops in error.
    expect(launches).toBe(3)
    expect(failed.state).toBe('error')
    expect(failed.errorCode).toBe('crashed')
    expect(failed.restarts).toBe(2)

    // Manual retry resets restart counter and recovers cleanly.
    shouldSucceed = true
    const recovered = await supervisor.retry()
    expect(launches).toBe(4)
    expect(recovered.state).toBe('running')
    expect(recovered.restarts).toBe(0)
    await supervisor.stop()
  })

  it('reports helper_missing cleanly when the gateway binary is not present', async () => {
    const dir = await makeTempDir()
    const supervisor = new GatewaySupervisor({
      userDataPath: dir,
      helperPath: path.join(dir, 'does-not-exist'),
      getControlProviders: () => [],
    })
    await supervisor.load()
    const status = await supervisor.ensureRunning()
    expect(status.state).toBe('error')
    expect(status.errorCode).toBe('helper_missing')
  })
})
