// 新机可执行资产汇总确认门禁：
// 所有从其他设备同步到达的本地 stdio MCP 命令、带脚本/原生二进制/权限的插件与新/变更 Workflow，
// 均先进入 pending 待本机确认状态，经用户显式批准后才激活；内容或权限哈希变化时自动重新触发审批。

import {
  type ConfigSyncDomain,
  type PendingExecutableApproval,
  type PendingExecutableKind,
} from '@shared/config-sync'
import { readJsonFile, UnreadFileError, writeFileAtomic } from '../json-file'
import { computeSyncChecksum } from './merge'
import type { PortableMcpItem, PortablePluginItem, PortableWorkflowItem } from './provider'

const GATE_FILE_VERSION = 1
const GATE_FILE_MODE = 0o600

export interface ExecutableCandidate {
  kind: PendingExecutableKind
  domain: ConfigSyncDomain
  itemId: string
  sourceDevice: string | null
  summary: string
  command?: string
  args?: string[]
  permissions?: string[]
  /** 参与审批校验和计算的关键可执行内容载荷。 */
  payload: unknown
}

export interface GateEvaluationResult {
  allowed: boolean
  approval: PendingExecutableApproval
  /** 当条目此前已审批但命令/权限/内容校验和发生变化而重新挂起时为 true。 */
  retriggered: boolean
}

interface ApprovalStoreFile {
  version: 1
  entries: PendingExecutableApproval[]
}

/** 构造审批记录的稳定主键。 */
export function approvalIdFor(domain: ConfigSyncDomain, itemId: string): string {
  return `${domain}:${itemId}`
}

/** 计算可执行资产的确定性校验和（覆盖类型、命令、参数、排序后权限与载荷）。 */
export function executableCandidateChecksum(candidate: ExecutableCandidate): string {
  return computeSyncChecksum({
    kind: candidate.kind,
    command: candidate.command ?? null,
    args: candidate.args ?? null,
    permissions: candidate.permissions ? [...candidate.permissions].sort() : null,
    payload: candidate.payload,
  })
}

/**
 * 判定一条来自远端的同步资产是否属于需要本机确认的可执行资产；
 * 纯外观偏好、主题、纯提示词命令/角色及无本地命令的远程 HTTP MCP 均直接返回 null 放行。
 */
export function inspectExecutableCandidate(
  domain: ConfigSyncDomain,
  itemId: string,
  item: unknown,
  sourceDevice: string | null,
): ExecutableCandidate | null {
  if (!item || typeof item !== 'object') return null

  if (domain === 'mcp') {
    const mcp = item as Partial<PortableMcpItem>
    if (mcp.kind === 'server' && mcp.spec?.type === 'stdio') {
      const cmdLine = [mcp.spec.command, ...mcp.spec.args].join(' ').trim()
      return {
        kind: 'mcp_stdio',
        domain,
        itemId,
        sourceDevice,
        summary: `Local stdio MCP "${mcp.name ?? itemId}": ${cmdLine}`,
        command: mcp.spec.command,
        args: [...mcp.spec.args],
        payload: {
          command: mcp.spec.command,
          args: mcp.spec.args,
          runtime: mcp.spec.runtime ?? null,
          envKeys: mcp.spec.env.map((entry) => entry.name).sort(),
        },
      }
    }
    return null
  }

  if (domain === 'plugins') {
    const plugin = item as Partial<PortablePluginItem>
    const permissions = Array.isArray(plugin.permissions) ? [...plugin.permissions] : []
    const requiresGate =
      Boolean(plugin.hasScript) || Boolean(plugin.hasNativeBinary) || permissions.length > 0
    if (!requiresGate) return null
    const sourceLabel =
      plugin.source?.kind === 'kettu'
        ? `marketplace:${plugin.source.id}`
        : plugin.source?.kind === 'github'
          ? plugin.source.url
          : 'unknown'
    return {
      kind: 'plugin_code',
      domain,
      itemId,
      sourceDevice,
      summary: `Plugin "${plugin.title || plugin.name || itemId}" (${sourceLabel})`,
      permissions,
      payload: {
        source: plugin.source ?? null,
        version: plugin.version ?? null,
        revision: plugin.revision ?? null,
        hasScript: Boolean(plugin.hasScript),
        hasNativeBinary: Boolean(plugin.hasNativeBinary),
        permissions: [...permissions].sort(),
      },
    }
  }

  if (domain === 'workflows') {
    const wf = item as Partial<PortableWorkflowItem>
    return {
      kind: 'workflow',
      domain,
      itemId,
      sourceDevice,
      summary: `Workflow "${wf.name || itemId}"`,
      payload: {
        id: wf.id ?? itemId,
        name: wf.name ?? '',
        format: wf.format ?? 1,
        content: wf.content ?? '',
        defaultStepAgent: wf.defaultStepAgent ?? null,
      },
    }
  }

  return null
}

/**
 * 持久化可执行资产审批门禁：管理待确认、已批准、已拒绝记录，并在校验和变动时自动重新拦截。
 */
export class ExecutableApprovalGate {
  private readonly entries = new Map<string, PendingExecutableApproval>()
  private loaded = false

  constructor(
    private readonly filePath: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async load(): Promise<void> {
    if (this.loaded) return
    const read = await readJsonFile(this.filePath)
    if (read.kind === 'failed') throw new UnreadFileError(this.filePath, read.reason)
    if (this.loaded) return
    this.loaded = true
    if (read.kind !== 'ok') return
    const parsed = read.value as Partial<ApprovalStoreFile> | null
    if (!parsed || parsed.version !== GATE_FILE_VERSION || !Array.isArray(parsed.entries)) return
    for (const entry of parsed.entries) {
      if (entry && typeof entry.id === 'string' && typeof entry.checksum === 'string') {
        this.entries.set(entry.id, structuredClone(entry))
      }
    }
  }

  private async save(): Promise<void> {
    const payload: ApprovalStoreFile = {
      version: GATE_FILE_VERSION,
      entries: [...this.entries.values()].sort((a, b) => a.createdAt - b.createdAt),
    }
    await writeFileAtomic(this.filePath, `${JSON.stringify(payload, null, 2)}\n`, GATE_FILE_MODE)
  }

  /**
   * 评估一条远端可执行资产：
   * - 首次出现 -> 置为 pending 拦截；
   * - 校验和与已批准记录一致 -> 放行；
   * - 命令/权限/内容校验和发生变更 -> 强制重置为 pending 重新审批。
   */
  async evaluate(candidate: ExecutableCandidate): Promise<GateEvaluationResult> {
    await this.load()
    const id = approvalIdFor(candidate.domain, candidate.itemId)
    const checksum = executableCandidateChecksum(candidate)
    const timestamp = this.now()
    const existing = this.entries.get(id)

    if (existing && existing.checksum === checksum) {
      return {
        allowed: existing.status === 'approved',
        approval: structuredClone(existing),
        retriggered: false,
      }
    }

    const retriggered = existing !== undefined
    const next: PendingExecutableApproval = {
      id,
      kind: candidate.kind,
      domain: candidate.domain,
      itemId: candidate.itemId,
      sourceDevice: candidate.sourceDevice,
      summary: candidate.summary,
      ...(candidate.command !== undefined ? { command: candidate.command } : {}),
      ...(candidate.args !== undefined ? { args: [...candidate.args] } : {}),
      ...(candidate.permissions !== undefined ? { permissions: [...candidate.permissions] } : {}),
      checksum,
      status: 'pending',
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
      decidedAt: null,
    }
    this.entries.set(id, next)
    await this.save()
    return {
      allowed: false,
      approval: structuredClone(next),
      retriggered,
    }
  }

  /** 列出全部处于待确认状态的条目。 */
  listPending(): PendingExecutableApproval[] {
    return [...this.entries.values()]
      .filter((entry) => entry.status === 'pending')
      .map((entry) => structuredClone(entry))
  }

  /** 列出门禁存储中的全部审批记录。 */
  listAll(): PendingExecutableApproval[] {
    return [...this.entries.values()].map((entry) => structuredClone(entry))
  }

  /** 按 ID 查询单条审批记录。 */
  get(id: string): PendingExecutableApproval | null {
    const found = this.entries.get(id)
    return found ? structuredClone(found) : null
  }

  /** 批量批准指定审批 ID，返回本次生效的已批准记录。 */
  async approve(ids: readonly string[]): Promise<PendingExecutableApproval[]> {
    await this.load()
    const timestamp = this.now()
    const approved: PendingExecutableApproval[] = []
    for (const id of ids) {
      const entry = this.entries.get(id)
      if (!entry) continue
      entry.status = 'approved'
      entry.updatedAt = timestamp
      entry.decidedAt = timestamp
      approved.push(structuredClone(entry))
    }
    if (approved.length > 0) await this.save()
    return approved
  }

  /** 批量拒绝指定审批 ID，返回本次更新为拒绝状态的记录。 */
  async reject(ids: readonly string[]): Promise<PendingExecutableApproval[]> {
    await this.load()
    const timestamp = this.now()
    const rejected: PendingExecutableApproval[] = []
    for (const id of ids) {
      const entry = this.entries.get(id)
      if (!entry) continue
      entry.status = 'rejected'
      entry.updatedAt = timestamp
      entry.decidedAt = timestamp
      rejected.push(structuredClone(entry))
    }
    if (rejected.length > 0) await this.save()
    return rejected
  }

  /** 在条目被删除同步时移除对应的门禁记录。 */
  async remove(domain: ConfigSyncDomain, itemId: string): Promise<boolean> {
    await this.load()
    const removed = this.entries.delete(approvalIdFor(domain, itemId))
    if (removed) await this.save()
    return removed
  }
}
