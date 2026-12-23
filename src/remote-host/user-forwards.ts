// 主机侧受控回环端口转发（core:forward）与只读回环端口发现（core:ports）：
// - 默认关闭，仅当主机设置 `remote.allowUserForwards === true` 时放行；
// - 仅允许连接字面量 `127.0.0.1` 与 `::1`，显式屏蔽 Kettu 内部 MCP 等保留端口；
// - 单设备并发上限 64 条、双方向零字节空闲超时自动断开、严格遵循 MuxStream 单流信用背压与 TCP 半关闭；
// - 端口发现仅返回回环 TCP 监听器的 `{ host, port, process? }`，绝不暴露命令行参数或环境变量。

import { execFile } from 'node:child_process'
import { lookup as dnsLookup } from 'node:dns/promises'
import { readdir, readFile, readlink } from 'node:fs/promises'
import net from 'node:net'
import { promisify } from 'node:util'
import { classifyHost } from '@shared/network-host'
import { PortRequestError } from '@shared/port-rpc'
import type { LaneTarget } from '@shared/remote/data-lane'
import type { MuxStream } from '@shared/remote/stream-mux'
import {
  DEFAULT_USER_FORWARD_IDLE_MS,
  isLoopbackForwardHost,
  isLoopbackHost,
  isValidForwardPort,
  MAX_DISCOVERED_PORTS,
  MAX_USER_FORWARDS_PER_DEVICE,
  parseDiscoveredLoopbackPorts,
  parseUserForwardMeta,
  sanitizeProcessName,
  type ActiveUserForwardTunnel,
  type DiscoveredLoopbackPort,
  type UserForwardLoopbackHost,
} from '@shared/remote/user-forwards'
import { wholeJson } from '@shared/whole-text'
import type { LogFn } from '../agent-host/storage'
import type { DataLaneRouter, IncomingLaneRequest, OpenDataStreamOptions } from './data-lane'

const execFileAsync = promisify(execFile)

/** 连接本机回环目标端口时的默认建连超时（毫秒）。 */
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000

/** 系统端口探测子进程的默认执行超时（毫秒）。 */
const PORT_PROBE_TIMEOUT_MS = 3_000

/** 客户端读取 `core:ports` 响应体的最大允许字节数（256 KiB）。 */
const MAX_PORTS_RESPONSE_BYTES = 256 * 1024

const DEFAULT_PORTS_READ_TIMEOUT_MS = 15_000

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function abortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason
  const error = new Error(typeof reason === 'string' && reason.length > 0 ? reason : 'Aborted')
  error.name = 'AbortError'
  return error
}

export type LoopbackConnectFn = (host: string, port: number) => net.Socket
export interface ForwardLookupAddress {
  address: string
  family: 4 | 6
}
export type ForwardLookupFn = (hostname: string) => Promise<readonly ForwardLookupAddress[]>
export type ProbeListeningPortsFn = () => Promise<DiscoveredLoopbackPort[]>

export type OpenDataStreamFn = (
  hostId: string,
  target: LaneTarget,
  meta?: Record<string, unknown>,
  options?: OpenDataStreamOptions,
) => Promise<MuxStream>

export interface UserForwardsServiceOptions {
  /** 是否允许受控端口转发与端口发现（默认开启，可由主机或已配对设备随时切换）。 */
  allowUserForwards: () => boolean
  /** 是否允许转发局域网内非回环主机地址（默认关闭）。 */
  allowLanForwards?: () => boolean
  /** 判断目标端口是否属于 Kettu 内部屏蔽端口（例如内部 MCP 服务端口或直连监听端口）。 */
  isBlockedPort?: (port: number) => boolean
  /** 单设备最大并发转发隧道数，默认 `MAX_USER_FORWARDS_PER_DEVICE`（64）。 */
  maxPerDevice?: number
  /** 双方向零字节流动的空闲断开超时（毫秒），默认 10 分钟；设为 0 可禁用。 */
  idleTimeoutMs?: number
  /** 本机回环建连超时（毫秒），默认 10 秒。 */
  connectTimeoutMs?: number
  /** 可注入的 TCP 回环连接工厂（便于测试）。 */
  connect?: LoopbackConnectFn
  /** Optional DNS lookup override for hostname targets (primarily for deterministic tests). */
  lookup?: ForwardLookupFn
  /** 可注入的只读回环监听端口探测器（便于跨平台确定性单测）。 */
  probeListeningPorts?: ProbeListeningPortsFn
  /** 活跃转发隧道集合发生变化时的回调（用于向设置页推送实时活跃列表）。 */
  onChanged?: (tunnels: ActiveUserForwardTunnel[]) => void
  log?: LogFn
}

interface ActiveTunnel {
  readonly id: string
  readonly deviceId: string
  readonly deviceName: string
  readonly host: string
  readonly port: number
  readonly via: 'direct' | 'relay'
  readonly openedAt: number
  resolvedAddress: string | null
  close(reason?: string): void
}

class ForwardPolicyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ForwardPolicyError'
  }
}

const defaultForwardLookup: ForwardLookupFn = async (hostname) => {
  const entries = await dnsLookup(hostname, { all: true, verbatim: true })
  return entries
    .filter(
      (entry): entry is { address: string; family: 4 | 6 } =>
        entry.family === 4 || entry.family === 6,
    )
    .map((entry) => ({ address: entry.address, family: entry.family }))
}

/** 检测当前宿主机的字节序（Linux `/proc/net/tcp*` 以宿主字节序编码 32 位地址字）。 */
function hostIsLittleEndian(): boolean {
  const buf = new ArrayBuffer(4)
  new Uint32Array(buf)[0] = 0x01020304
  return new Uint8Array(buf)[0] === 0x04
}

/** 解析 Linux `/proc/net/tcp` 或 `/proc/net/tcp6` 内容，仅提取回环 LISTEN 套接字与 inode。 */
export function parseProcNetTcp(
  content: string,
  ipv6: boolean,
  isLittleEndian = hostIsLittleEndian(),
): Array<{ host: UserForwardLoopbackHost; port: number; inode: string }> {
  const results: Array<{ host: UserForwardLoopbackHost; port: number; inode: string }> = []
  const lines = content.split(/\r?\n/)
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]?.trim()
    if (!line) continue
    const cols = line.split(/\s+/)
    // 标准列：sl local_address rem_address st tx_queue:rx_queue tr:tm->when retrnsmt uid timeout inode
    if (cols.length < 10) continue
    const localAddr = cols[1]!
    const state = cols[3]!
    const inode = cols[9]!
    // 0A 对应内核 TCP_LISTEN 状态
    if (state !== '0A') continue
    const colon = localAddr.lastIndexOf(':')
    if (colon <= 0) continue
    const hexIp = localAddr.slice(0, colon).toUpperCase()
    const port = Number.parseInt(localAddr.slice(colon + 1), 16)
    if (!isValidForwardPort(port)) continue

    let host: UserForwardLoopbackHost | null = null
    if (!ipv6) {
      const loopbackV4 = isLittleEndian ? '0100007F' : '7F000001'
      if (hexIp === loopbackV4) host = '127.0.0.1'
    } else if (hexIp.length === 32) {
      const loopbackV6 = isLittleEndian
        ? '00000000000000000000000001000000'
        : '00000000000000000000000000000001'
      const mappedLoopbackV4 = isLittleEndian
        ? '0000000000000000FFFF00000100007F'
        : '00000000000000000000FFFF7F000001'
      if (hexIp === loopbackV6) host = '::1'
      else if (hexIp === mappedLoopbackV4) host = '127.0.0.1'
    }
    if (host) {
      results.push({ host, port, inode })
    }
  }
  return results
}

/**
 * 解析 macOS/Linux `lsof -nP -iTCP -sTCP:LISTEN -F cn` 机器格式输出：
 * 仅提取回环地址 `127.0.0.1:<port>` 与 `[::1]:<port>` 及脱敏后的进程短名。
 */
export function parseLsofMachineOutput(output: string): DiscoveredLoopbackPort[] {
  const results: DiscoveredLoopbackPort[] = []
  let currentProcess: string | undefined
  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine) continue
    const tag = rawLine[0]
    const value = rawLine.slice(1)
    if (tag === 'p') {
      currentProcess = undefined
    } else if (tag === 'c') {
      currentProcess = sanitizeProcessName(value)
    } else if (tag === 'n') {
      const addr = value.replace(/\s+\(LISTEN\)\s*$/, '').trim()
      const parsed = parseLoopbackEndpoint(addr)
      if (parsed) {
        results.push({
          host: parsed.host,
          port: parsed.port,
          ...(currentProcess !== undefined ? { process: currentProcess } : {}),
        })
      }
    }
  }
  return results
}

/** 解析 Windows `netstat -ano -p TCP/TCPv6` 输出，仅提取处于 LISTENING 状态的回环端点。 */
export function parseNetstatOutput(output: string): DiscoveredLoopbackPort[] {
  const results: DiscoveredLoopbackPort[] = []
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const cols = line.split(/\s+/)
    // TCP    127.0.0.1:3000    0.0.0.0:0    LISTENING    1234
    if (cols.length < 4) continue
    if (cols[0]?.toUpperCase() !== 'TCP') continue
    if (cols[3]?.toUpperCase() !== 'LISTENING') continue
    const parsed = parseLoopbackEndpoint(cols[1]!)
    if (parsed) {
      results.push({ host: parsed.host, port: parsed.port })
    }
  }
  return results
}

function parseLoopbackEndpoint(
  endpoint: string,
): { host: UserForwardLoopbackHost; port: number } | null {
  let hostPart: string
  let portPart: string
  if (endpoint.startsWith('[')) {
    const closeBracket = endpoint.indexOf(']:')
    if (closeBracket <= 1) return null
    hostPart = endpoint.slice(1, closeBracket)
    portPart = endpoint.slice(closeBracket + 2)
  } else {
    const colon = endpoint.lastIndexOf(':')
    if (colon <= 0) return null
    hostPart = endpoint.slice(0, colon)
    portPart = endpoint.slice(colon + 1)
  }
  if (!isLoopbackHost(hostPart)) return null
  if (!/^\d{1,5}$/.test(portPart)) return null
  const port = Number(portPart)
  if (!isValidForwardPort(port)) return null
  return { host: hostPart, port }
}

/** 在 Linux 上通过 `/proc/<pid>/fd` 与 `/proc/<pid>/comm` 安全映射 socket inode -> 进程短名。 */
async function resolveLinuxSocketInodeProcesses(
  inodes: ReadonlySet<string>,
): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  if (inodes.size === 0) return map
  let entries: string[]
  try {
    entries = await readdir('/proc')
  } catch {
    return map
  }
  const remaining = new Set(inodes)
  for (const entry of entries) {
    if (remaining.size === 0) break
    if (!/^\d+$/.test(entry)) continue
    let fds: string[]
    try {
      fds = await readdir(`/proc/${entry}/fd`)
    } catch {
      continue
    }
    const matchedInodes: string[] = []
    for (const fd of fds) {
      let target: string
      try {
        target = await readlink(`/proc/${entry}/fd/${fd}`)
      } catch {
        continue
      }
      if (!target.startsWith('socket:[') || !target.endsWith(']')) continue
      const inode = target.slice(8, -1)
      if (remaining.has(inode)) matchedInodes.push(inode)
    }
    if (matchedInodes.length === 0) continue
    // 严格仅读取内核 comm 进程短名，绝不读取 /proc/<pid>/cmdline 或 /proc/<pid>/environ
    let comm: string | undefined
    try {
      comm = sanitizeProcessName(await readFile(`/proc/${entry}/comm`, 'utf8'))
    } catch {
      comm = undefined
    }
    for (const inode of matchedInodes) {
      remaining.delete(inode)
      if (comm) map.set(inode, comm)
    }
  }
  return map
}

/** 跨平台只读探测本机回环 TCP 监听端口（不暴露命令行参数或环境变量）。 */
export async function discoverLoopbackListeningPorts(): Promise<DiscoveredLoopbackPort[]> {
  if (process.platform === 'linux') {
    const [tcp4, tcp6] = await Promise.all([
      readFile('/proc/net/tcp', 'utf8').catch(() => ''),
      readFile('/proc/net/tcp6', 'utf8').catch(() => ''),
    ])
    const raw = [...parseProcNetTcp(tcp4, false), ...parseProcNetTcp(tcp6, true)]
    const inodes = new Set(raw.map((item) => item.inode).filter((inode) => inode && inode !== '0'))
    const processByInode = await resolveLinuxSocketInodeProcesses(inodes)
    return raw.map((item) => {
      const processName = processByInode.get(item.inode)
      return {
        host: item.host,
        port: item.port,
        ...(processName !== undefined ? { process: processName } : {}),
      }
    })
  }

  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'cn'], {
        timeout: PORT_PROBE_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      })
      return parseLsofMachineOutput(stdout)
    } catch {
      return []
    }
  }

  if (process.platform === 'win32') {
    const [v4, v6] = await Promise.all([
      execFileAsync('netstat', ['-ano', '-p', 'TCP'], {
        timeout: PORT_PROBE_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      })
        .then((res) => res.stdout)
        .catch(() => ''),
      execFileAsync('netstat', ['-ano', '-p', 'TCPv6'], {
        timeout: PORT_PROBE_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      })
        .then((res) => res.stdout)
        .catch(() => ''),
    ])
    return [...parseNetstatOutput(v4), ...parseNetstatOutput(v6)]
  }

  return []
}

/**
 * 过滤、脱敏、去重并稳定排序回环监听端口列表。
 */
function sanitizeAndFilterPorts(
  raw: readonly DiscoveredLoopbackPort[],
  isBlockedPort?: (port: number) => boolean,
): DiscoveredLoopbackPort[] {
  const dedup = new Map<string, DiscoveredLoopbackPort>()
  for (const item of raw) {
    if (!isLoopbackHost(item.host) || !isValidForwardPort(item.port)) continue
    if (isBlockedPort?.(item.port)) continue
    const key = `${item.host}:${item.port}`
    const processName = sanitizeProcessName(item.process)
    const existing = dedup.get(key)
    if (!existing) {
      dedup.set(key, {
        host: item.host,
        port: item.port,
        ...(processName !== undefined ? { process: processName } : {}),
      })
    } else if (existing.process === undefined && processName !== undefined) {
      existing.process = processName
    }
  }
  return [...dedup.values()]
    .sort((a, b) => a.port - b.port || a.host.localeCompare(b.host))
    .slice(0, MAX_DISCOVERED_PORTS)
}

/** 等待回环 TCP 套接字建立连接，同时立即暂停读取以防握手瞬间丢失首包数据。 */
function waitSocketConnect(socket: net.Socket, timeoutMs: number): Promise<void> {
  // 立即暂停流式数据交付，直到逻辑流 accept 并完成事件绑定后再恢复
  socket.pause()
  if (socket.readyState === 'open') return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      const err = new Error('Loopback connection timed out') as NodeJS.ErrnoException
      err.code = 'ETIMEDOUT'
      reject(err)
    }, timeoutMs)
    timer.unref?.()

    const onConnect = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    const onError = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const onClose = (): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error('Loopback socket closed before connecting'))
    }
    const cleanup = (): void => {
      clearTimeout(timer)
      socket.off('connect', onConnect)
      socket.off('error', onError)
      socket.off('close', onClose)
    }
    socket.once('connect', onConnect)
    socket.once('error', onError)
    socket.once('close', onClose)
  })
}

/**
 * 受控回环端口转发与只读端口发现主机服务。
 * 挂载在 `DataLaneRouter` 的 `core:forward` 与 `core:ports` 路由上。
 */
export class UserForwardsService {
  private readonly tunnelsByDevice = new Map<string, Set<ActiveTunnel>>()
  private readonly maxPerDevice: number
  private readonly idleTimeoutMs: number
  private readonly connectTimeoutMs: number
  private readonly customConnect?: LoopbackConnectFn
  private readonly customLookup?: ForwardLookupFn
  private readonly lookup: ForwardLookupFn
  private readonly probeListeningPorts: ProbeListeningPortsFn
  private nextTunnelId = 1
  private closed = false

  constructor(private readonly options: UserForwardsServiceOptions) {
    this.maxPerDevice = options.maxPerDevice ?? MAX_USER_FORWARDS_PER_DEVICE
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_USER_FORWARD_IDLE_MS
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    this.customConnect = options.connect
    this.customLookup = options.lookup
    this.lookup = options.lookup ?? defaultForwardLookup
    this.probeListeningPorts = options.probeListeningPorts ?? discoverLoopbackListeningPorts
  }

  /** 将 `core:forward` 与 `core:ports` 注册到数据面路由器，返回注销函数。 */
  register(router: DataLaneRouter): () => void {
    const offForward = router.registerCore('forward', (request) => this.handleForward(request))
    const offPorts = router.registerCore('ports', (request) => this.handlePorts(request))
    return () => {
      offForward()
      offPorts()
    }
  }

  /** 查询当前活跃（含建连占位中）的受控回环转发隧道数。 */
  activeCount(deviceId?: string): number {
    if (deviceId !== undefined) {
      return this.tunnelsByDevice.get(deviceId)?.size ?? 0
    }
    let total = 0
    for (const set of this.tunnelsByDevice.values()) total += set.size
    return total
  }

  /** 返回当前所有活跃受控回环转发隧道的只读快照列表（按建立时间升序）。 */
  listActive(): ActiveUserForwardTunnel[] {
    const out: ActiveUserForwardTunnel[] = []
    for (const set of this.tunnelsByDevice.values()) {
      for (const tunnel of set) {
        out.push({
          id: tunnel.id,
          deviceId: tunnel.deviceId,
          deviceName: tunnel.deviceName,
          host: tunnel.host,
          port: tunnel.port,
          via: tunnel.via,
          openedAt: tunnel.openedAt,
        })
      }
    }
    out.sort((a, b) => a.openedAt - b.openedAt || a.port - b.port)
    return out
  }

  private notifyChanged(): void {
    this.options.onChanged?.(this.listActive())
  }

  /** 主动关闭指定设备的全部活跃转发隧道（例如设备被移除时调用）。 */
  closeDevice(deviceId: string, reason = 'Device removed'): void {
    const set = this.tunnelsByDevice.get(deviceId)
    if (!set) return
    for (const tunnel of [...set]) {
      tunnel.close(reason)
    }
    this.notifyChanged()
  }

  /** 关闭全部活跃转发隧道并阻止新隧道接入。 */
  closeAll(reason = 'User forwards service stopped'): void {
    this.closed = true
    const hadAny = this.tunnelsByDevice.size > 0
    for (const set of [...this.tunnelsByDevice.values()]) {
      for (const tunnel of [...set]) {
        tunnel.close(reason)
      }
    }
    this.tunnelsByDevice.clear()
    if (hadAny) this.notifyChanged()
  }

  /** 关闭当前所有活跃隧道但保持服务可继续接收新请求（例如主人切换关闭开关时）。 */
  dropActive(reason = 'Loopback port forwarding disabled'): void {
    const hadAny = this.tunnelsByDevice.size > 0
    for (const set of [...this.tunnelsByDevice.values()]) {
      for (const tunnel of [...set]) {
        tunnel.close(reason)
      }
    }
    this.tunnelsByDevice.clear()
    if (hadAny) this.notifyChanged()
  }

  /** 关闭当前所有非回环（局域网）活跃隧道，保留本机回环隧道。 */
  dropNonLoopback(reason = 'LAN port forwarding disabled'): void {
    let dropped = false
    for (const [deviceId, set] of [...this.tunnelsByDevice.entries()]) {
      for (const tunnel of [...set]) {
        if (!isLoopbackForwardHost(tunnel.resolvedAddress ?? tunnel.host)) {
          tunnel.close(reason)
          set.delete(tunnel)
          dropped = true
        }
      }
      if (set.size === 0) this.tunnelsByDevice.delete(deviceId)
    }
    if (dropped) this.notifyChanged()
  }

  /** 主动探测当前主机上的回环监听端口列表（供主机设置与远程管理接口调用）。 */
  async listListeningPorts(): Promise<DiscoveredLoopbackPort[]> {
    if (this.closed || !this.options.allowUserForwards()) return []
    const raw = await this.probeListeningPorts()
    return sanitizeAndFilterPorts(raw, this.options.isBlockedPort)
  }

  private validateResolvedAddress(
    address: string,
    port: number,
    allowLan: boolean,
  ):
    | { ok: true; kind: 'loopback' | 'private-lan'; canonicalIp: string; family: 4 | 6 }
    | { ok: false; message: string } {
    const classified = classifyHost(address)
    if (classified.canonicalIp === null || classified.family === null) {
      return { ok: false, message: 'Target address is not a valid IP address' }
    }
    if (classified.nonStandardIpv4Embedding) {
      return {
        ok: false,
        message: 'Target address is outside allowed loopback and private LAN (RFC1918/ULA) ranges',
      }
    }
    if (classified.kind === 'loopback') {
      if (this.options.isBlockedPort?.(port)) {
        return { ok: false, message: `Target loopback port ${port} is blocked on this host` }
      }
      return {
        ok: true,
        kind: 'loopback',
        canonicalIp: classified.canonicalIp,
        family: classified.family,
      }
    }
    if (classified.kind === 'private-lan') {
      if (!allowLan) {
        return { ok: false, message: 'LAN port forwarding is disabled on this host' }
      }
      return {
        ok: true,
        kind: 'private-lan',
        canonicalIp: classified.canonicalIp,
        family: classified.family,
      }
    }
    return {
      ok: false,
      message: 'Target address is outside allowed loopback and private LAN (RFC1918/ULA) ranges',
    }
  }

  private filterResolvedAddresses(
    entries: readonly ForwardLookupAddress[],
    port: number,
  ):
    | { ok: true; addresses: ForwardLookupAddress[] }
    | { ok: false; code: 'forbidden' | 'unavailable'; message: string } {
    if (entries.length === 0) {
      return { ok: false, code: 'unavailable', message: 'Host resolved to no addresses' }
    }
    const allowLanNow = this.options.allowLanForwards?.() === true
    const accepted: ForwardLookupAddress[] = []
    let firstRejection: string | null = null
    for (const entry of entries) {
      const verdict = this.validateResolvedAddress(entry.address, port, allowLanNow)
      if (!verdict.ok) {
        // Reject immediately if any resolved record hits a blocked loopback port.
        if (classifyHost(entry.address).kind === 'loopback' && this.options.isBlockedPort?.(port)) {
          return { ok: false, code: 'forbidden', message: verdict.message }
        }
        firstRejection ??= verdict.message
        continue
      }
      accepted.push({ address: verdict.canonicalIp, family: verdict.family })
    }
    if (accepted.length === 0) {
      return {
        ok: false,
        code: 'forbidden',
        message:
          firstRejection ??
          'Target address is outside allowed loopback and private LAN (RFC1918/ULA) ranges',
      }
    }
    return { ok: true, addresses: accepted }
  }

  private connectWithPolicy(host: string, port: number): net.Socket {
    const ipVersion = net.isIP(host)
    if (ipVersion === 4 || ipVersion === 6) {
      return net.connect({
        host,
        port,
        family: ipVersion,
        allowHalfOpen: true,
      })
    }
    let socket: net.Socket | null = null
    const lookup: net.LookupFunction = (hostname, lookupOptions, callback) => {
      void this.lookup(hostname).then(
        (entries) => {
          if (socket?.destroyed) return
          const filtered = this.filterResolvedAddresses(entries, port)
          if (!filtered.ok) {
            if (filtered.code === 'forbidden') {
              callback(new ForwardPolicyError(filtered.message), '', 4)
            } else {
              const err = new Error(filtered.message) as NodeJS.ErrnoException
              err.code = 'ENOTFOUND'
              callback(err, '', 4)
            }
            return
          }
          if (lookupOptions.all) {
            ;(
              callback as unknown as (
                err: NodeJS.ErrnoException | null,
                addresses: ForwardLookupAddress[],
              ) => void
            )(null, filtered.addresses)
          } else {
            const first = filtered.addresses[0]!
            callback(null, first.address, first.family)
          }
        },
        (error: unknown) => {
          if (socket?.destroyed) return
          const err =
            error instanceof Error
              ? (error as NodeJS.ErrnoException)
              : (new Error(String(error)) as NodeJS.ErrnoException)
          callback(err, '', 4)
        },
      )
    }
    socket = net.connect({
      host,
      port,
      allowHalfOpen: true,
      lookup,
    })
    return socket
  }

  private async handleForward(request: IncomingLaneRequest): Promise<void> {
    if (this.closed || !this.options.allowUserForwards()) {
      request.reject({
        code: 'forbidden',
        message: 'Loopback port forwarding is disabled on this host',
      })
      return
    }

    const allowLan = this.options.allowLanForwards?.() === true
    const parsed = parseUserForwardMeta(request.meta, { allowLan })
    if (!parsed.ok) {
      request.reject({ code: parsed.code, message: parsed.message })
      return
    }

    const { host, port } = parsed.target
    const hostClass = classifyHost(host)
    if (hostClass.kind === 'loopback' && this.options.isBlockedPort?.(port)) {
      request.reject({
        code: 'forbidden',
        message: `Target loopback port ${port} is blocked on this host`,
      })
      return
    }

    const deviceId = request.device.id
    let deviceSet = this.tunnelsByDevice.get(deviceId)
    if (deviceSet && deviceSet.size >= this.maxPerDevice) {
      request.reject({
        code: 'busy',
        message: `Device exceeded maximum concurrent forwards (${this.maxPerDevice})`,
      })
      return
    }

    // 在异步建连前先占用设备并发槽位，彻底杜绝并发竞态突破 64 上限
    let socket: net.Socket | null = null
    let closeImpl: ((reason?: string) => void) | null = null
    let closedBeforeConnect = false
    const tunnel: ActiveTunnel = {
      id: `fwd-${this.nextTunnelId++}`,
      deviceId,
      deviceName: request.device.name || deviceId,
      host,
      port,
      via: request.via,
      openedAt: Date.now(),
      resolvedAddress: hostClass.canonicalIp,
      close: (reason) => {
        if (closeImpl) closeImpl(reason)
        else {
          closedBeforeConnect = true
          socket?.destroy()
        }
      },
    }
    if (!deviceSet) {
      deviceSet = new Set()
      this.tunnelsByDevice.set(deviceId, deviceSet)
    }
    deviceSet.add(tunnel)
    this.notifyChanged()

    const releaseSlot = (): void => {
      const set = this.tunnelsByDevice.get(deviceId)
      if (!set) return
      const removed = set.delete(tunnel)
      if (set.size === 0) this.tunnelsByDevice.delete(deviceId)
      if (removed) this.notifyChanged()
    }

    try {
      if (this.customConnect) {
        let connectHost = host
        if (this.customLookup && net.isIP(host) === 0) {
          const entries = await this.lookup(host)
          const filtered = this.filterResolvedAddresses(entries, port)
          if (!filtered.ok) {
            if (filtered.code === 'forbidden') throw new ForwardPolicyError(filtered.message)
            const err = new Error(filtered.message) as NodeJS.ErrnoException
            err.code = 'ENOTFOUND'
            throw err
          }
          connectHost = filtered.addresses[0]!.address
        }
        if (closedBeforeConnect || this.closed) {
          throw new ForwardPolicyError('Forward tunnel closed before connecting')
        }
        socket = this.customConnect(connectHost, port)
      } else {
        socket = this.connectWithPolicy(host, port)
      }
      await waitSocketConnect(socket, this.connectTimeoutMs)
    } catch (error) {
      if (socket) {
        socket.on('error', () => {})
        socket.destroy()
      }
      releaseSlot()
      if (error instanceof ForwardPolicyError) {
        request.reject({ code: 'forbidden', message: error.message })
        return
      }
      const err = error as NodeJS.ErrnoException
      const detail =
        err.code === 'ECONNREFUSED'
          ? `Nothing is listening on ${host}:${port}`
          : err.code === 'ETIMEDOUT'
            ? `Timed out connecting to ${host}:${port}`
            : `Could not connect to ${host}:${port}`
      request.reject({ code: 'unavailable', message: detail })
      return
    }

    const rejectConnected = (code: 'forbidden' | 'unavailable', message: string): void => {
      socket!.on('error', () => {})
      socket!.destroy()
      releaseSlot()
      request.reject({ code, message })
    }

    if (this.closed || closedBeforeConnect || !this.options.allowUserForwards()) {
      rejectConnected('forbidden', 'Loopback port forwarding is disabled on this host')
      return
    }

    // Re-validate the connected peer IP before accepting the stream so alias and DNS-rebinding
    // attacks are blocked with zero application bytes transferred.
    const remoteAddress = socket.remoteAddress
    if (typeof remoteAddress !== 'string' || remoteAddress.length === 0) {
      rejectConnected('forbidden', 'Connected target has no verifiable remote address')
      return
    }
    const postConnectVerdict = this.validateResolvedAddress(
      remoteAddress,
      port,
      this.options.allowLanForwards?.() === true,
    )
    if (!postConnectVerdict.ok) {
      rejectConnected('forbidden', postConnectVerdict.message)
      return
    }
    tunnel.resolvedAddress = postConnectVerdict.canonicalIp

    let stream: MuxStream
    try {
      stream = request.accept()
    } catch {
      socket.on('error', () => {})
      socket.destroy()
      releaseSlot()
      return
    }

    closeImpl = this.bridgeStreamAndSocket(stream, socket, tunnel, releaseSlot)
  }

  private bridgeStreamAndSocket(
    stream: MuxStream,
    socket: net.Socket,
    tunnel: ActiveTunnel,
    releaseSlot: () => void,
  ): (reason?: string) => void {
    let cleanedUp = false
    let streamEnded = false
    let socketEnded = false
    let deferredConsumeBytes = 0
    let waitingDrain = false
    let socketToStreamChain: Promise<void> = Promise.resolve()
    let pendingSocketWrites = 0
    let idleTimer: ReturnType<typeof setTimeout> | null = null
    let socketFailure: string | null = null

    const clearIdleTimer = (): void => {
      if (!idleTimer) return
      clearTimeout(idleTimer)
      idleTimer = null
    }

    const resetIdleTimer = (): void => {
      if (cleanedUp || this.idleTimeoutMs <= 0) return
      clearIdleTimer()
      idleTimer = setTimeout(() => {
        idleTimer = null
        if (cleanedUp) return
        this.options.log?.(
          'info',
          `Closing idle forward tunnel ${tunnel.host}:${tunnel.port} for device ${tunnel.deviceId}`,
        )
        teardown('timeout', 'Forward tunnel closed due to inactivity')
      }, this.idleTimeoutMs)
      idleTimer.unref?.()
    }

    const flushDeferredConsume = (): void => {
      waitingDrain = false
      if (cleanedUp || deferredConsumeBytes <= 0) return
      const bytes = deferredConsumeBytes
      deferredConsumeBytes = 0
      stream.consume(bytes)
    }

    const cleanup = (): void => {
      if (cleanedUp) return
      cleanedUp = true
      clearIdleTimer()
      socket.off('drain', flushDeferredConsume)
      releaseSlot()
    }

    const teardown = (code: 'timeout' | 'unavailable' | 'forbidden', message: string): void => {
      if (cleanedUp) return
      cleanup()
      socket.destroy()
      if (!stream.closed) {
        void stream.cancel({ code, message }).catch(() => {})
      }
    }

    // 1. MuxStream -> net.Socket（利用 socket.write 返回值与 drain 驱动每流信用背压）
    stream.onData((chunk) => {
      if (cleanedUp || streamEnded || chunk.length === 0) return
      resetIdleTimer()
      if (socket.destroyed || !socket.writable) {
        teardown('unavailable', 'Target loopback socket is no longer writable')
        return
      }
      const canContinue = socket.write(chunk)
      if (canContinue) {
        if (waitingDrain) {
          deferredConsumeBytes += chunk.length
        } else {
          stream.consume(chunk.length)
        }
      } else {
        deferredConsumeBytes += chunk.length
        if (!waitingDrain) {
          waitingDrain = true
          socket.once('drain', flushDeferredConsume)
        }
      }
    })

    stream.onEnd(() => {
      if (cleanedUp || streamEnded) return
      streamEnded = true
      if (!socket.destroyed && socket.writable) {
        socket.end()
      }
      if (socketEnded && socket.destroyed) {
        cleanup()
      }
    })

    stream.onClose((error) => {
      if (cleanedUp) return
      if (error || !(streamEnded && socketEnded)) {
        cleanup()
        socket.destroy()
      } else {
        cleanup()
      }
    })

    // 2. net.Socket -> MuxStream（借助 socket.pause/resume 与 MuxStream.write 信用等待实现背压）
    socket.on('data', (buf: Buffer) => {
      if (cleanedUp || socketEnded || buf.length === 0) return
      resetIdleTimer()
      const payload = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      pendingSocketWrites++
      if (pendingSocketWrites > 0 || stream.sendCredit < payload.length) {
        socket.pause()
      }
      socketToStreamChain = socketToStreamChain
        .then(async () => {
          if (cleanedUp) return
          await stream.write(payload)
        })
        .catch(() => {
          if (!cleanedUp) {
            cleanup()
            socket.destroy()
          }
          if (!stream.closed) {
            void stream.cancel().catch(() => {})
          }
        })
        .finally(() => {
          pendingSocketWrites--
          if (!cleanedUp && !socketEnded && pendingSocketWrites === 0 && !socket.destroyed) {
            socket.resume()
          }
        })
    })

    socket.on('end', () => {
      if (cleanedUp || socketEnded) return
      socketEnded = true
      socketToStreamChain = socketToStreamChain
        .then(async () => {
          if (cleanedUp) return
          if (!stream.closed && !stream.localEnded) {
            await stream.end()
          }
        })
        .catch(() => {
          if (!cleanedUp) {
            cleanup()
            socket.destroy()
          }
          if (!stream.closed) {
            void stream.cancel().catch(() => {})
          }
        })
    })

    socket.on('error', (error: NodeJS.ErrnoException) => {
      socketFailure = error.code ?? error.message
    })

    socket.on('close', () => {
      if (cleanedUp) return
      if (streamEnded && socketEnded && !socketFailure) {
        // 正常完成双向半关闭：等待排队的 socket->stream 写与 end 落地后清理槽位
        void socketToStreamChain.finally(() => cleanup())
        return
      }
      teardown(
        'unavailable',
        socketFailure
          ? `Loopback connection error (${socketFailure})`
          : 'Loopback connection closed unexpectedly',
      )
    })

    resetIdleTimer()
    // 所有事件监听就绪后恢复读取，避免丢失建连瞬间到达的首包数据
    socket.resume()

    return (reason?: string) => {
      teardown('unavailable', reason ?? 'Forward tunnel closed')
    }
  }

  private async handlePorts(request: IncomingLaneRequest): Promise<void> {
    if (this.closed || !this.options.allowUserForwards()) {
      request.reject({
        code: 'forbidden',
        message: 'Loopback port discovery is disabled on this host',
      })
      return
    }

    let discovered: DiscoveredLoopbackPort[]
    try {
      const raw = await this.probeListeningPorts()
      discovered = sanitizeAndFilterPorts(raw, this.options.isBlockedPort)
    } catch (error) {
      request.reject({
        code: 'internal',
        message:
          error instanceof Error && error.message
            ? error.message
            : 'Failed to inspect loopback listening ports',
      })
      return
    }

    if (this.closed || !this.options.allowUserForwards()) {
      request.reject({
        code: 'forbidden',
        message: 'Loopback port discovery is disabled on this host',
      })
      return
    }

    const stream = request.accept()
    const payload = textEncoder.encode(wholeJson(JSON.stringify(discovered)))
    // 消费并忽略可能来自客户端的空 EOF，写完 JSON 列表后立即半关闭
    stream.onData((chunk) => stream.consume(chunk.length))
    try {
      await stream.write(payload)
      await stream.end()
    } catch {
      if (!stream.closed) {
        void stream.cancel().catch(() => {})
      }
    }
  }
}

/** 客户端辅助方法：经独立数据面 `core:ports` 查询目标主机的只读回环 TCP 监听端口列表。 */
export async function discoverRemoteLoopbackPorts(
  openDataStream: OpenDataStreamFn,
  hostId: string,
  options: OpenDataStreamOptions = {},
): Promise<DiscoveredLoopbackPort[]> {
  if (options.signal?.aborted) {
    throw abortError(options.signal.reason)
  }
  const stream = await openDataStream(
    hostId,
    { kind: 'core', service: 'ports' },
    undefined,
    options,
  )
  let cleanupRead = (): void => {}
  try {
    if (options.signal?.aborted) {
      throw abortError(options.signal.reason)
    }
    const readTimeoutMs =
      typeof options.timeoutMs === 'number' &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_PORTS_READ_TIMEOUT_MS
    const chunks: Uint8Array[] = []
    let total = 0
    const readPromise = new Promise<void>((resolve, reject) => {
      let settled = false
      let ended = false
      let timer: ReturnType<typeof setTimeout> | null = null
      let offData = (): void => {}
      let offEnd = (): void => {}
      let offClose = (): void => {}

      const cleanup = (): void => {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        options.signal?.removeEventListener('abort', onAbort)
        offData()
        offEnd()
        offClose()
      }
      cleanupRead = cleanup

      const finishResolve = (): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve()
      }

      const finishReject = (err: Error): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }

      const onAbort = (): void => {
        void stream
          .cancel({ code: 'unavailable', message: 'Port discovery aborted' })
          .catch(() => {})
        finishReject(abortError(options.signal?.reason))
      }

      if (options.signal) {
        if (options.signal.aborted) {
          onAbort()
          return
        }
        options.signal.addEventListener('abort', onAbort, { once: true })
      }

      timer = setTimeout(() => {
        timer = null
        void stream
          .cancel({ code: 'timeout', message: 'Timed out reading loopback ports response' })
          .catch(() => {})
        finishReject(
          new PortRequestError({
            code: 'timeout',
            message: 'Timed out reading loopback ports response',
          }),
        )
      }, readTimeoutMs)
      timer.unref?.()

      // Attach listeners before sending local EOF so a fast peer response cannot race ahead.
      offData = stream.onData((chunk) => {
        if (settled) return
        total += chunk.length
        if (total > MAX_PORTS_RESPONSE_BYTES) {
          void stream
            .cancel({ code: 'invalid_params', message: 'Port list payload too large' })
            .catch(() => {})
          finishReject(
            new PortRequestError({
              code: 'invalid_params',
              message: 'Port list payload exceeded maximum size',
            }),
          )
          return
        }
        chunks.push(chunk.slice())
        stream.consume(chunk.length)
      })
      if (settled) {
        offData()
        return
      }
      offEnd = stream.onEnd(() => {
        ended = true
        finishResolve()
      })
      if (settled) {
        offEnd()
        return
      }
      offClose = stream.onClose((error) => {
        if (!ended) {
          finishReject(
            error
              ? new PortRequestError(error)
              : new Error('Port discovery stream closed before EOF'),
          )
        }
      })
      if (settled) {
        offClose()
      }
    })
    readPromise.catch(() => {})

    await Promise.all([stream.end(), readPromise])

    const combined = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      combined.set(chunk, offset)
      offset += chunk.length
    }

    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(textDecoder.decode(combined))
    } catch {
      throw new PortRequestError({
        code: 'invalid_params',
        message: 'Host returned invalid JSON for loopback ports',
      })
    }

    const ports = parseDiscoveredLoopbackPorts(parsedJson)
    if (!ports) {
      throw new PortRequestError({
        code: 'invalid_params',
        message: 'Host returned malformed loopback port list',
      })
    }
    return ports
  } catch (error) {
    cleanupRead()
    if (!stream.closed) {
      await stream.cancel().catch(() => {})
    }
    throw error
  }
}
