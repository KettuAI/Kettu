// Daemon `kettu pair` 非交互 `-y`/`--yes` 确认、二维码/链接输出及参数解析单元测试。

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PAIRING_VERSION,
  pairingLink,
  parsePairingLink,
  type PairingDevice,
} from '@shared/remote/pairing'
import { PairingCodes } from '../remote-host/pairing'
import { HELP, parseCommand } from './args'
import {
  connectControl,
  serveControl,
  type ControlConnection,
  type ControlHandlers,
} from './control'
import { changePort, directReport } from './direct'
import { browserText, forwardHost, pairDevice, terminalQr } from './pair'
import { terminalQuestions } from './questions'
import { runRequestCommand } from './requests'
import { terminalCommand } from './terminal'

const PIPED = { error: () => {}, stdinIsTTY: false, stdoutIsTTY: false }
const AT_TERMINAL = { error: () => {}, stdinIsTTY: true, stdoutIsTTY: true }

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function samplePairingLink(): string {
  return pairingLink({
    version: PAIRING_VERSION,
    hostKey: new Uint8Array(32).fill(7),
    secret: new Uint8Array(32).fill(5),
    addresses: [{ host: '192.168.1.20', port: 4567 }],
    relay: {
      id: 'aaaaaaaaaaaaaaaaaaaaaaaaaa',
      urls: ['https://relay.kettu.sh'],
    },
  })
}

function sampleDevice(overrides: Partial<PairingDevice> = {}): PairingDevice {
  return {
    name: 'Edge · Mac',
    kind: 'web',
    model: 'Edge',
    platform: 'Mac',
    known: false,
    ...overrides,
  }
}

async function startControl(overrides: Partial<ControlHandlers>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-pair-yes-'))
  const socketPath = path.join(dir, 'control.sock')
  const stub = async () => {
    throw new Error('unexpected call')
  }
  const handlers: ControlHandlers = {
    status: stub,
    'busy.get': stub,
    'host.socket': stub,
    'devices.list': stub,
    'devices.remove': stub,
    'requests.get': stub,
    'requests.subscribe': stub,
    'requests.answer': stub,
    'pair.open': stub,
    'pair.answer': stub,
    'direct.get': stub,
    'direct.port': stub,
    'direct.listen': stub,
    'direct.add': stub,
    'direct.remove': stub,
    'direct.web': stub,
    'web-admin.get': stub,
    'web-admin.set': stub,
    'terminal.get': stub,
    'terminal.set': stub,
    'relay.get': stub,
    'relay.use': stub,
    'relay.add': stub,
    'relay.remove': stub,
    'relay.toggle': stub,
    'relay.order': stub,
    'relay.mode': stub,
    'relay.set': stub,
    'ssh.setup': stub,
    'report.build': stub,
    'verbose.set': stub,
    'perf.set': stub,
    'account.reload': stub,
    'hosts.list': stub,
    'hosts.discover': stub,
    'hosts.pair': stub,
    'hosts.pairDiscovered': stub,
    'hosts.addSsh': stub,
    'hosts.pairMatch': stub,
    'hosts.remove': stub,
    'mcp.external.get': stub,
    'mcp.external.set': stub,
    'mcp.external.rotateToken': stub,
    'agents.cli.get': stub,
    'agents.cli.set': stub,
    'sync.status': stub,
    'sync.init': stub,
    'sync.restore': stub,
    'sync.handoff': stub,
    'sync.now': stub,
    'sync.setEnabled': stub,
    'sync.setDomain': stub,
    'sync.setBackend': stub,
    'sync.setAutoTrustHandoff': stub,
    'sync.setRequireExecutableGate': stub,
    'sync.reset': stub,
    'proxy.get': stub,
    'proxy.set': stub,
    ...overrides,
  }
  const server = await serveControl(socketPath, handlers, () => {})
  cleanups.push(async () => {
    await server.close()
    await rm(dir, { recursive: true, force: true })
  })
  return socketPath
}

describe('kettu pair 与 direct port 的 -y/--yes 参数解析', () => {
  it('正确解析 pair 默认、-y/--yes 及与 --link/--no-qr 的组合', () => {
    expect(parseCommand(['pair'])).toEqual({ kind: 'pair', noQr: false, code: false, yes: false })
    expect(parseCommand(['pair', '-y'])).toEqual({
      kind: 'pair',
      noQr: false,
      code: false,
      yes: true,
    })
    expect(parseCommand(['pair', '--yes'])).toEqual({
      kind: 'pair',
      noQr: false,
      code: false,
      yes: true,
    })
    expect(parseCommand(['pair', '--link', '-y'])).toEqual({
      kind: 'pair',
      noQr: true,
      code: false,
      yes: true,
    })
    expect(parseCommand(['pair', '--no-qr', '--yes'])).toEqual({
      kind: 'pair',
      noQr: true,
      code: false,
      yes: true,
    })
  })

  it('保持原有 direct port 的 -y/--yes 参数解析不变', () => {
    expect(parseCommand(['direct', 'port', '4567'])).toEqual({
      kind: 'direct-port',
      port: 4567,
      yes: false,
    })
    expect(parseCommand(['direct', 'port', '4567', '-y'])).toEqual({
      kind: 'direct-port',
      port: 4567,
      yes: true,
    })
    expect(parseCommand(['direct', 'port', '4567', '--yes'])).toEqual({
      kind: 'direct-port',
      port: 4567,
      yes: true,
    })
  })

  it('拒绝其他命令传入 -y/--yes 以及重复或带值写法，并更新帮助文案', () => {
    expect(parseCommand(['status', '-y'])).toEqual({
      kind: 'usage',
      message:
        "'-y' is only for kettu pair, kettu direct port, kettu restart, kettu update and kettu sync reset",
    })
    expect(parseCommand(['direct', '--yes'])).toEqual({
      kind: 'usage',
      message:
        "'--yes' is only for kettu pair, kettu direct port, kettu restart, kettu update and kettu sync reset",
    })
    expect(parseCommand(['requests', '--watch', '--yes'])).toEqual({
      kind: 'usage',
      message:
        "'--yes' is only for kettu pair, kettu direct port, kettu restart, kettu update and kettu sync reset",
    })
    expect(parseCommand(['pair', '--code'])).toEqual({
      kind: 'pair',
      noQr: false,
      code: true,
      yes: false,
    })
    expect(parseCommand(['status', '--code']).kind).toBe('usage')
    expect(parseCommand(['pair', '--yes=true']).kind).toBe('usage')
    expect(parseCommand(['pair', '-y', '--yes']).kind).toBe('usage')

    expect(HELP).toContain('pair [--link] [--code] [--yes]')
    expect(HELP).toContain('kettu pair:')
    expect(HELP).toContain('kettu direct port:')
  })
})

describe('pairDevice 非交互 --yes 模式与二维码保留', () => {
  it('在无 TTY 下启用 --yes 时完整打印二维码与链接，跳过提问并自动以默认设备名确认', async () => {
    const link = samplePairingLink()
    const device = sampleDevice({ name: '  Edge · Mac  ' })
    let pairConn: ControlConnection | null = null
    const answered: unknown[] = []
    const revoked: string[] = []

    const socketPath = await startControl({
      'pair.open': async (_, conn) => {
        pairConn = conn
        queueMicrotask(() => {
          conn.notify({
            type: 'pairing',
            codeId: 1,
            pairing: { state: 'waiting', link, expiresAt: 300_000 },
          })
        })
        return { codeId: 1 }
      },
      'pair.answer': async (params) => {
        answered.push(params)
        pairConn?.notify({
          type: 'pairing',
          codeId: params.codeId,
          pairing: {
            state: 'added',
            device: {
              id: '0123456789abcdef0123456789abcdef',
              publicKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
              name: params.name,
              kind: device.kind,
              model: device.model,
              platform: device.platform,
              addedAt: 1,
              lastConnectedAt: null,
              account: null,
            },
          },
        })
        return null
      },
    })

    const client = await connectControl(socketPath)
    const written: string[] = []
    const ask = vi.fn(async () => null)

    const running = pairDevice(
      client,
      { ...PIPED, write: (text) => written.push(text), ask },
      new AbortController().signal,
      {
        now: () => 0,
        yes: true,
        createShortCode: async () => 'ABCD-EFGH',
        revokeShortCode: async (code) => {
          revoked.push(code)
        },
      },
    )

    // 等待初始二维码、短码与链接全部输出后再推送设备确认事件。
    await vi.waitFor(() => {
      expect(written.join('')).toContain('Waiting for a device')
    })

    pairConn!.notify({
      type: 'pairing',
      codeId: 1,
      pairing: { state: 'confirm', device, code: '123456' },
    })

    expect(await running).toBe(0)
    expect(ask).not.toHaveBeenCalled()
    expect(answered).toEqual([{ codeId: 1, add: true, name: 'Edge · Mac' }])
    expect(revoked).toEqual(['ABCD-EFGH'])

    const output = written.join('')
    // 非 TTY 环境下依然保留终端二维码、8 位短码与配对链接，且不使用 ANSI 清行刷屏。
    expect(output).toContain(terminalQr(link))
    expect(output).toContain('ABCD-EFGH')
    expect(output).toContain(link)
    expect(output).toContain('Auto-approve is on (--yes)')
    expect(output).not.toContain('\r\x1b[2K')
    // 自动确认日志需包含设备名、识别信息、核对码及自动确认原因。
    expect(output).toContain('Edge · Mac (Web · Edge · macOS) used the code.')
    expect(output).toContain('Verification code: 123 456')
    expect(output).toContain('Auto-approving Edge · Mac (--yes).')
    expect(output).toContain('Added Edge · Mac; it can connect now.')
  })

  it('在 --link --yes（noQr）模式下省略二维码并保留短码、链接与自动确认', async () => {
    const link = samplePairingLink()
    const device = sampleDevice()
    let pairConn: ControlConnection | null = null
    const answered: unknown[] = []

    const socketPath = await startControl({
      'pair.open': async (_, conn) => {
        pairConn = conn
        queueMicrotask(() => {
          conn.notify({
            type: 'pairing',
            codeId: 2,
            pairing: { state: 'waiting', link, expiresAt: 300_000 },
          })
          conn.notify({
            type: 'pairing',
            codeId: 2,
            pairing: { state: 'confirm', device },
          })
        })
        return { codeId: 2 }
      },
      'pair.answer': async (params) => {
        answered.push(params)
        pairConn?.notify({
          type: 'pairing',
          codeId: params.codeId,
          pairing: {
            state: 'added',
            device: {
              id: '0123456789abcdef0123456789abcdef',
              publicKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
              name: params.name,
              kind: device.kind,
              model: device.model,
              platform: device.platform,
              addedAt: 1,
              lastConnectedAt: null,
              account: null,
            },
          },
        })
        return null
      },
    })

    const client = await connectControl(socketPath)
    const written: string[] = []
    const ask = vi.fn(async () => null)

    const code = await pairDevice(
      client,
      { ...PIPED, write: (text) => written.push(text), ask },
      new AbortController().signal,
      { now: () => 0, noQr: true, yes: true },
    )

    expect(code).toBe(0)
    expect(ask).not.toHaveBeenCalled()
    expect(answered).toEqual([{ codeId: 2, add: true, name: 'Edge · Mac' }])
    const output = written.join('')
    expect(output).not.toContain(terminalQr(link))
    expect(output).toContain(link)
    expect(output).toContain('Auto-approving Edge · Mac (--yes).')
  })

  it('在无 TTY 下启用 --yes 时同样自动确认同账号发现请求并打印完整识别日志', async () => {
    const link = samplePairingLink()
    let watcher: ControlConnection | null = null
    const answered: unknown[] = []

    const socketPath = await startControl({
      'pair.open': async (_, conn) => {
        queueMicrotask(() => {
          conn.notify({
            type: 'pairing',
            codeId: 3,
            pairing: { state: 'waiting', link, expiresAt: 300_000 },
          })
        })
        return { codeId: 3 }
      },
      'requests.subscribe': async (_, conn) => {
        watcher = conn
        return null
      },
      'requests.answer': async (params) => {
        answered.push(params)
        watcher?.notify({
          type: 'discovery',
          event: { requestId: params.requestId, request: { state: 'closed', reason: 'added' } },
        })
        return null
      },
    })

    const client = await connectControl(socketPath)
    const written: string[] = []
    const ask = vi.fn(async () => null)

    const running = pairDevice(
      client,
      { ...PIPED, write: (text) => written.push(text), ask },
      new AbortController().signal,
      { now: () => 0, yes: true, watchDiscovery: true, discoverable: true },
    )

    await vi.waitFor(() => {
      expect(watcher).not.toBeNull()
      expect(written.join('')).toContain('Waiting for a device')
    })

    watcher!.notify({
      type: 'discovery',
      event: {
        requestId: 42,
        request: {
          state: 'confirm',
          code: '314159',
          startedAt: 0,
          expiresAt: 120_000,
          deviceConfirmed: true,
          transcript: { hash: 'a', hostNonce: 'b', deviceNonce: 'c' },
          device: {
            name: "Ada's iPhone",
            model: 'iPhone 17 Pro',
            kind: 'ios',
            platform: 'ios',
            known: false,
          },
        },
      },
    })

    expect(await running).toBe(0)
    expect(ask).not.toHaveBeenCalled()
    expect(answered).toEqual([{ requestId: 42, add: true, name: "Ada's iPhone" }])
    const output = written.join('')
    expect(output).toContain(terminalQr(link))
    expect(output).toContain('automatically approve it because --yes is set')
    expect(output).toContain(
      "Ada's iPhone (iOS app · iPhone 17 Pro · iOS) on your Kettu account asks to be added.",
    )
    expect(output).toContain('Verification code: 314 159')
    expect(output).toContain("Auto-approving Ada's iPhone (--yes).")
    expect(output).toContain("Added Ada's iPhone; it can connect now.")
  })

  it('在 --yes 同账号发现等待对端确认时打印等待提示，对端确认后正常退出', async () => {
    const link = samplePairingLink()
    let watcher: ControlConnection | null = null
    const answered: unknown[] = []

    const socketPath = await startControl({
      'pair.open': async (_, conn) => {
        queueMicrotask(() => {
          conn.notify({
            type: 'pairing',
            codeId: 4,
            pairing: { state: 'waiting', link, expiresAt: 300_000 },
          })
        })
        return { codeId: 4 }
      },
      'requests.subscribe': async (_, conn) => {
        watcher = conn
        return null
      },
      'requests.answer': async (params) => {
        answered.push(params)
        return null
      },
    })

    const client = await connectControl(socketPath)
    const written: string[] = []
    const ask = vi.fn(async () => null)

    const running = pairDevice(
      client,
      { ...PIPED, write: (text) => written.push(text), ask },
      new AbortController().signal,
      { now: () => 0, yes: true, watchDiscovery: true, discoverable: true },
    )

    await vi.waitFor(() => expect(watcher).not.toBeNull())
    watcher!.notify({
      type: 'discovery',
      event: {
        requestId: 55,
        request: {
          state: 'confirm',
          code: '778899',
          startedAt: 0,
          expiresAt: 120_000,
          deviceConfirmed: false,
          transcript: { hash: 'a', hostNonce: 'b', deviceNonce: 'c' },
          device: sampleDevice({
            name: 'iPad Pro',
            kind: 'ios',
            model: 'iPad Pro',
            platform: 'ios',
          }),
        },
      },
    })

    await vi.waitFor(() => {
      expect(written.join('')).toContain('Waiting for iPad Pro to confirm the code')
    })

    watcher!.notify({
      type: 'discovery',
      event: { requestId: 55, request: { state: 'closed', reason: 'added' } },
    })

    expect(await running).toBe(0)
    expect(ask).not.toHaveBeenCalled()
    expect(answered).toEqual([{ requestId: 55, add: true, name: 'iPad Pro' }])
    expect(written.join('')).toContain('Added iPad Pro; it can connect now.')
  })

  it('adds nothing when the input ends before an answer', async () => {
    const link = samplePairingLink()
    const pairAnswered: unknown[] = []
    const discoveryAnswered: unknown[] = []

    // A device that used the code.
    const socket1 = await startControl({
      'pair.open': async (_, conn) => {
        queueMicrotask(() => {
          conn.notify({
            type: 'pairing',
            codeId: 10,
            pairing: { state: 'waiting', link, expiresAt: 300_000 },
          })
          conn.notify({
            type: 'pairing',
            codeId: 10,
            pairing: { state: 'confirm', device: sampleDevice(), code: '654321' },
          })
        })
        return { codeId: 10 }
      },
      'pair.answer': async (params) => {
        pairAnswered.push(params)
        return null
      },
    })

    const out1: string[] = []
    const questions1 = terminalQuestions(Readable.from([]), new PassThrough())
    try {
      const code1 = await pairDevice(
        await connectControl(socket1),
        { ...AT_TERMINAL, write: (text) => out1.push(text), ask: questions1.ask },
        new AbortController().signal,
        { now: () => 0 },
      )
      expect(code1).toBe(1)
    } finally {
      questions1.close()
    }
    expect(pairAnswered).toEqual([])
    expect(out1.join('')).toContain(terminalQr(link))
    expect(out1.join('')).toContain('No answer; the code is void.')

    // A device of the same account.
    let watcher: ControlConnection | null = null
    const socket2 = await startControl({
      'pair.open': async (_, conn) => {
        queueMicrotask(() => {
          conn.notify({
            type: 'pairing',
            codeId: 11,
            pairing: { state: 'waiting', link, expiresAt: 300_000 },
          })
        })
        return { codeId: 11 }
      },
      'requests.subscribe': async (_, conn) => {
        watcher = conn
        return null
      },
      'requests.answer': async (params) => {
        discoveryAnswered.push(params)
        return null
      },
    })

    const out2: string[] = []
    const questions2 = terminalQuestions(Readable.from([]), new PassThrough())
    try {
      const running2 = pairDevice(
        await connectControl(socket2),
        { ...AT_TERMINAL, write: (text) => out2.push(text), ask: questions2.ask },
        new AbortController().signal,
        { now: () => 0, watchDiscovery: true, discoverable: true },
      )
      await vi.waitFor(() => expect(watcher).not.toBeNull())
      watcher!.notify({
        type: 'discovery',
        event: {
          requestId: 99,
          request: {
            state: 'confirm',
            code: '246810',
            startedAt: 0,
            expiresAt: 120_000,
            deviceConfirmed: false,
            transcript: { hash: 'a', hostNonce: 'b', deviceNonce: 'c' },
            device: sampleDevice({
              name: 'Pixel',
              kind: 'android',
              model: 'Pixel 9',
              platform: 'android',
            }),
          },
        },
      })
      expect(await running2).toBe(1)
    } finally {
      questions2.close()
    }
    expect(discoveryAnswered).toEqual([])
    expect(out2.join('')).toContain('No answer; stopped.')
  })
})

describe('changePort 原有 -y/--yes 行为回归保护', () => {
  it('在非交互模式下需要 --yes，显式传入 yes=true 时直接切换直连端口', async () => {
    const portCalls: number[] = []
    const client = {
      call: async (method: string, params: unknown) => {
        if (method === 'direct.get') {
          return { port: 4567, status: { state: 'listening', port: 4567, addresses: [] }, own: [] }
        }
        if (method === 'direct.port') {
          const { port } = params as { port: number }
          portCalls.push(port)
          return { port, status: { state: 'listening', port, addresses: [] }, own: [] }
        }
        throw new Error(`unexpected call ${method}`)
      },
    }

    const errors: string[] = []
    const codeNoYes = await changePort(
      client as never,
      {
        write: () => {},
        error: (msg) => errors.push(msg),
        interactive: false,
        ask: async () => null,
      },
      5555,
      false,
    )
    expect(codeNoYes).toBe(1)
    expect(errors[0]).toContain('--yes')
    expect(portCalls).toEqual([])

    const ask = vi.fn(async () => null)
    const codeWithYes = await changePort(
      client as never,
      {
        write: () => {},
        error: () => {},
        interactive: false,
        ask,
      },
      5555,
      true,
    )
    expect(codeWithYes).toBe(0)
    expect(ask).not.toHaveBeenCalled()
    expect(portCalls).toEqual([5555])
  })
})

describe('runRequestCommand (#4978)', () => {
  it('allows re-running requests add <name> to correct the device name while waiting for confirmation', async () => {
    let added = false
    let addedName: string | undefined
    const answers: { requestId: number; add: boolean; name: string }[] = []

    const socketPath = await startControl({
      'requests.get': async () => ({
        event: {
          requestId: 19,
          request: {
            state: 'confirm',
            code: '654321',
            startedAt: 0,
            expiresAt: 120_000,
            deviceConfirmed: false,
            transcript: { hash: 'a', hostNonce: 'b', deviceNonce: 'c' },
            device: sampleDevice({ name: 'MacBook Air' }),
          },
        },
        added,
        ...(addedName ? { addedName } : {}),
      }),
      'requests.answer': async (params) => {
        answers.push(params)
        if (params.add) {
          added = true
          addedName = params.name
        }
        return null
      },
    })

    const out1: string[] = []
    expect(
      await runRequestCommand(socketPath, { kind: 'requests-add', name: 'WrongName' }, (t) =>
        out1.push(t),
      ),
    ).toBe(0)
    expect(out1.join('')).toContain('WrongName is added once its user confirms the code.')

    const reportOut: string[] = []
    expect(
      await runRequestCommand(
        socketPath,
        { kind: 'requests' },
        (t) => reportOut.push(t),
        () => 1000,
      ),
    ).toBe(0)
    expect(reportOut.join('')).toContain('Added as WrongName, waiting for MacBook Air')
    expect(reportOut.join('')).toContain('kettu requests add <name>')

    // Re-running `kettu requests add` without a name keeps the report and exits 1.
    const noNameOut: string[] = []
    expect(
      await runRequestCommand(
        socketPath,
        { kind: 'requests-add', name: null },
        (t) => noNameOut.push(t),
        () => 1000,
      ),
    ).toBe(1)

    // Re-running `kettu requests add <corrected>` updates the pending name.
    const out2: string[] = []
    expect(
      await runRequestCommand(socketPath, { kind: 'requests-add', name: '  CorrectName  ' }, (t) =>
        out2.push(t),
      ),
    ).toBe(0)
    expect(out2.join('')).toContain(
      'Updated name to CorrectName; waiting for MacBook Air to confirm the code.',
    )
    expect(answers).toEqual([
      { requestId: 19, add: true, name: 'WrongName' },
      { requestId: 19, add: true, name: 'CorrectName' },
    ])
  })
})

describe('kettu pair and the 8-character code', () => {
  const running = async (options: Parameters<typeof pairDevice>[3]) => {
    const link = samplePairingLink()
    const socketPath = await startControl({
      'pair.open': async (_, conn) => {
        queueMicrotask(() => {
          for (let i = 0; i < 2; i++) {
            conn.notify({
              type: 'pairing',
              codeId: 7,
              pairing: { state: 'waiting', link, expiresAt: 300_000 },
            })
          }
        })
        return { codeId: 7 }
      },
    })
    const written: string[] = []
    const stop = new AbortController()
    const done = pairDevice(
      await connectControl(socketPath),
      { ...AT_TERMINAL, write: (text) => written.push(text), ask: async () => null },
      stop.signal,
      { now: () => 0, ...options },
    )
    await vi.waitFor(() => expect(written.join('')).toContain('Waiting for a device'))
    stop.abort()
    expect(await done).toBe(130)
    return { link, output: written.join('') }
  }

  it('makes none without --code, and says how to get one', async () => {
    const { link, output } = await running({ shortCodeOffered: true })
    expect(output).toContain(link)
    expect(output).toContain('kettu pair --code')
    expect(output).toContain('never sent to the website')
    expect(output).not.toContain('Short pairing code')
  })

  it('asks once with --code and revokes the unused code', async () => {
    const createShortCode = vi.fn(async () => 'ABCD-EFGH')
    const revokeShortCode = vi.fn(async () => {})
    await running({ createShortCode, revokeShortCode })
    expect(createShortCode).toHaveBeenCalledTimes(1)
    expect(revokeShortCode.mock.calls).toEqual([['ABCD-EFGH']])
  })
})

describe('kettu pair per-attempt binding and re-prompting', () => {
  it('cancels an open prompt when the code returns to waiting, rejects stale attempts, and re-prompts for the new device', async () => {
    let pairConn: ControlConnection | null = null
    const answered: unknown[] = []
    const pairing = new PairingCodes({
      hostKey: new Uint8Array(32).fill(7),
      addresses: () => [{ host: '192.168.1.20', port: 4567 }],
      send: (codeId, state) => pairConn?.notify({ type: 'pairing', codeId, pairing: state }),
    })

    const socketPath = await startControl({
      'pair.open': async (_, conn) => {
        pairConn = conn
        queueMicrotask(() => pairing.open(1))
        return { codeId: 1 }
      },
      'pair.answer': async (params) => {
        answered.push(params)
        pairing.answer(params.codeId, {
          add: params.add,
          name: params.name,
          attempt: params.attempt ?? '',
        })
        return null
      },
    })

    const written: string[] = []
    const prompts: {
      question: string
      initial?: string
      signal?: AbortSignal
      resolve: (value: string | null) => void
    }[] = []
    const ask = (
      question: string,
      initial?: string,
      signal?: AbortSignal,
    ): Promise<string | null> =>
      new Promise((resolve) => {
        prompts.push({ question, initial, signal, resolve })
      })

    const client = await connectControl(socketPath)
    const done = pairDevice(
      client,
      { ...AT_TERMINAL, write: (text) => written.push(text), ask },
      new AbortController().signal,
      { now: () => 0 },
    )

    await vi.waitFor(() => expect(written.join('')).toContain('Waiting for a device'))

    // First device claims the code and prompts the owner.
    const code = pairing.current()!
    const attempt1 = pairing.claim(code)!
    const firstAsk = pairing.ask(attempt1, sampleDevice({ name: "Owner's iPhone" }), '111222')

    await vi.waitFor(() => expect(prompts).toHaveLength(1))
    expect(prompts[0]!.question).toBe('Add this device? [y/N] ')
    expect(written.join('')).toContain('111 222')
    expect(prompts[0]!.signal?.aborted).toBe(false)

    // First device disconnects before the owner answers; code returns to waiting.
    pairing.release(attempt1)
    expect(await firstAsk).toBeNull()
    await vi.waitFor(() => expect(prompts[0]!.signal?.aborted).toBe(true))

    // Second device claims the same code with a new verification code and attempt id.
    const attempt2 = pairing.claim(code)!
    expect(attempt2.id).not.toBe(attempt1.id)
    const secondAsk = pairing.ask(attempt2, sampleDevice({ name: 'Other Device' }), '999888')

    await vi.waitFor(() => expect(prompts).toHaveLength(2))
    expect(prompts[1]!.question).toBe('Add this device? [y/N] ')
    expect(written.join('')).toContain('999 888')
    expect(written.join('')).toContain('Other Device')

    // A stale answer for attempt1 is rejected by the host, and a late reply to prompt 1 is ignored.
    expect(pairing.answer(1, { add: true, name: "Owner's iPhone", attempt: attempt1.id })).toBe(
      false,
    )
    prompts[0]!.resolve('y')
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(answered).toEqual([])

    // Answering the new prompt sends attempt2 and adds the second device.
    prompts[1]!.resolve('y')
    await vi.waitFor(() => expect(prompts).toHaveLength(3))
    expect(prompts[2]!.question).toBe('Name: ')
    expect(prompts[2]!.initial).toBe('Other Device')
    prompts[2]!.resolve('Approved Device')

    expect(await secondAsk).toEqual({
      add: true,
      name: 'Approved Device',
      attempt: attempt2.id,
    })
    pairing.added(attempt2, {
      id: '0123456789abcdef0123456789abcdef',
      publicKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
      name: 'Approved Device',
      kind: 'web',
      model: 'Edge',
      platform: 'Mac',
      addedAt: 1,
      lastConnectedAt: null,
      account: null,
    })

    expect(await done).toBe(0)
    expect(answered).toEqual([
      { codeId: 1, add: true, name: 'Approved Device', attempt: attempt2.id },
    ])
  })

  it('cancels an open Name prompt on a new confirm without waiting and re-prompts for the new device', async () => {
    const link = samplePairingLink()
    let pairConn: ControlConnection | null = null
    const answered: unknown[] = []

    const socketPath = await startControl({
      'pair.open': async (_, conn) => {
        pairConn = conn
        queueMicrotask(() => {
          conn.notify({
            type: 'pairing',
            codeId: 5,
            pairing: { state: 'waiting', link, expiresAt: 300_000 },
          })
        })
        return { codeId: 5 }
      },
      'pair.answer': async (params) => {
        answered.push(params)
        pairConn?.notify({
          type: 'pairing',
          codeId: params.codeId,
          pairing: {
            state: 'added',
            device: {
              id: '0123456789abcdef0123456789abcdef',
              publicKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
              name: params.name,
              kind: 'web',
              model: 'Edge',
              platform: 'Mac',
              addedAt: 1,
              lastConnectedAt: null,
              account: null,
            },
          },
        })
        return null
      },
    })

    const written: string[] = []
    const prompts: {
      question: string
      signal?: AbortSignal
      resolve: (value: string | null) => void
    }[] = []
    const ask = (
      question: string,
      _initial?: string,
      signal?: AbortSignal,
    ): Promise<string | null> =>
      new Promise((resolve) => {
        prompts.push({ question, signal, resolve })
      })

    const done = pairDevice(
      await connectControl(socketPath),
      { ...AT_TERMINAL, write: (text) => written.push(text), ask },
      new AbortController().signal,
      { now: () => 0 },
    )

    await vi.waitFor(() => expect(written.join('')).toContain('Waiting for a device'))

    pairConn!.notify({
      type: 'pairing',
      codeId: 5,
      pairing: {
        state: 'confirm',
        device: sampleDevice({ name: 'First Device' }),
        code: '111222',
        attempt: 'att_first',
      },
    })
    await vi.waitFor(() => expect(prompts).toHaveLength(1))
    prompts[0]!.resolve('y')
    await vi.waitFor(() => expect(prompts).toHaveLength(2))
    expect(prompts[1]!.question).toBe('Name: ')

    // New confirm arrives directly while waiting on Name: for the first device.
    pairConn!.notify({
      type: 'pairing',
      codeId: 5,
      pairing: {
        state: 'confirm',
        device: sampleDevice({ name: 'Second Device' }),
        code: '999888',
        attempt: 'att_second',
      },
    })
    await vi.waitFor(() => {
      expect(prompts[1]!.signal?.aborted).toBe(true)
      expect(prompts).toHaveLength(3)
    })
    expect(prompts[2]!.question).toBe('Add this device? [y/N] ')
    expect(written.join('')).toContain('999 888')
    expect(written.join('')).toContain('Second Device')

    // Late resolution of the cancelled Name prompt does nothing.
    prompts[1]!.resolve('First Device')
    prompts[2]!.resolve('y')
    await vi.waitFor(() => expect(prompts).toHaveLength(4))
    prompts[3]!.resolve('Second Device')

    expect(await done).toBe(0)
    expect(answered).toEqual([
      { codeId: 5, add: true, name: 'Second Device', attempt: 'att_second' },
    ])
  })

  it('aborts an open TTY terminalQuestions prompt cleanly and ignores stray lines typed between prompts', async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true })
    const output = Object.assign(new PassThrough(), { isTTY: true })
    const questions = terminalQuestions(input, output)
    try {
      const firstAbort = new AbortController()
      const first = questions.ask('Name: ', 'Old Device', firstAbort.signal)
      firstAbort.abort()
      expect(await first).toBeNull()

      // A stray line arriving on a TTY while no prompt is open must not auto-answer the next prompt.
      input.write('y\n')
      await new Promise((resolve) => setTimeout(resolve, 10))

      const secondAbort = new AbortController()
      const second = questions.ask('Add this device? [y/N] ', undefined, secondAbort.signal)
      let resolved = false
      void second.then(() => {
        resolved = true
      })
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(resolved).toBe(false)

      input.write('n\n')
      expect(await second).toBe('n')
    } finally {
      questions.close()
    }
  })

  it('rejects malformed attempt ids on control socket pair.answer', async () => {
    const socketPath = await startControl({
      'pair.answer': async () => null,
    })
    const client = await connectControl(socketPath)
    try {
      await expect(
        client.call('pair.answer', { codeId: 1, add: true, name: 'Phone', attempt: '' }),
      ).rejects.toMatchObject({ code: 'invalid_params' })
      await expect(
        client.call('pair.answer', { codeId: 1, add: true, name: 'Phone', attempt: 'bad id' }),
      ).rejects.toMatchObject({ code: 'invalid_params' })
    } finally {
      client.close()
    }
  })
})

describe('where direct connections listen, on the command line', () => {
  it('reads kettu direct listen', () => {
    expect(parseCommand(['direct', 'listen', 'all'])).toEqual({
      kind: 'direct-listen',
      listen: null,
    })
    expect(parseCommand(['direct', 'listen', 'tailscale0', 'eth0/ipv4', '100.64.0.1'])).toEqual({
      kind: 'direct-listen',
      listen: [
        { interface: 'tailscale0' },
        { interface: 'eth0', family: 'ipv4' },
        { address: '100.64.0.1' },
      ],
    })
    for (const words of [[], ['0.0.0.0'], ['::'], ['all', 'eth0'], ['eth0', 'eth0']]) {
      expect(parseCommand(['direct', 'listen', ...words]).kind).toBe('usage')
    }
  })

  it('forwards SSH to an address that is listened on', () => {
    const at = (on?: string[]) =>
      forwardHost({ state: 'listening', port: 4567, addresses: [], ...(on ? { on } : {}) })
    expect(at()).toBe('localhost')
    expect(at(['100.64.0.1', '127.0.0.1'])).toBe('127.0.0.1')
    expect(at(['fd7a::1', '100.64.0.1'])).toBe('100.64.0.1')
    expect(at(['fd7a::1'])).toBe('[fd7a::1]')
    const text = browserText(
      parsePairingLink(samplePairingLink())!,
      { port: 4567, host: at(['100.64.0.1']), target: 'lin@box' },
      null,
      true,
    )
    expect(text).toContain('ssh -L 4567:100.64.0.1:4567 lin@box')
  })

  it('reports a pick that is not there without offering every address instead', () => {
    const text = directReport({
      port: 4567,
      own: [],
      listen: [{ interface: 'tailscale0' }],
      status: {
        state: 'failed',
        port: 4567,
        reason: 'address_missing',
        unavailable: [{ target: 'tailscale0', reason: 'address_missing' }],
      },
    })
    expect(text).toContain('do not listen')
    expect(text).toContain('Listens only on: tailscale0.')
    expect(text).toContain('tailscale0: not there now')
  })

  it('says it listens on every address, and what the list leaves out, only when none was picked', () => {
    const report = (
      listen: { interface: string }[] | null,
      addresses = [{ host: 'fd8b::2', port: 1 }],
    ) =>
      directReport({
        port: 4567,
        own: [],
        listen,
        status: { state: 'listening', port: 4567, addresses },
      })
    for (const text of [report(null), report(null, [])]) {
      expect(text).toContain('Listens on every address of this computer.')
      expect(text).toContain('Not listed: loopback, link-local, public')
    }
    const picked = report([{ interface: 'eth0' }])
    expect(picked).toContain('Listens only on: eth0.')
    expect(picked).not.toContain('every address')
    expect(picked).not.toContain('Not listed')
  })
})

describe('kettu terminal', () => {
  it('refuses off without calling the daemon, and says how to remove a device', async () => {
    // As a daemon from before the refusal answers.
    const set = vi.fn(async () => ({ allowed: true }))
    const socket = await startControl({ 'terminal.set': set })
    const command = parseCommand(['terminal', 'off'])
    if (command.kind !== 'terminal-set') throw new Error(`read as ${command.kind}`)
    await expect(terminalCommand(socket, command)).rejects.toThrow('kettu devices remove <id>')
    expect(set).not.toHaveBeenCalled()
  })

  it('has the daemon refuse to stop allowing the terminal', async () => {
    const set = vi.fn(async () => ({ allowed: true }))
    const client = await connectControl(await startControl({ 'terminal.set': set }))
    try {
      await expect(client.call('terminal.set', { allowed: false })).rejects.toThrow(
        'nothing was changed',
      )
      expect(set).not.toHaveBeenCalled()
      await expect(client.call('terminal.set', { allowed: true })).resolves.toEqual({
        allowed: true,
      })
    } finally {
      client.close()
    }
  })

  it('says devices may use it and offers no off', async () => {
    const socket = await startControl({ 'terminal.get': async () => ({ allowed: true }) })
    const text = await terminalCommand(socket, { kind: 'terminal' })
    expect(text).toContain('Paired devices may use the terminal')
    expect(text).toContain('kettu devices remove <id>')
    expect(text + HELP).not.toContain('terminal off')
  })
})
