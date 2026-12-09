// Daemon `kettu hosts` CLI 参数解析、格式化输出与控制套接字配对交互单元测试。

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DiscoveredHosts } from '@shared/remote/discovery'
import type { HostStatus as RemoteHostStatus } from '@shared/remote/hosts'
import { pairingLink } from '@shared/remote/pairing'
import { parseCommand } from './args'
import {
  callControl,
  connectControl,
  serveControl,
  type ControlConnection,
  type ControlHandlers,
} from './control'
import {
  addHostSsh,
  discoveredHostsReport,
  hostsReport,
  pairHostDiscovered,
  pairHostLink,
} from './host-cli'

const HOST_ID = '0123456789abcdef0123456789abcdef'
const RELAY_ID = 'abcdefghijklmnopqrstuvwxyz'

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

function validLink(): string {
  return pairingLink({
    version: 1,
    hostKey: new Uint8Array(32).fill(3),
    secret: new Uint8Array(32).fill(9),
    addresses: [{ host: '127.0.0.1', port: 4567 }],
  })
}

function sampleHost(overrides: Partial<RemoteHostStatus> = {}): RemoteHostStatus {
  return {
    id: HOST_ID,
    publicKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    name: 'Studio',
    platform: 'darwin',
    version: '0.1.42',
    addresses: [{ host: '192.168.1.10', port: 4567 }],
    deviceName: 'build-box',
    addedAt: 1_700_000_000_000,
    lastOnlineAt: 1_700_000_000_000,
    removed: false,
    connection: { state: 'online', relay: 'https://relay.kettu.sh', region: 'us-west' },
    ...overrides,
  }
}

describe('kettu hosts 参数解析', () => {
  it('正确解析列表、发现、链接配对、同账号配对（含 --reverse）、SSH 与移除命令', () => {
    const link = validLink()
    expect(parseCommand(['hosts'])).toEqual({ kind: 'hosts' })
    expect(parseCommand(['hosts', 'discover'])).toEqual({ kind: 'hosts-discover' })
    expect(parseCommand(['hosts', 'add', link])).toEqual({ kind: 'hosts-add', link })
    expect(parseCommand(['hosts', 'add', 'k7m9p4x2'])).toEqual({
      kind: 'hosts-add-code',
      code: 'K7M9-P4X2',
    })
    expect(parseCommand(['hosts', 'pair', RELAY_ID])).toEqual({
      kind: 'hosts-pair',
      relayId: RELAY_ID,
      reverse: false,
    })
    expect(parseCommand(['hosts', 'pair', RELAY_ID, '--reverse'])).toEqual({
      kind: 'hosts-pair',
      relayId: RELAY_ID,
      reverse: true,
    })
    expect(
      parseCommand(['hosts', 'ssh', 'dev@10.0.0.5:2222', '-i', '/home/dev/.ssh/id_ed25519']),
    ).toEqual({
      kind: 'hosts-ssh',
      address: { target: 'dev@10.0.0.5', sshPort: 2222, identityFile: '/home/dev/.ssh/id_ed25519' },
    })
    expect(parseCommand(['hosts', 'ssh', 'dev@box', '--port', '2200'])).toEqual({
      kind: 'hosts-ssh',
      address: { target: 'dev@box', sshPort: 2200 },
    })
    expect(parseCommand(['hosts', 'remove', HOST_ID])).toEqual({
      kind: 'hosts-remove',
      id: HOST_ID,
    })
  })

  it('拒绝非法链接、非法 relayId、重复端口和非法选项组合', () => {
    expect(parseCommand(['hosts', 'add', 'not-a-link']).kind).toBe('usage')
    expect(parseCommand(['hosts', 'pair', 'bad-id']).kind).toBe('usage')
    expect(parseCommand(['hosts', 'discover', '--reverse']).kind).toBe('usage')
    expect(parseCommand(['hosts', 'ssh', 'dev@box:2222', '-p', '2200']).kind).toBe('usage')
    expect(parseCommand(['hosts', 'ssh', 'dev@box', '-i', 'relative/key']).kind).toBe('usage')
  })
})

describe('hostsReport 与 discoveredHostsReport', () => {
  it('清晰格式化已配对主机与可发现主机表格及空状态', () => {
    expect(hostsReport([])).toContain('No remote hosts are paired')
    const table = hostsReport([sampleHost()])
    expect(table).toContain('ID')
    expect(table).toContain('Studio')
    expect(table).toContain('online')
    expect(table).toContain('relay (us-west)')

    expect(discoveredHostsReport({ state: 'signed_out' })).toContain('kettu login')
    expect(discoveredHostsReport({ state: 'unavailable' })).toContain('Could not reach')
    const discovered: DiscoveredHosts = {
      state: 'ok',
      hosts: [
        {
          relayId: RELAY_ID,
          publicKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
          name: 'MacBook',
          platform: 'darwin',
          kind: 'desktop',
        },
      ],
    }
    const foundText = discoveredHostsReport(discovered)
    expect(foundText).toContain('RELAY ID')
    expect(foundText).toContain('MacBook')
    expect(foundText).toContain('--reverse')

    const ownText = discoveredHostsReport({
      state: 'ok',
      hosts: [
        {
          relayId: RELAY_ID,
          publicKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
          name: 'HomeNAS',
          platform: 'linux',
          ownRelay: 'https://relay.example.com',
        },
      ],
    })
    expect(ownText).toContain('RELAY')
    expect(ownText).toContain('https://relay.example.com')
  })
})

describe('control socket 出向主机管理端到端交互', () => {
  async function startControl(
    overrides: Partial<ControlHandlers>,
  ): Promise<{ socketPath: string }> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-hosts-cli-'))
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
      'direct.add': stub,
      'direct.remove': stub,
      'direct.web': stub,
      'terminal.get': stub,
      'terminal.set': stub,
      'relay.get': stub,
      'relay.use': stub,
      'relay.set': stub,
      'ssh.setup': stub,
      'report.build': stub,
      'verbose.set': stub,
      'account.reload': stub,
      'hosts.list': async () => [sampleHost()],
      'hosts.discover': async () => ({ state: 'ok', hosts: [] }),
      'hosts.pair': stub,
      'hosts.pairDiscovered': stub,
      'hosts.addSsh': stub,
      'hosts.pairMatch': async () => null,
      'hosts.remove': async () => null,
      'mcp.external.get': stub,
      'mcp.external.set': stub,
      'mcp.external.rotateToken': stub,
      ...overrides,
    }
    const server = await serveControl(socketPath, handlers, () => {})
    cleanups.push(async () => {
      await server.close()
      await rm(dir, { recursive: true, force: true })
    })
    return { socketPath }
  }

  it('通过控制套接字完成 hosts.pairDiscovered 与 --reverse 核对码确认并返回双向成功提示', async () => {
    let pairConn: ControlConnection | null = null
    const matchedCalls: { pairId: number; match: boolean; reverse?: boolean }[] = []
    const { socketPath } = await startControl({
      'hosts.pairDiscovered': async (_, conn) => {
        pairConn = conn
        queueMicrotask(() => {
          conn.notify({ type: 'host-pairing', pairId: 7, pairing: { state: 'connecting' } })
          conn.notify({
            type: 'host-pairing',
            pairId: 7,
            pairing: { state: 'compare', code: '482910', matched: false },
          })
        })
        return { pairId: 7 }
      },
      'hosts.pairMatch': async (params) => {
        matchedCalls.push(params)
        pairConn?.notify({
          type: 'host-pairing',
          pairId: params.pairId,
          pairing: { state: 'added', host: sampleHost(), reverse: 'added' },
        })
        return null
      },
    })

    const client = await connectControl(socketPath)
    const output: string[] = []
    const exitCode = await pairHostDiscovered(
      client,
      RELAY_ID,
      true,
      {
        write: (text) => output.push(text),
        ask: async () => 'y',
      },
      new AbortController().signal,
    )
    expect(exitCode).toBe(0)
    expect(matchedCalls).toEqual([{ pairId: 7, match: true, reverse: true }])
    const text = output.join('')
    expect(text).toContain('482 910')
    expect(text).toContain('Added Studio')
    expect(text).toContain('Reverse pairing succeeded')
  })

  it('通过控制套接字完成配对链接添加、SSH 添加步骤展示及 hosts.remove 校验', async () => {
    const removed: string[] = []
    const { socketPath } = await startControl({
      'hosts.pair': async (_, conn) => {
        queueMicrotask(() => {
          conn.notify({
            type: 'host-pairing',
            pairId: 1,
            pairing: { state: 'confirm', code: '112233' },
          })
          conn.notify({
            type: 'host-pairing',
            pairId: 1,
            pairing: { state: 'added', host: sampleHost() },
          })
        })
        return { pairId: 1 }
      },
      'hosts.addSsh': async (_, conn) => {
        queueMicrotask(() => {
          conn.notify({
            type: 'host-pairing',
            pairId: 2,
            pairing: { state: 'ssh', step: 'connecting' },
          })
          conn.notify({
            type: 'host-pairing',
            pairId: 2,
            pairing: {
              state: 'failed',
              reason: 'ssh_auth',
              detail: 'Permission denied (publickey)',
            },
          })
        })
        return { pairId: 2 }
      },
      'hosts.remove': async ({ id }) => {
        removed.push(id)
        return null
      },
    })

    // 1. 配对链接成功
    const out1: string[] = []
    const code1 = await pairHostLink(
      await connectControl(socketPath),
      validLink(),
      { write: (t) => out1.push(t), ask: async () => null },
      new AbortController().signal,
    )
    expect(code1).toBe(0)
    expect(out1.join('')).toContain('112 233')
    expect(out1.join('')).toContain('Added Studio')

    // 2. SSH 添加失败返回非零退出码并附 detail
    const out2: string[] = []
    const code2 = await addHostSsh(
      await connectControl(socketPath),
      { target: 'dev@box' },
      { write: (t) => out2.push(t), ask: async () => null },
      new AbortController().signal,
    )
    expect(code2).toBe(1)
    expect(out2.join('')).toContain('Connecting over SSH')
    expect(out2.join('')).toContain('Permission denied (publickey)')

    // 3. hosts.remove 校验合法性与透传
    await expect(callControl(socketPath, 'hosts.remove', { id: 'bad' })).rejects.toThrow(
      '32 hexadecimal digits',
    )
    await callControl(socketPath, 'hosts.remove', { id: HOST_ID })
    expect(removed).toEqual([HOST_ID])

    // 4. hosts.list 正常返回
    const listed = await callControl(socketPath, 'hosts.list', undefined)
    expect(listed).toHaveLength(1)
    await vi.waitFor(() => expect(listed[0]?.id).toBe(HOST_ID))
  })
})
