// Windows 平台按接口采集网络流量并过滤虚拟 / TUN / VPN / 容器 / 回环适配器。
// 主路径使用按需常驻的轻量 PowerShell 采样进程：启动时缓存一次 `MSFT_NetAdapter` 元数据
// （HardwareInterface / Virtual / PnPDeviceID / Hidden / InterfaceType），常规采样直接通过
// .NET `NetworkInterface.GetAllNetworkInterfaces()` 调用 Win32 iphlpapi 获取 64 位收发字节计数，
// 避免每轮冷启动 PowerShell 与高频轮询 WMI；无观察者时随 `forget()` 立即释放子进程。

import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import type { Counters } from './system'

/** 单张 Windows 网络适配器在某一时刻的元数据与累计字节计数。 */
export interface WindowsNetworkAdapter {
  /** 接口稳定标识（优先 GUID，如 `{846EE342-...}`，缺失时退回名称或描述）。 */
  id: string
  /** 接口别名（如 `Ethernet`、`以太网`、`WLAN`、`Clash`、`vEthernet (WSL)`）。 */
  name: string
  /** 驱动或硬件描述（如 `Intel(R) Wi-Fi 6E AX211 160MHz`、`Wintun Userspace Tunnel`）。 */
  description: string
  /** 累计接收字节数（非负安全整数）。 */
  receivedBytes: number
  /** 累计发送字节数（非负安全整数）。 */
  sentBytes: number
  /** 接口运行状态（.NET 名称如 `Up`/`Down`，或 CIM `InterfaceOperationalStatus` 数值如 `1`/`2`）。 */
  status?: string | number | null
  /** IANA InterfaceType 数值（如 6/24/53/71/131）或 .NET NetworkInterfaceType 枚举名。 */
  interfaceType?: string | number | null
  /** CIM `MSFT_NetAdapter.HardwareInterface`（是否由物理硬件支持）。 */
  hardwareInterface?: boolean | null
  /** CIM `MSFT_NetAdapter.Virtual`（是否标记为虚拟适配器）。 */
  virtual?: boolean | null
  /** CIM `MSFT_NetAdapter.PnPDeviceID`（如 `PCI\VEN_...`、`USB\VID_...`、`ROOT\...`、`SWD\...`）。 */
  pnpDeviceId?: string | null
  /** CIM `MSFT_NetAdapter.Hidden`（是否为系统隐藏过滤/虚拟适配器）。 */
  hidden?: boolean | null
}

/** 环境变量字典类型（兼容 NodeJS.ProcessEnv 与测试注入）。 */
export type WindowsEnv = Readonly<Record<string, string | undefined>>

/** 首次采样超时（含 PowerShell 冷启动与首次 CIM 元数据拉取）。 */
const DEFAULT_FIRST_TIMEOUT_MS = 5_000
/** 后续热采样超时（进程已就绪，正常 < 10ms）。 */
const DEFAULT_SAMPLE_TIMEOUT_MS = 3_000
/** 定期刷新 CIM `MSFT_NetAdapter` 元数据的间隔（毫秒）。 */
const DEFAULT_META_REFRESH_MS = 60_000
/** 检测到新接口缺失 CIM 元数据时，触发补刷的最小间隔（毫秒），防止 WMI 故障时高频重试。 */
const DEFAULT_META_MISSING_RETRY_MS = 10_000
/** stdout 单行缓冲上限，避免异常输出导致内存无限增长。 */
const MAX_LINE_BUFFER_CHARS = 1_048_576
/** 关闭子进程时等待其主动退出的宽限时间（毫秒）。 */
const CLOSE_GRACE_MS = 300

/**
 * 在 Windows 环境变量中大小写不敏感地读取指定键（兼容 Linux/macOS 单测模拟对象）。
 */
function readEnvCaseInsensitive(env: WindowsEnv, key: string): string | undefined {
  const direct = env[key]
  if (direct && direct.trim()) return direct.trim()
  const target = key.toLowerCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target && v && v.trim()) return v.trim()
  }
  return undefined
}

/** 解析 Windows `SystemRoot` 目录（依次回退 `windir` 与 `C:\Windows`）。 */
export function resolveWindowsSystemRoot(env: WindowsEnv = process.env): string {
  return (
    readEnvCaseInsensitive(env, 'SystemRoot') ??
    readEnvCaseInsensitive(env, 'windir') ??
    'C:\\Windows'
  )
}

/** 解析内置 Windows PowerShell 5.1 可执行路径。 */
export function resolveWindowsPowerShellPath(env: WindowsEnv = process.env): string {
  return path.win32.join(
    resolveWindowsSystemRoot(env),
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
}

/** 解析内置 `netstat.exe` 可执行路径。 */
export function resolveWindowsNetstatPath(env: WindowsEnv = process.env): string {
  return path.win32.join(resolveWindowsSystemRoot(env), 'System32', 'netstat.exe')
}

// 公共 PowerShell 片段：全程仅使用单引号，避免 Windows argv 双引号与反引号转义坑，也不触发 -EncodedCommand 告警。
const PS_PREAMBLE = [
  "$ProgressPreference='SilentlyContinue'",
  "$ErrorActionPreference='SilentlyContinue'",
  'try{$u=New-Object System.Text.UTF8Encoding($false);[Console]::InputEncoding=$u;[Console]::OutputEncoding=$u;$OutputEncoding=$u}catch{}',
  '$script:metaById=@{}',
  '$script:metaByName=@{}',
  'function Load-Meta{' +
    '$byId=@{};$byName=@{};' +
    "try{$adapters=Get-CimInstance -Namespace 'root/StandardCimv2' -ClassName 'MSFT_NetAdapter' -ErrorAction Stop;" +
    'foreach($a in @($adapters)){' +
    'if($null -eq $a){continue};' +
    '$id=[string]$a.DeviceID;$nm=[string]$a.Name;' +
    '$e=@{id=$id;name=$nm;description=[string]$a.InterfaceDescription;hardwareInterface=$a.HardwareInterface;virtual=$a.Virtual;pnpDeviceId=$a.PnPDeviceID;hidden=$a.Hidden;interfaceType=$a.InterfaceType;operStatus=$a.InterfaceOperationalStatus};' +
    'if($id){$byId[$id.ToUpperInvariant()]=$e};' +
    'if($nm){$byName[$nm]=$e}' +
    '}}catch{};' +
    '$script:metaById=$byId;$script:metaByName=$byName}',
  'function Read-Snapshot{' +
    '$items=New-Object System.Collections.ArrayList;$usedDotNet=$false;' +
    'try{$nics=[System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces();$usedDotNet=$true;' +
    'foreach($nic in $nics){try{' +
    '$st=$nic.GetIPStatistics();$id=[string]$nic.Id;$key=$id.ToUpperInvariant();$m=$null;' +
    'if($key -and $script:metaById.ContainsKey($key)){$m=$script:metaById[$key]} ' +
    'elseif($nic.Name -and $script:metaByName.ContainsKey($nic.Name)){$m=$script:metaByName[$nic.Name]};' +
    '$o=[ordered]@{' +
    'id=$id;name=[string]$nic.Name;description=[string]$nic.Description;status=[string]$nic.OperationalStatus;' +
    'interfaceType=if($null -ne $m -and $null -ne $m.interfaceType){$m.interfaceType}else{[string]$nic.NetworkInterfaceType};' +
    'receivedBytes=$st.BytesReceived;sentBytes=$st.BytesSent;' +
    'hardwareInterface=if($null -ne $m){$m.hardwareInterface}else{$null};' +
    'virtual=if($null -ne $m){$m.virtual}else{$null};' +
    'pnpDeviceId=if($null -ne $m){$m.pnpDeviceId}else{$null};' +
    'hidden=if($null -ne $m){$m.hidden}else{$null}};' +
    '[void]$items.Add($o)}catch{}}}catch{};' +
    'if(-not $usedDotNet){try{' +
    "$stats=Get-CimInstance -Namespace 'root/StandardCimv2' -ClassName 'MSFT_NetAdapterStatisticsSettingData' -ErrorAction Stop;" +
    'foreach($s in @($stats)){if($null -eq $s){continue};' +
    '$id=[string]$s.InstanceID;$key=$id.ToUpperInvariant();$m=$null;' +
    'if($key -and $script:metaById.ContainsKey($key)){$m=$script:metaById[$key]} ' +
    'elseif($s.Name -and $script:metaByName.ContainsKey($s.Name)){$m=$script:metaByName[$s.Name]};' +
    '$o=[ordered]@{' +
    'id=$id;name=[string]$s.Name;' +
    "description=if($s.InterfaceDescription){[string]$s.InterfaceDescription}elseif($null -ne $m){[string]$m.description}else{''};" +
    "status=if($null -ne $m -and $null -ne $m.operStatus){[string]$m.operStatus}else{''};" +
    'interfaceType=if($null -ne $m){$m.interfaceType}else{$null};' +
    'receivedBytes=$s.ReceivedBytes;sentBytes=$s.SentBytes;' +
    'hardwareInterface=if($null -ne $m){$m.hardwareInterface}else{$null};' +
    'virtual=if($null -ne $m){$m.virtual}else{$null};' +
    'pnpDeviceId=if($null -ne $m){$m.pnpDeviceId}else{$null};' +
    'hidden=if($null -ne $m){$m.hidden}else{$null}};' +
    '[void]$items.Add($o)}}catch{}};' +
    'return (ConvertTo-Json -InputObject @{items=@($items)} -Depth 4 -Compress)}',
].join(';')

/** 常驻交互式 PowerShell 采样脚本（通过 stdin 接收 `SAMPLE <seq>` / `REFRESH <seq>` / `QUIT`）。 */
export const WINDOWS_NET_SAMPLER_SCRIPT = [
  PS_PREAMBLE,
  'Load-Meta',
  'while($true){' +
    '$line=[Console]::In.ReadLine();if($null -eq $line){break};' +
    "$cmd=$line.Trim();if($cmd -eq 'QUIT'){break};" +
    "$parts=$cmd -split ' ';$op=$parts[0];$seq=if($parts.Length -gt 1){$parts[1]}else{'0'};" +
    'try{' +
    "if($op -eq 'REFRESH'){Load-Meta};" +
    '$json=Read-Snapshot;' +
    "[Console]::Out.WriteLine(('KETTU_NET_OK {0} {1}' -f $seq,$json));[Console]::Out.Flush()" +
    '}catch{' +
    "[Console]::Out.WriteLine(('KETTU_NET_ERR {0}' -f $seq));[Console]::Out.Flush()" +
    '}}',
].join(';')

/** 单次 PowerShell 快照脚本（用于降级或单测注入 `readCommand` 场景）。 */
export const WINDOWS_NET_ONESHOT_SCRIPT = [
  PS_PREAMBLE,
  'Load-Meta',
  '[Console]::Out.WriteLine((Read-Snapshot))',
].join(';')

// IANA ifType 常用常量
const IF_TYPE_OTHER = 1
const IF_TYPE_PPP = 23
const IF_TYPE_LOOPBACK = 24
const IF_TYPE_PROP_VIRTUAL = 53
const IF_TYPE_TUNNEL = 131

/** 解析非负安全整数（支持 number 与纯数字 string，兼容 PowerShell uint64 序列化）。 */
function parseNonNegativeSafeInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^\d+$/.test(trimmed)) return null
    const parsed = Number(trimmed)
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
  }
  return null
}

function parseOptionalBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value
  return null
}

function parseOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function normalizeInterfaceType(raw: string | number | null | undefined): {
  code: number | null
  text: string
} {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return { code: raw, text: '' }
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return { code: null, text: '' }
    if (/^\d+$/.test(trimmed)) return { code: Number(trimmed), text: '' }
    return { code: null, text: trimmed.toLowerCase() }
  }
  return { code: null, text: '' }
}

/**
 * 判断适配器运行状态是否为活跃（Up）。
 * 若数据源未提供状态字段，默认按活跃处理以免误滤。
 */
export function isWindowsAdapterUp(status: string | number | null | undefined): boolean {
  if (status === undefined || status === null) return true
  if (typeof status === 'number') return status === 1
  const normalized = status.trim().toLowerCase()
  if (!normalized) return true
  return normalized === 'up' || normalized === '1'
}

const LOOPBACK_NAME_RE = /^lo\d*$|\bloopback\b|回环/i
const LOOPBACK_DESC_RE = /\bloopback\b|回环/i
const LOOPBACK_PNP_RE = /^root\\ms_loop|\\loopback/i

/** 判断是否为回环接口（在任何情况下均需排除，包括兜底模式）。 */
export function isWindowsLoopbackAdapter(adapter: WindowsNetworkAdapter): boolean {
  const { code, text } = normalizeInterfaceType(adapter.interfaceType)
  if (code === IF_TYPE_LOOPBACK || text === 'loopback') return true
  if (LOOPBACK_NAME_RE.test(adapter.name.trim())) return true
  if (LOOPBACK_DESC_RE.test(adapter.description)) return true
  if (adapter.pnpDeviceId && LOOPBACK_PNP_RE.test(adapter.pnpDeviceId.trim())) return true
  return false
}

// 纯软件 PnP 设备总线前缀：不包含 PCI\、USB\、ACPI\、SD\、BTH\、VMBUS\、XENVIF\ 等硬件或 VM 主网卡总线。
const VIRTUAL_PNP_PREFIX_RE = /^(?:root\\|swd\\|wintun\\|wireguard\\|ovpn|tap)/i

// 明确的代理 TUN / VPN / 隧道 / 容器 / 宿主机虚拟交换机驱动描述特征。
// 注意：刻意不匹配 `Microsoft Hyper-V Network Adapter`、`vmxnet3 Ethernet Adapter`、
// `Red Hat VirtIO Ethernet Adapter`、`Amazon Elastic Network Adapter` 等云主机/VM 主网卡。
const EXPLICIT_VIRTUAL_DESC_RE =
  /\b(?:wintun|wireguard|tailscale|clash|mihomo|sing-?tun|sing-?box|v2ray|flclash|hiddify|nekoray|nekobox|shadowsocks|stash|surge|openvpn|tap-?windows|tap-?win32|tap-?adapter|zerotier|easytier|netbird|nebula|cloudflare\s*warp|mullvad|nordlynx|nordvpn|proton\s*vpn|expressvpn|softether|hamachi|radmin\s*vpn|anyconnect|fortinet|fortissl|sangfor|easyconnect|pulse\s*secure|globalprotect|pan-?gp|vpn|tunnel|tunneling|teredo|6to4|isatap|ip-?https|wan\s+miniport|ras\s+async|hyper-v\s+virtual\s+ethernet|vmware\s+virtual\s+ethernet|virtualbox\s+host-?only|parallels\s+(?:host-?only|shared)|docker|wsl|kube|calico|flannel|podman|container|wi-?fi\s+direct\s+virtual|kernel\s+debug\s+network|npcap|winpcap|bridge\s+miniport|multiplexor\s+driver|virtual\s+(?:switch|adapter|miniport|network\s+adapter|nic|port|interface|ethernet))\b|(?:\btap\b.*\badapter\b)|虚拟网卡|虚拟适配器|虚拟以太网|隧道/i

// 明确的代理 TUN / VPN / 容器 / 宿主机虚拟交换机接口别名特征。
const EXPLICIT_VIRTUAL_NAME_RE =
  /^(?:vethernet\b|u?tun\d*$|tap\d*$|wg\d*$|sing-?tun\b|meta$|mihomo\b|clash\b|flclash\b|v2ray\b|hiddify\b|tailscale\b|wireguard\b|zerotier\b|easytier\b|netbird\b|nebula\b|cloudflare\s*warp\b|warp\b|nordlynx\b|mullvad\b|radmin\b|hamachi\b|docker\b|br-[0-9a-f]+$|veth|virbr\d*$)|\b(?:vmware\s+network\s+adapter|vmnet\d+|virtualbox\s+host-?only|wsl|vpn|tunnel|wintun|openvpn)\b/i

const GENERIC_VIRTUAL_DESC_RE = /\bvirtual\b|虚拟/i

/**
 * 判断适配器是否属于明确的 TUN / VPN / 代理 / 隧道 / 容器 / 宿主机虚拟交换机或隐藏虚拟层。
 */
export function isWindowsExplicitVirtualOrTunnelAdapter(adapter: WindowsNetworkAdapter): boolean {
  if (adapter.hidden === true) return true

  const { code, text } = normalizeInterfaceType(adapter.interfaceType)
  if (
    code === IF_TYPE_TUNNEL ||
    code === IF_TYPE_PROP_VIRTUAL ||
    code === IF_TYPE_PPP ||
    text === 'tunnel' ||
    text === 'propvirtual' ||
    text === 'ppp'
  ) {
    return true
  }

  const pnp = adapter.pnpDeviceId?.trim() ?? ''
  if (pnp && VIRTUAL_PNP_PREFIX_RE.test(pnp)) return true

  const desc = adapter.description.trim()
  if (desc && EXPLICIT_VIRTUAL_DESC_RE.test(desc)) return true

  const name = adapter.name.trim()
  if (name && EXPLICIT_VIRTUAL_NAME_RE.test(name)) return true

  return false
}

/**
 * 判断适配器是否为物理网卡（综合 CIM 硬件标志、PnP 总线、接口类型与名称/描述规则）。
 */
export function isWindowsPhysicalAdapter(adapter: WindowsNetworkAdapter): boolean {
  if (isWindowsLoopbackAdapter(adapter)) return false
  if (isWindowsExplicitVirtualOrTunnelAdapter(adapter)) return false

  // CIM 明确标记为虚拟或非硬件接口时直接排除
  if (adapter.virtual === true) return false
  if (adapter.hardwareInterface === false) return false

  // Wintun 等 TUN 驱动在 .NET NetworkInterface 中常报告为 Unknown (1)；
  // 仅当 CIM 明确证实为硬件接口时放行 Unknown 类型，否则按虚拟接口排除。
  const { code, text } = normalizeInterfaceType(adapter.interfaceType)
  if (code === IF_TYPE_OTHER || text === 'unknown' || text === 'other') {
    if (adapter.hardwareInterface !== true) return false
  }

  // 未拿到 CIM 硬件确认时，若描述包含泛化 Virtual / 虚拟 字样，也归为非物理接口
  if (adapter.hardwareInterface !== true && GENERIC_VIRTUAL_DESC_RE.test(adapter.description)) {
    return false
  }

  return true
}

/**
 * 从 Windows 适配器列表中筛选应参与网速汇总的接口，内置三级安全兜底：
 * 1. 优先取活跃（Up）的非 Loopback 网卡中的物理网卡；
 * 2. 若全部被判为虚拟（如部分云主机 / Hyper-V Guest 主网卡被标为 Virtual），
 *    先排除明确的 TUN / VPN / 宿主机虚拟交换机，保留云主机主网卡；
 * 3. 若极端沙箱环境下仍为空，则回退保留全部活跃非 Loopback 接口，避免恒显示 0 B/s。
 */
export function selectWindowsNetworkAdapters(
  adapters: readonly WindowsNetworkAdapter[],
): WindowsNetworkAdapter[] {
  const nonLoopback = adapters.filter(
    (adapter) =>
      parseNonNegativeSafeInt(adapter.receivedBytes) !== null &&
      parseNonNegativeSafeInt(adapter.sentBytes) !== null &&
      !isWindowsLoopbackAdapter(adapter),
  )
  if (nonLoopback.length === 0) return []

  const active = nonLoopback.filter((adapter) => isWindowsAdapterUp(adapter.status))
  const pool = active.length > 0 ? active : nonLoopback

  // 第 1 层：严格物理网卡
  const physical = pool.filter(isWindowsPhysicalAdapter)
  if (physical.length > 0) return physical

  // 第 2 层：纯云主机 / VM 兜底——排除明确的 TUN / VPN / 宿主机虚拟交换机
  const nonTunnel = pool.filter((adapter) => !isWindowsExplicitVirtualOrTunnelAdapter(adapter))
  if (nonTunnel.length > 0) return nonTunnel

  // 第 3 层：极端环境终极兜底——优先排除系统隐藏过滤层，保底返回非 Loopback 活跃池
  const visible = pool.filter((adapter) => adapter.hidden !== true)
  return visible.length > 0 ? visible : pool
}

function adapterCounterKey(adapter: WindowsNetworkAdapter): string | null {
  const id = adapter.id.trim()
  if (id) return id.toUpperCase()
  const name = adapter.name.trim()
  if (name) return name
  const desc = adapter.description.trim()
  if (desc) return desc
  return null
}

/** 将筛选后的 Windows 适配器列表转换为 `Counters.values` 映射（按稳定标识去重）。 */
export function selectWindowsNetworkCounters(
  adapters: readonly WindowsNetworkAdapter[],
): Map<string, [number, number]> {
  const selected = selectWindowsNetworkAdapters(adapters)
  const values = new Map<string, [number, number]>()
  for (const adapter of selected) {
    const key = adapterCounterKey(adapter)
    if (!key) continue
    const received = parseNonNegativeSafeInt(adapter.receivedBytes)
    const sent = parseNonNegativeSafeInt(adapter.sentBytes)
    if (received === null || sent === null) continue
    // 同一 GUID 若偶现重复记录，取较大计数，避免重复叠加
    const existing = values.get(key)
    if (existing) {
      values.set(key, [Math.max(existing[0], received), Math.max(existing[1], sent)])
    } else {
      values.set(key, [received, sent])
    }
  }
  return values
}

/**
 * 解析 PowerShell 输出的 JSON 网络接口快照。
 * 兼容 `{ items: [...] }`、`{ items: {...} }`、裸数组与单对象格式，自动忽略非法或负值条目。
 */
export function parseWindowsNetworkSnapshot(text: string): WindowsNetworkAdapter[] | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }

  let rawRows: unknown[]
  if (Array.isArray(parsed)) {
    rawRows = parsed
  } else if (typeof parsed === 'object' && parsed !== null) {
    const record = parsed as Record<string, unknown>
    if ('items' in record) {
      const items = record.items
      if (Array.isArray(items)) rawRows = items
      else if (items && typeof items === 'object') rawRows = [items]
      else rawRows = []
    } else {
      rawRows = [record]
    }
  } else {
    return null
  }

  const adapters: WindowsNetworkAdapter[] = []
  for (const row of rawRows) {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) continue
    const entry = row as Record<string, unknown>
    const receivedBytes = parseNonNegativeSafeInt(entry.receivedBytes ?? entry.ReceivedBytes)
    const sentBytes = parseNonNegativeSafeInt(entry.sentBytes ?? entry.SentBytes)
    if (receivedBytes === null || sentBytes === null) continue

    const id = String(entry.id ?? entry.Id ?? entry.DeviceID ?? entry.InstanceID ?? '').trim()
    const name = String(entry.name ?? entry.Name ?? '').trim()
    const description = String(
      entry.description ?? entry.Description ?? entry.InterfaceDescription ?? '',
    ).trim()
    if (!id && !name && !description) continue

    const rawStatus = entry.status ?? entry.Status ?? entry.InterfaceOperationalStatus
    const status = typeof rawStatus === 'string' || typeof rawStatus === 'number' ? rawStatus : null

    const rawType = entry.interfaceType ?? entry.InterfaceType ?? entry.NetworkInterfaceType
    const interfaceType =
      typeof rawType === 'string' || typeof rawType === 'number' ? rawType : null

    adapters.push({
      id,
      name,
      description,
      receivedBytes,
      sentBytes,
      status,
      interfaceType,
      hardwareInterface: parseOptionalBoolean(entry.hardwareInterface ?? entry.HardwareInterface),
      virtual: parseOptionalBoolean(entry.virtual ?? entry.Virtual),
      pnpDeviceId: parseOptionalString(entry.pnpDeviceId ?? entry.PnPDeviceID),
      hidden: parseOptionalBoolean(entry.hidden ?? entry.Hidden),
    })
  }
  return adapters
}

/**
 * 计算 Windows 两帧网络计数器之间的收发字节速率（Bytes/s）。
 * - 仅汇总两帧共同存在的接口，避免新上线网卡在首帧产生虚假尖峰；
 * - 若单张网卡发生计数器重置或溢出（`delta < 0`），将该单接口差值钳制为 0，
 *   既不输出负数或尖峰，也不连累同机其他正常物理网卡的读数；
 * - 若时间间隔非正或无共享接口，返回 null。
 */
export function windowsNetworkRates(from: Counters, to: Counters): [number, number] | null {
  const seconds = (to.at - from.at) / 1000
  if (!(seconds > 0)) return null
  let received = 0
  let sent = 0
  let shared = 0
  for (const [key, [nextRx, nextTx]] of to.values) {
    const before = from.values.get(key)
    if (!before) continue
    const deltaRx = nextRx - before[0]
    const deltaTx = nextTx - before[1]
    received += deltaRx >= 0 ? deltaRx : 0
    sent += deltaTx >= 0 ? deltaTx : 0
    shared++
  }
  if (shared === 0) return null
  return [Math.round(received / seconds), Math.round(sent / seconds)]
}

/** 检查本次快照中是否存在活跃非回环接口缺失 CIM 元数据（例如中途新增了代理 TUN 或插拔了网卡）。 */
function hasMissingMetadata(adapters: readonly WindowsNetworkAdapter[]): boolean {
  return adapters.some(
    (adapter) =>
      !isWindowsLoopbackAdapter(adapter) &&
      isWindowsAdapterUp(adapter.status) &&
      adapter.hardwareInterface == null &&
      adapter.virtual == null &&
      adapter.pnpDeviceId == null,
  )
}

export type SpawnProcess = (
  command: string,
  args: string[],
  options: { windowsHide: boolean; stdio: ['pipe', 'pipe', 'pipe'] },
) => ChildProcess

export interface WindowsNetworkSamplerOptions {
  env?: WindowsEnv
  spawnProcess?: SpawnProcess
  now?: () => number
  firstTimeoutMs?: number
  timeoutMs?: number
  metaRefreshMs?: number
  metaMissingRetryMs?: number
}

interface PendingRequest {
  seq: number
  timer: ReturnType<typeof setTimeout>
  resolve: (adapters: WindowsNetworkAdapter[] | null) => void
}

const OK_LINE_RE = /^KETTU_NET_OK (\d+) (.*)$/
const ERR_LINE_RE = /^KETTU_NET_ERR (\d+)(?: .*)?$/

/**
 * 按需常驻的轻量 Windows PowerShell 网络计数器采样器。
 * 首次 `sample()` 时懒启动唯一子进程，后续每次采样通过 stdin/stdout 行协议交互（< 10ms），
 * 并在 `close()`（由 `SystemReader.forget()` 触发）时优雅退出释放内存与句柄。
 */
export class WindowsNetworkSampler {
  private child: ChildProcess | null = null
  private stdoutBuffer = ''
  private nextSeq = 0
  private pending: PendingRequest | null = null
  private inflight: Promise<WindowsNetworkAdapter[] | null> | null = null
  private lastMetaRefreshAt = 0
  private needsMetaRefresh = false
  private startedAt = 0
  private closed = false

  private readonly env: WindowsEnv
  private readonly spawnProcess: SpawnProcess
  private readonly now: () => number
  private readonly firstTimeoutMs: number
  private readonly timeoutMs: number
  private readonly metaRefreshMs: number
  private readonly metaMissingRetryMs: number

  constructor(options: WindowsNetworkSamplerOptions = {}) {
    this.env = options.env ?? process.env
    this.spawnProcess = options.spawnProcess ?? ((cmd, args, opts) => spawn(cmd, args, opts))
    this.now = options.now ?? (() => Date.now())
    this.firstTimeoutMs = options.firstTimeoutMs ?? DEFAULT_FIRST_TIMEOUT_MS
    this.timeoutMs = options.timeoutMs ?? DEFAULT_SAMPLE_TIMEOUT_MS
    this.metaRefreshMs = options.metaRefreshMs ?? DEFAULT_META_REFRESH_MS
    this.metaMissingRetryMs = options.metaMissingRetryMs ?? DEFAULT_META_MISSING_RETRY_MS
  }

  /** 读取一次所有接口的元数据与字节计数；进程不可用、超时或解析失败时返回 null。 */
  sample(): Promise<WindowsNetworkAdapter[] | null> {
    this.closed = false
    if (this.inflight) return this.inflight
    const run = this.sampleOnce().finally(() => {
      if (this.inflight === run) this.inflight = null
    })
    this.inflight = run
    return run
  }

  /** 主动关闭常驻子进程并清理全部挂起请求（无 watch 或退出时调用）。 */
  close(): void {
    this.closed = true
    this.settlePending(null)
    this.disposeChild(true)
    this.lastMetaRefreshAt = 0
    this.needsMetaRefresh = false
    this.startedAt = 0
  }

  private async sampleOnce(): Promise<WindowsNetworkAdapter[] | null> {
    const isFreshChild = !this.child
    const child = this.ensureChild()
    if (!child || !child.stdin || !child.stdout) {
      this.disposeChild(false)
      return null
    }

    const now = this.now()
    const shouldRefresh =
      !isFreshChild &&
      (now - this.lastMetaRefreshAt >= this.metaRefreshMs ||
        (this.needsMetaRefresh && now - this.lastMetaRefreshAt >= this.metaMissingRetryMs))
    const op = shouldRefresh ? 'REFRESH' : 'SAMPLE'
    const seq = ++this.nextSeq
    const timeoutMs = isFreshChild ? this.firstTimeoutMs : this.timeoutMs

    const adapters = await new Promise<WindowsNetworkAdapter[] | null>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pending?.seq !== seq) return
        this.pending = null
        // 超时后销毁卡死的子进程，防止后续响应串行污染
        this.disposeChild(false)
        resolve(null)
      }, timeoutMs)
      timer.unref?.()

      this.pending = { seq, timer, resolve }

      try {
        child.stdin!.write(`${op} ${seq}\n`, 'utf8')
      } catch {
        this.settlePending(null)
        this.disposeChild(false)
      }
    })

    if (adapters) {
      if (isFreshChild || shouldRefresh) this.lastMetaRefreshAt = this.now()
      this.needsMetaRefresh = hasMissingMetadata(adapters)
    }
    return adapters
  }

  private ensureChild(): ChildProcess | null {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child
    }
    this.disposeChild(false)

    let child: ChildProcess
    try {
      child = this.spawnProcess(
        resolveWindowsPowerShellPath(this.env),
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_NET_SAMPLER_SCRIPT],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
      )
    } catch {
      return null
    }

    this.child = child
    this.stdoutBuffer = ''
    this.startedAt = this.now()
    this.lastMetaRefreshAt = this.startedAt

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string | Buffer) => {
      if (this.child !== child) return
      this.onStdoutChunk(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
    })
    // 持续排空 stderr，避免长时间运行后管道写满阻塞子进程
    child.stderr?.resume()
    child.stdin?.on('error', () => {
      if (this.child !== child) return
      this.settlePending(null)
      this.disposeChild(false)
    })
    child.on('error', () => {
      if (this.child !== child) return
      this.settlePending(null)
      this.disposeChild(false)
    })
    child.on('exit', () => {
      if (this.child !== child) return
      this.child = null
      this.stdoutBuffer = ''
      this.settlePending(null)
    })

    return child
  }

  private onStdoutChunk(chunk: string): void {
    this.stdoutBuffer += chunk
    if (this.stdoutBuffer.length > MAX_LINE_BUFFER_CHARS) {
      this.stdoutBuffer = ''
      this.settlePending(null)
      this.disposeChild(false)
      return
    }
    for (;;) {
      const nl = this.stdoutBuffer.indexOf('\n')
      if (nl < 0) break
      const line = this.stdoutBuffer.slice(0, nl).replace(/\r$/, '').trim()
      this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1)
      if (!line) continue
      this.handleLine(line)
    }
  }

  private handleLine(line: string): void {
    const pending = this.pending
    if (!pending) return

    const okMatch = OK_LINE_RE.exec(line)
    if (okMatch) {
      if (Number(okMatch[1]) !== pending.seq) return
      const parsed = parseWindowsNetworkSnapshot(okMatch[2] ?? '')
      this.settlePending(parsed)
      return
    }

    const errMatch = ERR_LINE_RE.exec(line)
    if (errMatch && Number(errMatch[1]) === pending.seq) {
      this.settlePending(null)
    }
  }

  private settlePending(result: WindowsNetworkAdapter[] | null): void {
    const pending = this.pending
    if (!pending) return
    this.pending = null
    clearTimeout(pending.timer)
    pending.resolve(this.closed ? null : result)
  }

  private disposeChild(graceful: boolean): void {
    const child = this.child
    this.child = null
    this.stdoutBuffer = ''
    if (!child) return

    if (graceful) {
      try {
        child.stdin?.end('QUIT\n')
      } catch {
        // 忽略已关闭管道异常
      }
      const killTimer = setTimeout(() => {
        try {
          if (!child.killed && child.exitCode === null) child.kill()
        } catch {
          // 忽略已退出进程异常
        }
      }, CLOSE_GRACE_MS)
      killTimer.unref?.()
      child.once('exit', () => clearTimeout(killTimer))
    } else {
      try {
        child.stdin?.destroy()
      } catch {
        // 忽略
      }
      try {
        if (!child.killed && child.exitCode === null) child.kill()
      } catch {
        // 忽略
      }
    }
  }
}
