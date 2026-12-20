import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { vendorSpawnSpec } from './common'
import { readQoderCliStatus, readQoderStatus, readQoderUsage } from './qoder'

const NOW = Date.UTC(2026, 11, 20, 0, 0, 0)
const dirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-qoder-test-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

class FakeStdioChild extends EventEmitter {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  pid: number | undefined = 5150
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  killed = false

  kill(): boolean {
    this.killed = true
    if (this.exitCode === null) this.exitCode = 0
    return true
  }
}

function frameContentLength(payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  return Buffer.concat([Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii'), body])
}

function attachNdjsonUsageServer(child: FakeStdioChild, usageResponse: unknown): void {
  let buffer = ''
  child.stdin.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
      const raw = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!raw) continue
      const frame = JSON.parse(raw) as {
        request_id: string
        request: { type: string }
      }
      if (frame.request.type === 'daemon.initialize') {
        child.stdout.write(
          `${JSON.stringify({
            type: 'control_response',
            request_id: frame.request_id,
            response: { subtype: 'success', request_id: frame.request_id, response: { ok: true } },
          })}\n`,
        )
      } else if (frame.request.type === 'daemon.get_usage_info') {
        child.stdout.write(
          `${JSON.stringify({
            type: 'control_response',
            request_id: frame.request_id,
            response: {
              subtype: 'success',
              request_id: frame.request_id,
              response: usageResponse,
            },
          })}\n`,
        )
      }
    }
  })
}

function attachLegacyRpcUsageServer(child: FakeStdioChild, usageResponse: unknown): void {
  let buffer = Buffer.alloc(0)
  child.stdin.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    while (true) {
      const boundary = buffer.indexOf('\r\n\r\n')
      if (boundary < 0) return
      const header = buffer.subarray(0, boundary).toString('ascii')
      const length = Number(/content-length:\s*(\d+)/i.exec(header)?.[1])
      if (!Number.isFinite(length) || buffer.length < boundary + 4 + length) return
      const message = JSON.parse(
        buffer.subarray(boundary + 4, boundary + 4 + length).toString('utf8'),
      ) as { id: number; method: string }
      buffer = buffer.subarray(boundary + 4 + length)
      if (message.method === 'daemon.initialize') {
        child.stdout.write(frameContentLength({ jsonrpc: '2.0', id: message.id, result: {} }))
      } else if (message.method === 'daemon.get_usage_info') {
        child.stdout.write(
          frameContentLength({ jsonrpc: '2.0', id: message.id, result: usageResponse }),
        )
      }
    }
  })
}

describe('vendorSpawnSpec', () => {
  it('quotes Windows .cmd and .bat wrappers into a single shell command line', () => {
    expect(
      vendorSpawnSpec(
        'C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\qodercli.cmd',
        ['status', '-o', 'json'],
        'win32',
      ),
    ).toEqual({
      file: '"C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\qodercli.cmd" status -o json',
      args: [],
      shell: true,
    })

    expect(vendorSpawnSpec('C:\\Tools\\QODERCLICN.BAT', ['--sdk'], 'win32')).toEqual({
      file: 'C:\\Tools\\QODERCLICN.BAT --sdk',
      args: [],
      shell: true,
    })
  })

  it('keeps native Windows executables and POSIX commands direct without a shell', () => {
    expect(vendorSpawnSpec('C:\\Users\\alice\\bin\\qodercli.exe', ['--sdk'], 'win32')).toEqual({
      file: 'C:\\Users\\alice\\bin\\qodercli.exe',
      args: ['--sdk'],
      shell: false,
    })

    expect(vendorSpawnSpec('/usr/local/bin/qodercli.cmd', ['--sdk'], 'darwin')).toEqual({
      file: '/usr/local/bin/qodercli.cmd',
      args: ['--sdk'],
      shell: false,
    })
  })
})

describe('Qoder vendor usage Windows shim spawning and error handling', () => {
  it.each([
    'C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\qodercli.cmd',
    'C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\qoderclicn.cmd',
    'C:\\Tools\\qodercli.BAT',
  ])('spawns %s via shell for v2 NDJSON usage reads on Windows', async (shim) => {
    const calls: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = []
    const children: FakeStdioChild[] = []

    const usage = await readQoderUsage(shim, ['--sdk'], process.env, NOW, 5_000, {
      platform: 'win32',
      spawn: (command, args, options) => {
        calls.push({ command, args, options })
        const child = new FakeStdioChild()
        children.push(child)
        attachNdjsonUsageServer(child, {
          plan: 'pro_plus',
          userQuota: { used: 120, total: 1000, unit: 'credits' },
        })
        return child as unknown as ChildProcess
      },
    })

    expect(usage).toEqual({
      tier: 'Pro Plus',
      limits: [
        {
          window: 'monthly',
          label: 'Monthly',
          usedPercent: 12,
          resetsAt: null,
          state: 'ok',
          observedAt: NOW,
          amount: { used: 120, total: 1000, unit: 'credits' },
        },
      ],
      balances: [],
    })
    expect(calls).toHaveLength(1)
    const expectedPrefix = shim.includes(' ') ? `"${shim}"` : shim
    expect(calls[0]?.command).toBe(`${expectedPrefix} --sdk`)
    expect(calls[0]?.args).toEqual([])
    expect(calls[0]?.options.shell).toBe(true)
    expect(calls[0]?.options.windowsHide).toBe(true)
    expect(children[0]?.killed).toBe(true)
  })

  it('spawns both control v2 and legacy stdio-rpc fallback via shell for Windows .cmd shims', async () => {
    const shim = 'C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\qoderclicn.cmd'
    const calls: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = []

    const usage = await readQoderUsage(shim, ['--sdk'], process.env, NOW, 5_000, {
      platform: 'win32',
      spawn: (command, args, options) => {
        calls.push({ command, args, options })
        const child = new FakeStdioChild()
        if (calls.length === 1) {
          child.stdin.on('data', () => {
            child.stdout.write(
              `${JSON.stringify({
                type: 'control_response',
                request_id: '1',
                response: {
                  subtype: 'error',
                  request_id: '1',
                  code: 'PROTOCOL_VERSION_UNSUPPORTED',
                  error: 'unsupported version',
                },
              })}\n`,
            )
          })
        } else {
          attachLegacyRpcUsageServer(child, {
            plan: 'pro',
            userQuota: { used: 50, total: 500, unit: 'credits' },
          })
        }
        return child as unknown as ChildProcess
      },
    })

    expect(usage?.tier).toBe('Pro')
    expect(usage?.limits[0]?.amount).toEqual({ used: 50, total: 500, unit: 'credits' })
    expect(calls).toHaveLength(2)
    for (const call of calls) {
      expect(call.command).toBe(`"${shim}" --sdk`)
      expect(call.args).toEqual([])
      expect(call.options.shell).toBe(true)
      expect(call.options.windowsHide).toBe(true)
    }
  })

  it('spawns default status command via shell for Windows .cmd shims and parses JSON status', async () => {
    const shim = 'C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\qodercli.cmd'
    const calls: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = []

    const snapshot = await readQoderCliStatus(shim, [], process.env, 5_000, undefined, {
      platform: 'win32',
      spawn: (command, args, options) => {
        calls.push({ command, args, options })
        const child = new FakeStdioChild()
        queueMicrotask(() => {
          child.stdout.write(
            JSON.stringify({
              logged_in: true,
              email: 'dev@example.com',
              plan: 'pro',
            }),
          )
          child.exitCode = 0
          child.emit('close', 0)
        })
        return child as unknown as ChildProcess
      },
    })

    expect(snapshot).toEqual({
      loggedIn: true,
      account: { kind: 'account', label: 'Pro', email: 'dev@example.com' },
      tier: 'Pro',
      username: null,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.command).toBe(`"${shim}" status -o json`)
    expect(calls[0]?.args).toEqual([])
    expect(calls[0]?.options.shell).toBe(true)
    expect(calls[0]?.options.windowsHide).toBe(true)
  })

  it('captures synchronous EINVAL throws without crashing or triggering legacy fallback', async () => {
    let usageSpawnCalls = 0
    const usageError = await readQoderUsage(
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\qodercli.cmd',
      ['--sdk'],
      process.env,
      NOW,
      5_000,
      {
        platform: 'win32',
        spawn: () => {
          usageSpawnCalls += 1
          throw Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' })
        },
      },
    ).catch((caught: unknown) => caught)

    expect(usageSpawnCalls).toBe(1)
    expect(usageError).toBeInstanceOf(Error)
    expect((usageError as NodeJS.ErrnoException).code).toBe('EINVAL')

    const status = await readQoderCliStatus(
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\qodercli.cmd',
      [],
      process.env,
      5_000,
      undefined,
      {
        platform: 'win32',
        spawn: () => {
          throw Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' })
        },
      },
    )
    expect(status).toBeNull()
  })

  it('captures synchronous EINVAL throws in legacy stdio-rpc fallback cleanly', async () => {
    let calls = 0
    const error = await readQoderUsage(
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\qodercli.cmd',
      ['--sdk'],
      process.env,
      NOW,
      5_000,
      {
        platform: 'win32',
        spawn: () => {
          calls += 1
          if (calls === 1) {
            const child = new FakeStdioChild()
            queueMicrotask(() => {
              child.exitCode = 1
              child.emit('close', 1)
            })
            return child as unknown as ChildProcess
          }
          throw Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' })
        },
      },
    ).catch((caught: unknown) => caught)

    expect(calls).toBe(2)
    expect(error).toBeInstanceOf(Error)
    expect((error as NodeJS.ErrnoException).code).toBe('EINVAL')
  })

  it('preserves confirmed account in readQoderStatus when usage spawn throws EINVAL synchronously', async () => {
    const result = await readQoderStatus(
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\qoderclicn.cmd',
      [],
      process.env,
      NOW,
      {
        platform: 'win32',
        runStatus: async () => ({
          code: 0,
          stdout: JSON.stringify({ logged_in: true, email: 'cn@example.com', plan: 'pro' }),
          stderr: '',
        }),
        spawn: () => {
          throw Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' })
        },
      },
    )

    expect(result).toEqual({
      account: { kind: 'account', label: 'Pro', email: 'cn@example.com' },
      usage: null,
      signedOut: false,
      quotaError: 'spawn EINVAL',
    })
  })

  it('reads status and usage end-to-end from a real child process on the host OS', async () => {
    const dir = await makeTempDir()
    const fakeCli = path.join(dir, 'fake-qoder.cjs')
    await writeFile(
      fakeCli,
      [
        'const args = process.argv.slice(2)',
        "if (args[0] === 'status') {",
        "  process.stdout.write(JSON.stringify({ logged_in: true, email: 'real@example.com', plan: 'pro' }))",
        '  process.exit(0)',
        '}',
        "let buf = ''",
        "process.stdin.setEncoding('utf8')",
        "process.stdin.on('data', (chunk) => {",
        '  buf += chunk',
        "  for (let i = buf.indexOf('\\n'); i >= 0; i = buf.indexOf('\\n')) {",
        '    const line = buf.slice(0, i).trim()',
        '    buf = buf.slice(i + 1)',
        '    if (!line) continue',
        '    const frame = JSON.parse(line)',
        "    if (frame.request.type === 'daemon.initialize') {",
        "      process.stdout.write(JSON.stringify({ type: 'control_response', request_id: frame.request_id, response: { subtype: 'success', request_id: frame.request_id, response: { ok: true } } }) + '\\n')",
        "    } else if (frame.request.type === 'daemon.get_usage_info') {",
        "      process.stdout.write(JSON.stringify({ type: 'control_response', request_id: frame.request_id, response: { subtype: 'success', request_id: frame.request_id, response: { plan: 'pro', userQuota: { used: 25, total: 100, unit: 'credits' } } } }) + '\\n')",
        '    }',
        '  }',
        '})',
        '',
      ].join('\n'),
      'utf8',
    )

    const result = await readQoderStatus(process.execPath, [fakeCli], process.env, NOW, {
      timeoutMs: 5_000,
    })

    expect(result).toEqual({
      account: { kind: 'account', label: 'Pro', email: 'real@example.com' },
      usage: {
        tier: 'Pro',
        account: { kind: 'account', label: 'Pro', email: 'real@example.com' },
        limits: [
          {
            window: 'monthly',
            label: 'Monthly',
            usedPercent: 25,
            resetsAt: null,
            state: 'ok',
            observedAt: NOW,
            amount: { used: 25, total: 100, unit: 'credits' },
          },
        ],
        balances: [],
      },
      signedOut: false,
      quotaError: null,
    })
  })
})
