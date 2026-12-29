// Local approval gate for synced executable assets:
// All synced local stdio MCP servers, plugins with scripts/native binaries/permissions, and
// workflows enter pending approval before activation; any change to execution, environment,
// enablement, scope, or permission checksums automatically re-triggers local approval.

import type { McpRun, McpValue } from '@shared/marketplace'
import type { PluginSettingValue } from '@shared/plugins'
import {
  type ConfigSyncDomain,
  type PendingExecutableApproval,
  type PendingExecutableKind,
} from '@shared/config-sync'
import { readJsonFile, UnreadFileError, writeFileAtomic } from '../json-file'
import { computeSyncChecksum } from './merge'
import type {
  PortableMcpItem,
  PortablePluginItem,
  PortableProjectScope,
  PortableWorkflowItem,
} from './provider'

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
  /** Execution- and scope-relevant payload hashed into the approval checksum. */
  payload: unknown
  /** Per-field checksums used to explain what changed when re-triggering approval. */
  fieldChecksums?: Record<string, string>
}

export interface GateEvaluationResult {
  allowed: boolean
  approval: PendingExecutableApproval
  /** True when a previously recorded item is re-gated because its checksum changed. */
  retriggered: boolean
}

interface StoredApprovalEntry extends PendingExecutableApproval {
  /** Hashed per-field markers only (never plaintext values) to describe re-trigger diffs. */
  fieldChecksums?: Record<string, string>
}

interface ApprovalStoreFile {
  version: 1
  entries: StoredApprovalEntry[]
}

function toPublicApproval(entry: StoredApprovalEntry): PendingExecutableApproval {
  const copy = structuredClone(entry)
  delete copy.fieldChecksums
  return copy
}

function normalizeAgentScope(
  agents: 'all' | readonly string[] | undefined,
): 'all' | string[] | null {
  if (agents === undefined) return null
  if (agents === 'all') return 'all'
  return Array.isArray(agents) ? [...new Set(agents)].sort() : null
}

function normalizeStringSet(values: readonly string[] | undefined): string[] {
  return Array.isArray(values) ? [...new Set(values)].sort() : []
}

function normalizeProjectScope(
  projects: PortableProjectScope | undefined,
): { mode: PortableProjectScope['mode']; targets: Array<{ kind: string; value: string }> } | null {
  if (!projects || !Array.isArray(projects.targets) || projects.targets.length === 0) return null
  const targets = projects.targets
    .map((target) => ({ kind: target.kind, value: target.value }))
    .sort((a, b) =>
      a.kind === b.kind ? a.value.localeCompare(b.value) : a.kind.localeCompare(b.kind),
    )
  return { mode: projects.mode, targets }
}

function normalizeMcpRun(
  run: McpRun | undefined,
): { mode: string | null; idleMinutes: number | null; startSeconds: number | null } | null {
  if (!run) return null
  const normalized = {
    mode: run.mode ?? null,
    idleMinutes: run.idleMinutes ?? null,
    startSeconds: run.startSeconds ?? null,
  }
  if (
    normalized.mode === null &&
    normalized.idleMinutes === null &&
    normalized.startSeconds === null
  ) {
    return null
  }
  return normalized
}

function normalizeStdioEnv(env: readonly McpValue[] | undefined): unknown[] {
  if (!Array.isArray(env)) return []
  return env
    .map((entry) => {
      if ('input' in entry && entry.input) {
        return {
          name: entry.name,
          kind: 'input',
          secret: Boolean(entry.secret),
          required: Boolean(entry.required),
          prefix: entry.prefix ?? null,
          valueKind: entry.kind ?? null,
          defaultHash: entry.default !== undefined ? computeSyncChecksum(entry.default) : null,
          min: entry.min ?? null,
          max: entry.max ?? null,
        }
      }
      const fixed = entry as { name: string; value?: unknown }
      return {
        name: fixed.name,
        kind: 'fixed',
        // Hash fixed env values so changes always re-trigger approval without storing plaintext.
        valueHash: computeSyncChecksum(fixed.value ?? ''),
      }
    })
    .sort((a, b) => {
      const byName = a.name.localeCompare(b.name)
      if (byName !== 0) return byName
      const byKind = a.kind.localeCompare(b.kind)
      if (byKind !== 0) return byKind
      return computeSyncChecksum(a).localeCompare(computeSyncChecksum(b))
    })
}

function normalizePluginValues(
  values: Readonly<Record<string, PluginSettingValue>> | undefined,
): Array<[string, string]> {
  if (!values || typeof values !== 'object') return []
  return Object.entries(values)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => [key, computeSyncChecksum(value)])
}

function normalizeChannelKinds(
  channelKinds: Readonly<Record<string, readonly string[]>> | undefined,
): Array<[string, string[]]> | null {
  if (!channelKinds || typeof channelKinds !== 'object') return null
  const entries = Object.entries(channelKinds)
    .map(([key, kinds]): [string, string[]] => [key, normalizeStringSet(kinds)])
    .sort(([a], [b]) => a.localeCompare(b))
  return entries.length > 0 ? entries : null
}

function computeFieldChecksums(fields: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(fields)) {
    out[name] = computeSyncChecksum(value)
  }
  return out
}

function diffChangedFields(
  prev: Readonly<Record<string, string>> | undefined,
  next: Readonly<Record<string, string>> | undefined,
): string[] {
  if (!prev || !next) return []
  const changed: string[] = []
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)])
  for (const key of keys) {
    if (prev[key] !== next[key]) changed.push(key)
  }
  return changed
}

/** Builds the stable approval record id for a synced domain and item id. */
export function approvalIdFor(domain: ConfigSyncDomain, itemId: string): string {
  return `${domain}:${itemId}`
}

/** Computes a deterministic checksum over kind, command, args, sorted permissions, and payload. */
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
 * Classifies an incoming synced asset as requiring local executable approval, or returns null for
 * non-executable assets (appearance, themes, plain prompts/roles, remote HTTP MCP servers, and
 * declarative plugins without code or permissions).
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
      const args = Array.isArray(mcp.spec.args) ? [...mcp.spec.args] : []
      const cmdLine = [mcp.spec.command, ...args].join(' ').trim()
      const env = normalizeStdioEnv(mcp.spec.env)
      const on = Boolean(mcp.on)
      const agents = normalizeAgentScope(mcp.agents)
      const projects = normalizeProjectScope(mcp.projects)
      const run = normalizeMcpRun(mcp.run)
      const toolsOff = normalizeStringSet(mcp.toolsOff)
      const terminal = Boolean(mcp.terminal)
      const requiresLocalApproval = mcp.requiresLocalApproval !== false
      const runtime = mcp.spec.runtime ?? null

      return {
        kind: 'mcp_stdio',
        domain,
        itemId,
        sourceDevice,
        summary: `Local stdio MCP "${mcp.name ?? itemId}": ${cmdLine}`,
        command: mcp.spec.command,
        args,
        payload: {
          command: mcp.spec.command,
          args,
          runtime,
          env,
          on,
          agents,
          projects,
          run,
          toolsOff,
          terminal,
          requiresLocalApproval,
        },
        fieldChecksums: computeFieldChecksums({
          command: { command: mcp.spec.command, args, runtime },
          env,
          on,
          agents,
          projects,
          run,
          toolsOff,
          terminal,
          requiresLocalApproval,
        }),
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
    const sortedPermissions = [...permissions].sort()
    const enabled = Boolean(plugin.enabled)
    const values = normalizePluginValues(plugin.values)
    const toolAgents = normalizeAgentScope(plugin.toolAgents)
    const channelKinds = normalizeChannelKinds(plugin.channelKinds)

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
        permissions: sortedPermissions,
        enabled,
        values,
        toolAgents,
        channelKinds,
      },
      fieldChecksums: computeFieldChecksums({
        source: {
          source: plugin.source ?? null,
          version: plugin.version ?? null,
          revision: plugin.revision ?? null,
          hasScript: Boolean(plugin.hasScript),
          hasNativeBinary: Boolean(plugin.hasNativeBinary),
        },
        permissions: sortedPermissions,
        enabled,
        values,
        toolAgents,
        channelKinds,
      }),
    }
  }

  if (domain === 'workflows') {
    const wf = item as Partial<PortableWorkflowItem>
    const id = wf.id ?? itemId
    const name = wf.name ?? ''
    const format = wf.format ?? 1
    const content = wf.content ?? ''
    const defaultStepAgent = wf.defaultStepAgent ?? null
    const source = wf.source ?? null

    return {
      kind: 'workflow',
      domain,
      itemId,
      sourceDevice,
      summary: `Workflow "${wf.name || itemId}"`,
      payload: {
        id,
        name,
        format,
        content,
        defaultStepAgent,
        source,
      },
      fieldChecksums: computeFieldChecksums({
        content: { id, name, format, content },
        defaultStepAgent,
        source,
      }),
    }
  }

  return null
}

/**
 * Persistent executable approval gate managing pending, approved, and rejected records and
 * automatically re-holding items when their checksum mutates.
 */
export class ExecutableApprovalGate {
  private readonly entries = new Map<string, StoredApprovalEntry>()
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
   * Evaluates a remote executable asset:
   * - First seen -> held pending;
   * - Checksum matches an approved record -> allowed;
   * - Checksum mutated -> reset to pending for re-approval, naming changed fields in summary.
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
        approval: toPublicApproval(existing),
        retriggered: false,
      }
    }

    const retriggered = existing !== undefined
    const changedFields = retriggered
      ? diffChangedFields(existing.fieldChecksums, candidate.fieldChecksums)
      : []
    const summary =
      changedFields.length > 0
        ? `${candidate.summary} (changed: ${changedFields.join(', ')})`
        : candidate.summary

    const next: StoredApprovalEntry = {
      id,
      kind: candidate.kind,
      domain: candidate.domain,
      itemId: candidate.itemId,
      sourceDevice: candidate.sourceDevice,
      summary,
      ...(candidate.command !== undefined ? { command: candidate.command } : {}),
      ...(candidate.args !== undefined ? { args: [...candidate.args] } : {}),
      ...(candidate.permissions !== undefined ? { permissions: [...candidate.permissions] } : {}),
      checksum,
      status: 'pending',
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
      decidedAt: null,
      ...(candidate.fieldChecksums ? { fieldChecksums: { ...candidate.fieldChecksums } } : {}),
    }
    this.entries.set(id, next)
    await this.save()
    return {
      allowed: false,
      approval: toPublicApproval(next),
      retriggered,
    }
  }

  /** Lists all entries currently awaiting local approval. */
  listPending(): PendingExecutableApproval[] {
    return [...this.entries.values()]
      .filter((entry) => entry.status === 'pending')
      .map(toPublicApproval)
  }

  /** Lists all records in the approval store. */
  listAll(): PendingExecutableApproval[] {
    return [...this.entries.values()].map(toPublicApproval)
  }

  /** Gets a single approval record by id. */
  get(id: string): PendingExecutableApproval | null {
    const found = this.entries.get(id)
    return found ? toPublicApproval(found) : null
  }

  /** Approves the specified record ids and returns the updated records. */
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
      approved.push(toPublicApproval(entry))
    }
    if (approved.length > 0) await this.save()
    return approved
  }

  /** Rejects the specified record ids and returns the updated records. */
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
      rejected.push(toPublicApproval(entry))
    }
    if (rejected.length > 0) await this.save()
    return rejected
  }

  /** Removes the gate record when the corresponding synced item is deleted. */
  async remove(domain: ConfigSyncDomain, itemId: string): Promise<boolean> {
    await this.load()
    const removed = this.entries.delete(approvalIdFor(domain, itemId))
    if (removed) await this.save()
    return removed
  }
}
