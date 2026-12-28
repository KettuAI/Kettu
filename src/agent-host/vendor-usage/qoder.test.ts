import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { vendorSpawnSpec } from './common'
import { parseQoderUsage, readQoderCliStatus, readQoderStatus, readQoderUsage } from './qoder'
import { requestBatchOverStdio, StdioRpcError } from './stdio-rpc'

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

const CMD_EXE = process.env.comspec ?? 'cmd.exe'
const cmdArgs = (line: string): string[] => ['/e:on', '/v:off', '/d', '/s', '/c', `"${line}"`]

describe('vendorSpawnSpec', () => {
  it('runs Windows .cmd and .bat wrappers through cmd.exe as one quoted command line', () => {
    expect(
      vendorSpawnSpec(
        'C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\qodercli.cmd',
        ['status', '-o', 'json'],
        'win32',
      ),
    ).toEqual({
      file: CMD_EXE,
      args: cmdArgs('"C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\qodercli.cmd" status -o json'),
      windowsVerbatimArguments: true,
    })

    expect(vendorSpawnSpec('C:\\Tools\\QODERCLICN.BAT', ['--sdk'], 'win32')).toEqual({
      file: CMD_EXE,
      args: cmdArgs('"C:\\Tools\\QODERCLICN.BAT" --sdk'),
      windowsVerbatimArguments: true,
    })
  })

  it('keeps native Windows executables and POSIX commands direct without a shell', () => {
    expect(vendorSpawnSpec('C:\\Users\\alice\\bin\\qodercli.exe', ['--sdk'], 'win32')).toEqual({
      file: 'C:\\Users\\alice\\bin\\qodercli.exe',
      args: ['--sdk'],
      windowsVerbatimArguments: false,
    })

    expect(vendorSpawnSpec('/usr/local/bin/qodercli.cmd', ['--sdk'], 'darwin')).toEqual({
      file: '/usr/local/bin/qodercli.cmd',
      args: ['--sdk'],
      windowsVerbatimArguments: false,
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
    expect(calls[0]?.command).toBe(CMD_EXE)
    expect(calls[0]?.args).toEqual(cmdArgs(`"${shim}" --sdk`))
    expect(calls[0]?.options.windowsVerbatimArguments).toBe(true)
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
      expect(call.command).toBe(CMD_EXE)
      expect(call.args).toEqual(cmdArgs(`"${shim}" --sdk`))
      expect(call.options.windowsVerbatimArguments).toBe(true)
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
    expect(calls[0]?.command).toBe(CMD_EXE)
    expect(calls[0]?.args).toEqual(cmdArgs(`"${shim}" status -o json`))
    expect(calls[0]?.options.windowsVerbatimArguments).toBe(true)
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

describe('parseQoderUsage resource packs, reset timestamps, and fallback semantics (#5793)', () => {
  it('upgrades addOnQuota to resource_pack PlanLimit, reads expiresAt, marks monthly extraUsage, and exposes active dedicatedResourcePackages in balances', () => {
    const expiresAt = Date.UTC(2026, 11, 22, 0, 0, 0)
    const dedicatedExpiresAt = Date.UTC(2026, 11, 17, 23, 58, 59)
    const parsed = parseQoderUsage(
      {
        usage: {
          userType: 'personal_professional',
          totalUsagePercentage: 66,
          expiresAt,
          isQuotaExceeded: false,
          usageType: 'credits',
          userQuota: {
            total: 2000,
            used: 2000,
            remaining: 0,
            percentage: 100,
            unit: 'credits',
          },
          addOnQuota: {
            total: 2400,
            used: 1497,
            remaining: 903,
            percentage: 62,
            unit: 'credits',
          },
          dedicatedResourcePackages: [
            {
              id: 'pkg-active',
              name: 'act-20261201-362',
              total: 1000,
              used: 69,
              remaining: 931,
              percentage: 7,
              unit: 'credits',
              expiresAt: dedicatedExpiresAt,
              available: true,
              status: 'QUOTA_DETAIL_STATUS_ACTIVE',
              displayLabels: [
                {
                  dimension: 'title',
                  value: 'qbot model series',
                  valueI18n: {
                    'en-US': 'Qoder Bot Exclusive Credits',
                    'zh-CN': 'Qoder Bot 专属积分',
                  },
                },
                {
                  dimension: 'description',
                  value: 'qbot model series description',
                },
              ],
            },
            {
              id: 'pkg-inactive',
              name: 'act-inactive',
              total: 500,
              used: 0,
              remaining: 500,
              available: false,
            },
            {
              id: 'pkg-empty',
              name: 'act-empty',
              total: 0,
              used: 0,
              remaining: 0,
              available: true,
            },
          ],
        },
      },
      NOW,
    )

    expect(parsed).toEqual({
      tier: 'Personal Professional',
      limits: [
        {
          window: 'monthly',
          label: 'Monthly',
          usedPercent: 100,
          resetsAt: expiresAt,
          state: 'reached',
          extraUsage: true,
          observedAt: NOW,
          amount: { used: 2000, total: 2000, unit: 'credits' },
        },
        {
          window: 'resource_pack',
          label: 'Resource pack',
          usedPercent: (1497 / 2400) * 100,
          resetsAt: null,
          state: 'ok',
          observedAt: NOW,
          amount: { used: 1497, total: 2400, unit: 'credits' },
        },
      ],
      balances: [
        {
          label: 'Qoder Bot Exclusive Credits',
          amount: 931,
          currency: 'credits',
          expiresAt: dedicatedExpiresAt,
        },
      ],
    })
  })

  it('derives resource_pack total from used + remaining when total is omitted, and falls back to balances only for remaining-only addOnQuota', () => {
    const derived = parseQoderUsage(
      {
        usage: {
          userQuota: { total: 1000, used: 400, remaining: 600, unit: 'credits' },
          addOnQuota: { used: 300, remaining: 700, unit: 'credits' },
        },
      },
      NOW,
    )
    expect(derived?.limits).toEqual([
      expect.objectContaining({
        window: 'monthly',
        usedPercent: 40,
        state: 'ok',
      }),
      expect.objectContaining({
        window: 'resource_pack',
        usedPercent: 30,
        state: 'ok',
        amount: { used: 300, total: 1000, unit: 'credits' },
      }),
    ])
    expect(derived?.balances).toEqual([])

    const remainingOnly = parseQoderUsage(
      {
        usage: {
          isQuotaExceeded: false,
          userQuota: { total: 2000, used: 2000, remaining: 0, unit: 'credits' },
          addOnQuota: { remaining: 903 },
        },
      },
      NOW,
    )
    expect(remainingOnly?.limits).toEqual([
      expect.objectContaining({
        window: 'monthly',
        state: 'reached',
        extraUsage: true,
      }),
    ])
    expect(remainingOnly?.balances).toEqual([
      { label: 'Add-on credits', amount: 903, currency: 'credits' },
    ])

    const emptyPack = parseQoderUsage(
      {
        usage: {
          userQuota: { total: 2000, used: 200, remaining: 1800, unit: 'credits' },
          addOnQuota: { total: 0, used: 0, remaining: 0, unit: 'credits' },
        },
      },
      NOW,
    )
    expect(emptyPack?.limits.map((l) => l.window)).toEqual(['monthly'])
    expect(emptyPack?.balances).toEqual([])
  })

  it('handles expiresAt in seconds or milliseconds and ignores <= 0 placeholders', () => {
    const secReset = 1_797_868_800
    const fromSeconds = parseQoderUsage(
      {
        usage: {
          expiresAt: secReset,
          userQuota: { total: 100, used: 10, resetAt: 0 },
        },
      },
      NOW,
    )
    expect(fromSeconds?.limits[0]?.resetsAt).toBe(secReset * 1000)

    const zeroPlaceholder = parseQoderUsage(
      {
        usage: {
          expiresAt: 0,
          userQuota: { total: 100, used: 10, expires_at: -1 },
        },
      },
      NOW,
    )
    expect(zeroPlaceholder?.limits[0]?.resetsAt).toBeNull()
  })

  it('does not set extraUsage when isQuotaExceeded is true, when packs are exhausted, or when only dedicatedResourcePackages remain', () => {
    const exceeded = parseQoderUsage(
      {
        usage: {
          isQuotaExceeded: true,
          userQuota: { total: 2000, used: 2000, remaining: 0 },
          addOnQuota: { total: 2400, used: 1497, remaining: 903 },
        },
      },
      NOW,
    )
    expect(exceeded?.limits[0]?.extraUsage).toBeUndefined()

    const bothExhausted = parseQoderUsage(
      {
        usage: {
          isQuotaExceeded: false,
          userQuota: { total: 2000, used: 2000, remaining: 0 },
          addOnQuota: { total: 2400, used: 2400, remaining: 0 },
        },
      },
      NOW,
    )
    expect(bothExhausted?.limits[0]?.extraUsage).toBeUndefined()
    expect(bothExhausted?.limits[1]).toMatchObject({
      window: 'resource_pack',
      usedPercent: 100,
      state: 'reached',
    })

    const dedicatedOnly = parseQoderUsage(
      {
        usage: {
          isQuotaExceeded: false,
          userQuota: { total: 2000, used: 2000, remaining: 0 },
          dedicatedResourcePackages: [
            {
              id: 'bot-1',
              name: 'qbot',
              total: 1000,
              used: 69,
              remaining: 931,
              available: true,
              displayLabels: [{ dimension: 'title', value: 'Qoder Bot Exclusive' }],
            },
          ],
        },
      },
      NOW,
    )
    expect(dedicatedOnly?.limits[0]?.extraUsage).toBeUndefined()
    expect(dedicatedOnly?.balances).toEqual([
      { label: 'Qoder Bot Exclusive', amount: 931, currency: 'credits' },
    ])
  })

  it('parses orgResourcePackage when available !== false and grants monthly extraUsage fallback', () => {
    const withOrg = parseQoderUsage(
      {
        usage: {
          isQuotaExceeded: false,
          userQuota: { total: 2000, used: 2000, remaining: 0, unit: 'credits' },
          orgResourcePackage: {
            cap: 5000,
            used: 1250,
            remaining: 3750,
            available: true,
            unit: 'credits',
          },
        },
      },
      NOW,
    )
    expect(withOrg?.limits).toEqual([
      expect.objectContaining({
        window: 'monthly',
        state: 'reached',
        extraUsage: true,
      }),
      expect.objectContaining({
        window: 'org_resource_pack',
        label: 'Org resource pack',
        usedPercent: 25,
        state: 'ok',
        amount: { used: 1250, total: 5000, unit: 'credits' },
      }),
    ])
    expect(withOrg?.balances).toEqual([])

    const unavailableOrg = parseQoderUsage(
      {
        usage: {
          isQuotaExceeded: false,
          userQuota: { total: 2000, used: 2000, remaining: 0, unit: 'credits' },
          orgResourcePackage: {
            cap: 5000,
            used: 0,
            remaining: 5000,
            available: false,
            unit: 'credits',
          },
        },
      },
      NOW,
    )
    expect(unavailableOrg?.limits.map((l) => l.window)).toEqual(['monthly'])
    expect(unavailableOrg?.limits[0]?.extraUsage).toBeUndefined()
  })
})

describe('requestBatchOverStdio bounded framing (#12460)', () => {
  it('rejects oversized Content-Length immediately and kills the child before timeout', async () => {
    const child = new FakeStdioChild()
    const started = Date.now()
    const pending = requestBatchOverStdio(
      '/usr/bin/fake-rpc',
      [],
      {},
      [{ method: 'ping' }],
      10_000,
      {
        spawn: () => child as unknown as ChildProcess,
        maxContentLength: 128,
        maxBufferBytes: 1024,
      },
    )

    child.stdout.write('Content-Length: 999999999\r\n\r\n')
    await expect(pending).rejects.toBeInstanceOf(StdioRpcError)
    expect(child.killed).toBe(true)
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('rejects headers exceeding maxHeaderBytes without a delimiter and kills the child', async () => {
    const child = new FakeStdioChild()
    const pending = requestBatchOverStdio(
      '/usr/bin/fake-rpc',
      [],
      {},
      [{ method: 'ping' }],
      10_000,
      {
        spawn: () => child as unknown as ChildProcess,
        maxHeaderBytes: 64,
        maxBufferBytes: 4096,
      },
    )

    // Send 40 + 40 bytes with no \r\n\r\n delimiter: exceeds 64-byte header search window.
    child.stdout.write(Buffer.alloc(40, 0x61))
    child.stdout.write(Buffer.alloc(40, 0x62))
    await expect(pending).rejects.toBeInstanceOf(StdioRpcError)
    expect(child.killed).toBe(true)
  })

  it('rejects stdout buffer overflow immediately and kills the child', async () => {
    const child = new FakeStdioChild()
    const pending = requestBatchOverStdio(
      '/usr/bin/fake-rpc',
      [],
      {},
      [{ method: 'ping' }],
      10_000,
      {
        spawn: () => child as unknown as ChildProcess,
        maxHeaderBytes: 64,
        maxContentLength: 256,
        maxBufferBytes: 128,
      },
    )

    child.stdout.write('Content-Length: 120\r\n\r\n')
    child.stdout.write(Buffer.alloc(200, 0x78))
    await expect(pending).rejects.toBeInstanceOf(StdioRpcError)
    expect(child.killed).toBe(true)
  })

  it('parses split headers, chunked bodies, and back-to-back frames without quadratic Buffer.concat', async () => {
    const child = new FakeStdioChild()
    const payload1 = Buffer.from(
      JSON.stringify({ jsonrpc: '2.0', id: 1, result: { data: 'a'.repeat(32_768) } }),
      'utf8',
    )
    const payload2 = Buffer.from(
      JSON.stringify({ jsonrpc: '2.0', id: 2, result: { ok: true } }),
      'utf8',
    )
    const notification = frameContentLength({ jsonrpc: '2.0', method: 'log', params: {} })
    const secondReply = Buffer.concat([
      Buffer.from(`Content-Length: ${payload2.byteLength}\r\n\r\n`, 'ascii'),
      payload2,
    ])
    const combinedSecond = Buffer.concat([notification, secondReply])

    let copiedBytes = 0
    const origConcat = Buffer.concat
    const spy = vi.spyOn(Buffer, 'concat').mockImplementation((list, totalLength) => {
      const res = origConcat(list, totalLength)
      copiedBytes += res.length
      return res
    })

    try {
      const pending = requestBatchOverStdio(
        '/usr/bin/fake-rpc',
        [],
        {},
        [{ method: 'first' }, { method: 'second' }],
        10_000,
        {
          spawn: () => child as unknown as ChildProcess,
        },
      )

      // Split header across \r\n\r\n boundary and trickle body in 1 KiB chunks.
      child.stdout.write(`Content-Length: ${payload1.byteLength}\r\n`)
      child.stdout.write('\r\n')
      for (let i = 0; i < payload1.byteLength; i += 1024) {
        child.stdout.write(payload1.subarray(i, i + 1024))
      }
      // Send a notification + matching response back-to-back in a single chunk.
      child.stdout.write(combinedSecond)

      const res = await pending
      expect(res.results).toEqual([
        { ok: true, result: { data: 'a'.repeat(32_768) } },
        { ok: true, result: { ok: true } },
      ])
      // O(n) assembly copies each byte at most once (plus tiny header bridge), never quadratic.
      expect(copiedBytes).toBeGreaterThanOrEqual(payload1.byteLength)
      expect(copiedBytes).toBeLessThan(payload1.byteLength * 2)
    } finally {
      spy.mockRestore()
    }
  })
})
