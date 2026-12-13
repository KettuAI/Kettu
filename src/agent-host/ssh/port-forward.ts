// 托管 SSH 远端监听端口探测解析与本地 127.0.0.1 TCP 隧道转发管理器。
// 安全边界：
// 1. 远端目标仅允许回环地址（127.0.0.1 / ::1 / localhost），严禁借由 SSH 穿透内网其他主机；
// 2. 本地监听严格绑定 127.0.0.1 且施加单会话与全局并发隧道上限；
// 3. 隧道与底层托管 SSH 连接、会话及租约双向强联动，断连/到期/关闭时自动回收套接字与活动连接。

import { randomBytes } from 'node:crypto'
import net from 'node:net'
import {
  isValidSshPort,
  MAX_SSH_PORT_FORWARDS_PER_SESSION,
  MAX_SSH_PORT_FORWARDS_TOTAL,
  normalizeSshForwardRemoteHost,
  validateSshForwardLocalPort,
  type SshForwardRemoteHost,
  type SshPortForward,
  type SshRemoteListeningPort,
} from '@shared/ssh-vault'
import type { SshForwardClientLease } from './client-pool'

/** 跨平台 POSIX 只读探测命令，自动兼容 Linux（ss / netstat）与 macOS（lsof）。 */
export const REMOTE_PORT_PROBE_COMMAND = [
  'if command -v ss >/dev/null 2>&1; then',
  '  echo "__FMT_SS__"; ss -tlnp 2>/dev/null || ss -tln 2>/dev/null;',
  'elif command -v lsof >/dev/null 2>&1; then',
  '  echo "__FMT_LSOF__"; lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null;',
  'elif command -v netstat >/dev/null 2>&1; then',
  '  echo "__FMT_NETSTAT__"; netstat -tlnp 2>/dev/null || netstat -tln 2>/dev/null;',
  'else',
  '  echo "__FMT_UNSUPPORTED__";',
  'fi',
].join(' ')

export interface RemotePortProbeResult {
  ports: SshRemoteListeningPort[]
  /** 远端主机缺少 ss / lsof / netstat 探测工具时为 true。 */
  unsupported: boolean
}

/** 拆解 `host:port`（兼容 IPv4、`[IPv6]:port`、netstat 无方括号 `:::port` 与 `%iface` 后缀）。 */
function splitAddressAndPort(rawAddr: string): { bindAddress: string; port: number } | null {
  const trimmed = rawAddr.trim()
  const colonIdx = trimmed.lastIndexOf(':')
  if (colonIdx <= 0 || colonIdx === trimmed.length - 1) return null
  const portRaw = trimmed.slice(colonIdx + 1)
  if (!/^\d+$/.test(portRaw)) return null
  const port = Number(portRaw)
  if (!isValidSshPort(port)) return null

  let host = trimmed.slice(0, colonIdx)
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1)
  }
  // 剥离 Linux ss 常见的接口后缀（如 127.0.0.53%lo、fe80::1%eth0）。
  const zoneIdx = host.indexOf('%')
  if (zoneIdx >= 0) {
    host = host.slice(0, zoneIdx)
  }
  const bindAddress = host || '0.0.0.0'
  return { bindAddress, port }
}

/** 还原 lsof 对进程名中空白字符的十六进制转义（如 `Code\x20Helper` -> `Code Helper`）。 */
function unescapeLsofCommand(raw: string): string {
  return raw.replace(/\\x([0-9a-fA-F]{2})/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  )
}

/**
 * 解析 `REMOTE_PORT_PROBE_COMMAND` 的标准输出为规范化、去重并按端口升序排列的监听列表。
 */
export function parseRemoteListeningPortsOutput(stdout: string): RemotePortProbeResult {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  const seen = new Map<string, SshRemoteListeningPort>()
  let unsupported = false
  let mode: 'ss' | 'lsof' | 'netstat' = 'ss'

  const add = (item: SshRemoteListeningPort): void => {
    if (!isValidSshPort(item.port)) return
    const key = `${item.port}:${item.bindAddress}:${item.pid ?? ''}`
    if (!seen.has(key)) {
      seen.set(key, item)
    }
  }

  for (const line of lines) {
    if (line === '__FMT_SS__') {
      mode = 'ss'
      continue
    }
    if (line === '__FMT_LSOF__') {
      mode = 'lsof'
      continue
    }
    if (line === '__FMT_NETSTAT__') {
      mode = 'netstat'
      continue
    }
    if (line === '__FMT_UNSUPPORTED__') {
      unsupported = true
      continue
    }

    if (mode === 'ss') {
      if (line.startsWith('State') || !line.startsWith('LISTEN')) continue
      const cols = line.split(/\s+/)
      const localAddr = cols[3] ?? ''
      const parsed = splitAddressAndPort(localAddr)
      if (!parsed) continue
      const procField = cols.slice(5).join(' ')
      const procMatch = /users:\(\("([^"]+)"\s*,\s*pid=(\d+)/.exec(procField)
      const pid = procMatch ? Number(procMatch[2]) : null
      const process = procMatch ? procMatch[1]! : ''
      add({
        port: parsed.port,
        bindAddress: parsed.bindAddress,
        pid: pid !== null && Number.isSafeInteger(pid) ? pid : null,
        process,
        command: process,
      })
      continue
    }

    if (mode === 'lsof') {
      if (line.startsWith('COMMAND')) continue
      // 避免依赖固定列偏移，直接定位 `TCP <addr> (LISTEN)` 字段。
      const tcpMatch = /\bTCP\s+(\S+)\s+\(LISTEN\)/.exec(line)
      if (!tcpMatch) continue
      const parsed = splitAddressAndPort(tcpMatch[1]!)
      if (!parsed) continue
      const cols = line.split(/\s+/)
      const process = unescapeLsofCommand(cols[0] ?? '')
      const pidNum = Number(cols[1])
      add({
        port: parsed.port,
        bindAddress: parsed.bindAddress,
        pid: Number.isSafeInteger(pidNum) && pidNum > 0 ? pidNum : null,
        process,
        command: process,
      })
      continue
    }

    if (mode === 'netstat') {
      if (!/^tcp/i.test(line)) continue
      const cols = line.split(/\s+/)
      if (cols[5] !== 'LISTEN') continue
      const parsed = splitAddressAndPort(cols[3] ?? '')
      if (!parsed) continue
      const pidProc = cols[6] ?? ''
      const slashIdx = pidProc.indexOf('/')
      let pid: number | null = null
      let process = ''
      if (slashIdx > 0) {
        const parsedPid = Number(pidProc.slice(0, slashIdx))
        if (Number.isSafeInteger(parsedPid) && parsedPid > 0) pid = parsedPid
        process = pidProc.slice(slashIdx + 1).trim()
      }
      add({
        port: parsed.port,
        bindAddress: parsed.bindAddress,
        pid,
        process,
        command: process,
      })
    }
  }

  const ports = [...seen.values()].sort(
    (a, b) => a.port - b.port || a.bindAddress.localeCompare(b.bindAddress),
  )
  return { ports, unsupported }
}

/** 快捷解析函数，直接返回规范化后的监听端口数组。 */
export function parseRemoteListeningPorts(stdout: string): SshRemoteListeningPort[] {
  return parseRemoteListeningPortsOutput(stdout).ports
}

export class SshPortForwardPolicyError extends Error {
  constructor(
    readonly code: 'non_loopback' | 'invalid_port' | 'limit_reached',
    message: string,
  ) {
    super(message)
    this.name = 'SshPortForwardPolicyError'
  }
}

export interface SshPortForwardStartOptions {
  sessionId: string
  serverId: string
  serverAlias: string
  remoteHost?: string
  remotePort: number
  localPort?: number
  acquireLease: () => Promise<SshForwardClientLease>
}

export interface SshPortForwardStartResult {
  forward: SshPortForward
  /** 若当前会话已存在相同目标且不冲突的活跃隧道并直接复用，则为 true。 */
  reused: boolean
}

export interface SshPortForwardManagerOptions {
  maxPerSession?: number
  maxTotal?: number
  onChanged?: (active: SshPortForward[]) => void
  onClosed?: (forward: SshPortForward, reason: 'manual' | 'disconnect' | 'cleanup') => void
}

interface ActiveTunnelEntry {
  info: SshPortForward
  server: net.Server
  lease: SshForwardClientLease
  sockets: Set<net.Socket>
  unsubDisconnect: () => void
  closed: boolean
}

/**
 * 托管 SSH 本地 127.0.0.1 TCP 端口转发管理器。
 * 负责强安全护栏校验、并发配额控制、本地监听套接字与活跃 TCP 连接的全生命周期自动回收。
 */
export class SshPortForwardManager {
  private readonly entries = new Map<string, ActiveTunnelEntry>()
  private readonly maxPerSession: number
  private readonly maxTotal: number
  private readonly onChanged?: (active: SshPortForward[]) => void
  private readonly onClosed?: (
    forward: SshPortForward,
    reason: 'manual' | 'disconnect' | 'cleanup',
  ) => void

  constructor(options: SshPortForwardManagerOptions = {}) {
    this.maxPerSession = options.maxPerSession ?? MAX_SSH_PORT_FORWARDS_PER_SESSION
    this.maxTotal = options.maxTotal ?? MAX_SSH_PORT_FORWARDS_TOTAL
    this.onChanged = options.onChanged
    this.onClosed = options.onClosed
  }

  /** 列出活跃隧道快照（可按会话筛选），按创建时间升序返回。 */
  list(sessionId?: string): SshPortForward[] {
    const out: SshPortForward[] = []
    for (const entry of this.entries.values()) {
      if (sessionId && entry.info.sessionId !== sessionId) continue
      out.push({ ...entry.info })
    }
    return out.sort((a, b) => a.createdAt - b.createdAt)
  }

  /** 按 ID 查询单个活跃隧道快照。 */
  get(id: string): SshPortForward | null {
    const entry = this.entries.get(id)
    return entry ? { ...entry.info } : null
  }

  /**
   * 建立一条仅指向远端回环地址、本地严格绑定 127.0.0.1 的 TCP 端口转发隧道。
   */
  async start(options: SshPortForwardStartOptions): Promise<SshPortForwardStartResult> {
    if (!isValidSshPort(options.remotePort)) {
      throw new SshPortForwardPolicyError(
        'invalid_port',
        `remotePort must be an integer between 1 and 65535 (got ${String(options.remotePort)}).`,
      )
    }

    const remoteHost: SshForwardRemoteHost | null = normalizeSshForwardRemoteHost(
      options.remoteHost,
    )
    if (!remoteHost) {
      throw new SshPortForwardPolicyError(
        'non_loopback',
        `Refused to forward non-loopback remoteHost "${options.remoteHost}". Only remote loopback addresses (127.0.0.1, ::1, localhost) are allowed to prevent internal network pivoting.`,
      )
    }

    const localPortError = validateSshForwardLocalPort(options.localPort)
    if (localPortError) {
      throw new SshPortForwardPolicyError('invalid_port', localPortError)
    }
    const requestedLocalPort =
      options.localPort && options.localPort > 0 ? options.localPort : undefined

    // 同一会话对同一远端目标已存在隧道且端口不冲突时直接幂等复用，避免重复占用端口配额。
    for (const existing of this.entries.values()) {
      if (
        existing.info.sessionId === options.sessionId &&
        existing.info.serverId === options.serverId &&
        existing.info.remoteHost === remoteHost &&
        existing.info.remotePort === options.remotePort &&
        (requestedLocalPort === undefined || existing.info.localPort === requestedLocalPort)
      ) {
        return { forward: { ...existing.info }, reused: true }
      }
    }

    // 校验单会话与全局并发上限。
    this.assertLimits(options.sessionId)

    const lease = await options.acquireLease()
    let leaseOwnedByEntry = false

    try {
      // 异步建连结束后再次核验配额，防止并发请求穿透上限。
      this.assertLimits(options.sessionId)

      const id = `fwd_${randomBytes(4).toString('hex')}`
      const sockets = new Set<net.Socket>()
      const server = net.createServer((localSocket) => {
        const entry = this.entries.get(id)
        if (!entry || entry.closed) {
          localSocket.destroy()
          return
        }
        sockets.add(localSocket)
        localSocket.once('close', () => {
          sockets.delete(localSocket)
        })
        localSocket.on('error', () => {
          sockets.delete(localSocket)
        })

        const srcIp = localSocket.remoteAddress || '127.0.0.1'
        const srcPort = localSocket.remotePort || 0
        lease.openForwardStream(srcIp, srcPort, remoteHost, options.remotePort, (err, stream) => {
          if (err || !stream || entry.closed || localSocket.destroyed) {
            if (stream) {
              try {
                stream.close?.()
                if (!stream.destroyed) stream.destroy()
              } catch {
                // Ignore stream close errors.
              }
            }
            if (!localSocket.destroyed) localSocket.destroy()
            return
          }
          localSocket.pipe(stream)
          stream.pipe(localSocket)

          const closeStream = (): void => {
            try {
              stream.close?.()
              if (!stream.destroyed) stream.destroy()
            } catch {
              // Ignore stream close errors.
            }
          }
          const tearBoth = (): void => {
            if (!localSocket.destroyed) localSocket.destroy()
            closeStream()
          }
          localSocket.on('error', tearBoth)
          localSocket.once('close', closeStream)
          stream.on('error', tearBoth)
          stream.once('close', () => {
            if (!localSocket.destroyed) localSocket.destroy()
          })
        })
      })

      const actualPort = await new Promise<number>((resolve, reject) => {
        const onError = (err: Error): void => {
          server.removeListener('listening', onListening)
          reject(err)
        }
        const onListening = (): void => {
          server.removeListener('error', onError)
          const addr = server.address()
          if (!addr || typeof addr === 'string') {
            server.close()
            reject(new Error('Failed to determine bound local port on 127.0.0.1.'))
            return
          }
          resolve(addr.port)
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen({ host: '127.0.0.1', port: requestedLocalPort ?? 0, exclusive: true })
      })

      if (lease.isClosed()) {
        server.close()
        throw new Error(
          `SSH connection to "${options.serverAlias}" closed while binding local port.`,
        )
      }

      const info: SshPortForward = {
        id,
        sessionId: options.sessionId,
        serverId: options.serverId,
        serverAlias: options.serverAlias,
        remoteHost,
        remotePort: options.remotePort,
        localHost: '127.0.0.1',
        localPort: actualPort,
        previewUrl: `http://127.0.0.1:${actualPort}`,
        createdAt: Date.now(),
      }

      const entry: ActiveTunnelEntry = {
        info,
        server,
        lease,
        sockets,
        unsubDisconnect: () => {},
        closed: false,
      }

      this.entries.set(id, entry)
      leaseOwnedByEntry = true

      // 监听本地监听套接字异常退出，避免幽灵条目残留。
      server.on('error', () => {
        this.teardownEntry(entry, 'disconnect', true)
      })
      server.once('close', () => {
        this.teardownEntry(entry, 'disconnect', true)
      })

      // 绑定底层 SSH 连接断开联动：SSH 一断，立即销毁本地端口与连接。
      entry.unsubDisconnect = lease.onDisconnect(() => {
        this.teardownEntry(entry, 'disconnect', true)
      })

      this.emitChanged()
      return { forward: { ...info }, reused: false }
    } finally {
      if (!leaseOwnedByEntry) {
        lease.release()
      }
    }
  }

  /** 按 ID 停止单条隧道；若指定 `sessionId`，仅允许停止归属于该会话的隧道。 */
  stop(id: string, options?: { sessionId?: string }): SshPortForward | null {
    const entry = this.entries.get(id)
    if (!entry) return null
    if (options?.sessionId && entry.info.sessionId !== options.sessionId) {
      return null
    }
    this.teardownEntry(entry, 'manual', true)
    return { ...entry.info }
  }

  /** 停止指定会话的全部活跃隧道（例如会话归档、删除或关闭时）。 */
  stopBySession(sessionId: string): SshPortForward[] {
    const removed: SshPortForward[] = []
    for (const entry of [...this.entries.values()]) {
      if (entry.info.sessionId === sessionId) {
        this.teardownEntry(entry, 'cleanup', false)
        removed.push({ ...entry.info })
      }
    }
    if (removed.length > 0) this.emitChanged()
    return removed
  }

  /** 停止指定会话中关联特定服务器列表的全部活跃隧道（例如租约到期或撤销时）。 */
  stopByServers(sessionId: string, serverIds: readonly string[]): SshPortForward[] {
    if (serverIds.length === 0) return []
    const idSet = new Set(serverIds)
    const removed: SshPortForward[] = []
    for (const entry of [...this.entries.values()]) {
      if (entry.info.sessionId === sessionId && idSet.has(entry.info.serverId)) {
        this.teardownEntry(entry, 'cleanup', false)
        removed.push({ ...entry.info })
      }
    }
    if (removed.length > 0) this.emitChanged()
    return removed
  }

  /** 跨全部会话停止关联指定服务器的活跃隧道（例如服务器配置被删除或指纹被重置时）。 */
  stopByServerIds(serverIds: readonly string[]): SshPortForward[] {
    if (serverIds.length === 0) return []
    const idSet = new Set(serverIds)
    const removed: SshPortForward[] = []
    for (const entry of [...this.entries.values()]) {
      if (idSet.has(entry.info.serverId)) {
        this.teardownEntry(entry, 'cleanup', false)
        removed.push({ ...entry.info })
      }
    }
    if (removed.length > 0) this.emitChanged()
    return removed
  }

  /** 立即停止并回收全部活跃隧道（例如托管 SSH 总开关关闭或 host 退出时）。 */
  stopAll(): SshPortForward[] {
    const removed: SshPortForward[] = []
    for (const entry of [...this.entries.values()]) {
      this.teardownEntry(entry, 'cleanup', false)
      removed.push({ ...entry.info })
    }
    if (removed.length > 0) this.emitChanged()
    return removed
  }

  private assertLimits(sessionId: string): void {
    if (this.entries.size >= this.maxTotal) {
      throw new SshPortForwardPolicyError(
        'limit_reached',
        `Reached the host limit of ${this.maxTotal} active SSH port forwards. Close an unused tunnel with ssh_stop_forward first.`,
      )
    }
    let sessionCount = 0
    for (const entry of this.entries.values()) {
      if (entry.info.sessionId === sessionId) sessionCount++
    }
    if (sessionCount >= this.maxPerSession) {
      throw new SshPortForwardPolicyError(
        'limit_reached',
        `Reached the session limit of ${this.maxPerSession} active SSH port forwards. Close an unused tunnel with ssh_stop_forward first.`,
      )
    }
  }

  private teardownEntry(
    entry: ActiveTunnelEntry,
    reason: 'manual' | 'disconnect' | 'cleanup',
    notifyChange: boolean,
  ): void {
    if (entry.closed) return
    entry.closed = true
    this.entries.delete(entry.info.id)

    try {
      entry.unsubDisconnect()
    } catch {
      // 忽略退订异常。
    }

    for (const socket of [...entry.sockets]) {
      try {
        socket.destroy()
      } catch {
        // 忽略单个 socket 销毁异常。
      }
    }
    entry.sockets.clear()

    try {
      entry.server.close()
    } catch {
      // 忽略监听套接字关闭异常。
    }

    try {
      entry.lease.release()
    } catch {
      // 忽略连接池引用释放异常。
    }

    try {
      this.onClosed?.({ ...entry.info }, reason)
    } catch {
      // 忽略通知回调异常。
    }

    if (notifyChange) {
      this.emitChanged()
    }
  }

  private emitChanged(): void {
    this.onChanged?.(this.list())
  }
}
