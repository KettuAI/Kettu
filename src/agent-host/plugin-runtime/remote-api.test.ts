// Tier 2 QuickJS 插件远程数据原语（remote.*）权限拦截与参数校验单测：
// 覆盖 8 个 remote.* 调用的 missingPermission 鉴权拦截、非法参数拦截、256 KiB 消息上限与正常桥接透传。

import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { AgentToPluginHost, PluginHostToAgent } from '@shared/plugin-host'
import type { PluginRemoteAnswer, PluginRemoteCall } from '@shared/plugin-remote'
import type { PortChannel } from '@shared/port-channel'
import { loadEngine, type Engine } from '../../plugin-host/engine'
import { createPluginService } from '../../plugin-host/start'
import { missingPermission } from './call'
import { PluginHostClient } from './client'
import { PLUGIN_FILE_TTL_MS, PluginFiles } from './files'
import { createPluginApi, type PluginApiDeps } from './functions'
import { remoteCalls } from './remote-api'

let engine: Engine

beforeAll(async () => {
  const wasm = createRequire(import.meta.url).resolve('@jitl/quickjs-wasmfile-release-sync/wasm')
  engine = await loadEngine(new Uint8Array(await readFile(wasm)))
})

function pair(): [PortChannel<AgentToPluginHost>, PortChannel<PluginHostToAgent>] {
  const make = <Out>() => {
    let listener: ((data: unknown) => void) | null = null
    const queued: unknown[] = []
    const closers: (() => void)[] = []
    let open = true
    const self = {
      peer: null as { deliver(data: unknown): void; closed(): void } | null,
      deliver: (data: unknown) => (listener ? listener(data) : queued.push(data)),
      send: (message: Out) => {
        if (!open) return
        const copy: unknown = JSON.parse(JSON.stringify(message))
        queueMicrotask(() => self.peer?.deliver(copy))
      },
      onMessage: (next: (data: unknown) => void) => {
        listener = next
        for (const data of queued.splice(0)) next(data)
      },
      onClose: (next: () => void) => closers.push(next),
      close: () => {
        if (!open) return
        open = false
        queueMicrotask(() => self.peer?.closed())
      },
      closed: () => {
        open = false
        for (const closer of closers) closer()
      },
    }
    return self
  }
  const a = make<AgentToPluginHost>()
  const b = make<PluginHostToAgent>()
  a.peer = b
  b.peer = a
  return [a, b]
}

describe('remoteCalls 权限映射与参数校验', () => {
  it('每个 remote.* 调用声明了精确的必需权限并在缺权时被 missingPermission 拦截', () => {
    const calls = remoteCalls()
    const expected: Record<string, string> = {
      'remote.hosts.list': 'remote.hosts',
      'remote.forward.listPorts': 'remote.forward',
      'remote.forward.open': 'remote.forward',
      'remote.forward.close': 'remote.forward',
      'remote.forward.list': 'remote.forward',
      'remote.inbox.status': 'remote.stream',
      'remote.inbox.send': 'remote.stream',
      'remote.stream.send': 'remote.stream',
    }
    expect(Object.keys(calls).sort()).toEqual(Object.keys(expected).sort())
    for (const [name, permission] of Object.entries(expected)) {
      const entry = calls[name]!
      expect(entry.permission).toBe(permission)
      expect(missingPermission(entry.permission, [])).toBe(permission)
      expect(missingPermission(entry.permission, [permission])).toBeNull()
    }
  })

  it('在真实 QuickJS 插件运行时中，缺少对应权限的全部 remote.* 调用均被拦截且不触发宿主桥接', async () => {
    const bridged = vi.fn(async (): Promise<PluginRemoteAnswer> => ({
      ok: true,
      result: null,
    }))
    const scripts = new Map<string, string>()
    let service: ReturnType<typeof createPluginService> | null = null
    const startHost = (): void => {
      const [agentEnd, pluginEnd] = pair()
      service = createPluginService({
        engine,
        readScript: async (file) => scripts.get(file)!,
        log: () => {},
        limits: { callMs: 200, answerMs: 2_000 },
      })
      service.connect(pluginEnd)
      client.attach(agentEnd)
    }
    const files = new PluginFiles()
    const client = new PluginHostClient({
      want: (run) => {
        if (run) queueMicrotask(startHost)
        else service?.stop()
      },
      functions: remoteCalls({ call: bridged }, files),
      log: () => {},
      timings: { startMs: 2_000, idleStopMs: 50, crashWindowMs: 200 },
    })

    scripts.set(
      '/p-no-perm.js',
      `
        exports.tryCall = async ({ name, args }) => {
          try {
            const result = await kettu.call(name, ...(args || []))
            return { ok: true, result }
          } catch (err) {
            return { ok: false, message: String(err && err.message || err) }
          }
        }
      `,
    )
    client.register(
      { id: 'p-no-perm', scriptPath: '/p-no-perm.js', activation: ['tool:tryCall'] },
      [],
    )
    await client.activate('p-no-perm', 'tool:tryCall')

    const validRef = files.put('p-no-perm', new Uint8Array([1, 2, 3]))
    const cases: [string, unknown[], string][] = [
      ['remote.hosts.list', [], 'remote.hosts'],
      ['remote.forward.listPorts', ['host-1'], 'remote.forward'],
      ['remote.forward.open', [{ hostId: 'host-1', remotePort: 3000 }], 'remote.forward'],
      ['remote.forward.close', ['tun-1'], 'remote.forward'],
      ['remote.forward.list', [], 'remote.forward'],
      ['remote.inbox.status', [], 'remote.stream'],
      [
        'remote.inbox.send',
        [{ hostId: 'host-1', handle: validRef.handle, fileName: 'a.txt' }],
        'remote.stream',
      ],
      [
        'remote.stream.send',
        [{ hostId: 'host-1', channel: 'sync', payload: { ok: 1 } }],
        'remote.stream',
      ],
    ]

    for (const [name, args, perm] of cases) {
      const reply = (await client.call('p-no-perm', 'tryCall', [{ name, args }])) as {
        ok: boolean
        message?: string
      }
      expect(reply.ok).toBe(false)
      expect(reply.message).toContain(perm)
    }
    expect(bridged).not.toHaveBeenCalled()
    expect(files.has('p-no-perm', validRef.handle)).toBe(true)
    files.dispose()
    client.stop()
  })

  it('已授权调用严格校验非法参数、拒绝 >256 KiB 消息载荷并正常透传合法调用', async () => {
    const bridged = vi.fn(
      async (_pluginId: string, call: PluginRemoteCall): Promise<PluginRemoteAnswer> => {
        if (call.kind === 'hosts.list') {
          return {
            ok: true,
            result: [{ id: 'h1', name: 'Studio', platform: 'darwin', online: true }],
          }
        }
        if (call.kind === 'forward.open' && call.remotePort === 4000) {
          return {
            ok: false,
            code: 'forbidden',
            message: 'Port forwarding is disabled on target host',
          }
        }
        return { ok: true, result: { accepted: call.kind } }
      },
    )
    const files = new PluginFiles()
    const calls = remoteCalls({ call: bridged }, files)
    const ctx = {
      pluginId: 'p-remote-ok',
      permissions: ['remote.hosts', 'remote.forward', 'remote.stream'],
    }

    // 正常调用透传
    await expect(calls['remote.hosts.list']!.run(ctx, [])).resolves.toEqual([
      { id: 'h1', name: 'Studio', platform: 'darwin', online: true },
    ])
    expect(bridged).toHaveBeenLastCalledWith('p-remote-ok', { kind: 'hosts.list' })

    // 目标拒绝时抛出带 code 与 message 的错误
    await expect(
      calls['remote.forward.open']!.run(ctx, [{ hostId: 'h1', remotePort: 4000 }]),
    ).rejects.toThrow(/forbidden: Port forwarding is disabled/)

    // 参数校验失败不触发桥接
    bridged.mockClear()
    await expect(calls['remote.forward.listPorts']!.run(ctx, [''])).rejects.toThrow(/hostId/)
    await expect(
      calls['remote.forward.open']!.run(ctx, [{ hostId: 'h1', remotePort: 0 }]),
    ).rejects.toThrow(/remotePort/)
    await expect(
      calls['remote.forward.open']!.run(ctx, [
        { hostId: 'h1', remotePort: 3000, localPort: 70000 },
      ]),
    ).rejects.toThrow(/localPort/)
    await expect(calls['remote.forward.close']!.run(ctx, [''])).rejects.toThrow(/tunnelId/)
    await expect(
      calls['remote.inbox.send']!.run(ctx, [
        { hostId: 'h1', filePath: '/etc/passwd', fileName: 'passwd' },
      ]),
    ).rejects.toThrow(/does not accept local file paths/)
    await expect(
      calls['remote.inbox.send']!.run(ctx, [
        { hostId: 'h1', filePath: '~/.ssh/id_ed25519', fileName: 'id_ed25519' },
      ]),
    ).rejects.toThrow(/does not accept local file paths/)
    await expect(
      calls['remote.stream.send']!.run(ctx, [
        { hostId: 'h1', channel: 'bad channel!', payload: 1 },
      ]),
    ).rejects.toThrow(/channel/)
    await expect(
      calls['remote.stream.send']!.run(ctx, [
        { hostId: 'h1', channel: 'sync', payload: { blob: 'x'.repeat(262_145) } },
      ]),
    ).rejects.toThrow(/262144/)
    expect(bridged).not.toHaveBeenCalled()
    files.dispose()
  })

  it('enforces plugin-owned file handles in remote.inbox.send with single consumption and validation before take', async () => {
    let now = 10_000
    const files = new PluginFiles({ now: () => now })
    const bridged = vi.fn(
      async (_pluginId: string, call: PluginRemoteCall): Promise<PluginRemoteAnswer> => {
        // Verify JSON IPC round-trip safety (required by daemon child_process IPC).
        const roundTripped = JSON.parse(JSON.stringify(call)) as PluginRemoteCall
        expect(roundTripped).toEqual(call)
        return {
          ok: true,
          result: {
            transferId: 'tx-1',
            fileName: call.kind === 'inbox.send' ? call.fileName : '',
            sizeBytes:
              call.kind === 'inbox.send' ? Buffer.from(call.dataBase64, 'base64').length : 0,
            sha256: '0'.repeat(64),
            status: 'completed',
          },
        }
      },
    )

    const api = createPluginApi({
      locale: () => 'en',
      colorMode: () => null,
      sessions: {},
      own: {},
      channels: { answer: async () => null },
      files,
      remote: { call: bridged },
    } as unknown as PluginApiDeps)

    const ctxA = { pluginId: 'plugin-a', permissions: ['remote.stream'] }
    const ctxB = { pluginId: 'plugin-b', permissions: ['remote.stream'] }
    const payload = Buffer.from('authorized plugin download bytes', 'utf8')
    const handleA = files.put('plugin-a', payload).handle

    // Invalid parameters, raw filePath, missing permission, and missing bridge must not consume a valid handle.
    await expect(
      api['remote.inbox.send']!.run({ pluginId: 'plugin-a', permissions: [] }, [
        { hostId: 'h1', handle: handleA, fileName: 'ok.txt' },
      ]),
    ).rejects.toThrow(/remote\.stream/)
    await expect(
      api['remote.inbox.send']!.run(ctxA, [
        { hostId: 'h1', filePath: '/etc/passwd', handle: handleA, fileName: 'ok.txt' },
      ]),
    ).rejects.toThrow(/does not accept local file paths/)
    await expect(
      api['remote.inbox.send']!.run(ctxA, [{ hostId: '', handle: handleA, fileName: 'ok.txt' }]),
    ).rejects.toThrow(/hostId/)
    await expect(
      api['remote.inbox.send']!.run(ctxA, [
        { hostId: 'h1', handle: handleA, fileName: '../escape.txt' },
      ]),
    ).rejects.toThrow(/fileName/)
    await expect(
      api['remote.inbox.send']!.run(ctxA, [{ hostId: 'h1', handle: handleA }]),
    ).rejects.toThrow(/fileName/)

    const unbridged = remoteCalls(undefined, files)
    await expect(
      unbridged['remote.inbox.send']!.run(ctxA, [
        { hostId: 'h1', handle: handleA, fileName: 'ok.txt' },
      ]),
    ).rejects.toThrow(/unavailable/)

    // Another plugin cannot read or burn plugin-a's handle.
    await expect(
      api['remote.inbox.send']!.run(ctxB, [
        { hostId: 'h1', handle: handleA, fileName: 'stolen.txt' },
      ]),
    ).rejects.toThrow(/unknown, already used or expired/)

    // Unknown handles and raw paths disguised as handles are rejected with the same opaque error.
    await expect(
      api['remote.inbox.send']!.run(ctxA, [
        { hostId: 'h1', handle: '/etc/passwd', fileName: 'passwd' },
      ]),
    ).rejects.toThrow(/unknown, already used or expired/)
    await expect(
      api['remote.inbox.send']!.run(ctxA, [
        {
          hostId: 'h1',
          handle: 'pf_00000000000000000000000000000000',
          fileName: 'missing.txt',
        },
      ]),
    ).rejects.toThrow(/unknown, already used or expired/)

    expect(bridged).not.toHaveBeenCalled()
    expect(files.has('plugin-a', handleA)).toBe(true)

    // Legitimate call succeeds once and forwards bounded base64 bytes with no filePath.
    await expect(
      api['remote.inbox.send']!.run(ctxA, [
        { hostId: 'h1', handle: handleA, fileName: 'report.txt' },
      ]),
    ).resolves.toMatchObject({
      fileName: 'report.txt',
      sizeBytes: payload.byteLength,
      status: 'completed',
    })

    expect(bridged).toHaveBeenCalledTimes(1)
    const forwardedCall = bridged.mock.calls[0]![1]
    expect(forwardedCall).toEqual({
      kind: 'inbox.send',
      hostId: 'h1',
      fileName: 'report.txt',
      dataBase64: payload.toString('base64'),
    })
    expect('filePath' in forwardedCall).toBe(false)

    // Reusing the consumed handle fails without calling the bridge again.
    await expect(
      api['remote.inbox.send']!.run(ctxA, [
        { hostId: 'h1', handle: handleA, fileName: 'report.txt' },
      ]),
    ).rejects.toThrow(/unknown, already used or expired/)
    expect(bridged).toHaveBeenCalledTimes(1)

    // Expired handle fails without calling the bridge.
    const expiring = files.put('plugin-a', Buffer.from('temp', 'utf8')).handle
    now += PLUGIN_FILE_TTL_MS
    await expect(
      api['remote.inbox.send']!.run(ctxA, [
        { hostId: 'h1', handle: expiring, fileName: 'expired.txt' },
      ]),
    ).rejects.toThrow(/unknown, already used or expired/)
    expect(bridged).toHaveBeenCalledTimes(1)

    files.dispose()
  })
})
