// The workflows a host can run: the user's library, one YAML file per workflow under
// `<userData>/workflows`. A library workflow is usable only while its file's hash is the one the
// user approved, so an agent cannot write itself an unchecked flow. The user's pins and the workflow
// switches in Settings live beside it in `state/workflows.json`, never in the workflow files.
// A new version of an approved workflow, from its listing, plugin or GitHub file, waits beside it
// until the user approves that version; until then tasks keep running the approved file. One that
// arrives over a file the user edited waits too, whether or not theirs is approved: they take it,
// which keeps a copy of theirs first that Undo puts back, or keep their own.

import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { isAgentId } from '@shared/agents'
import { HANDLE, LISTING_ID, VERSION } from '@shared/market-publish'
import { PLUGIN_ID, PLUGIN_ITEM_NAME } from '@shared/plugins'
import {
  isAutoModelCandidate,
  isStepPick,
  normalizeAutoModelPool,
  WORKFLOW_FILE_BYTES,
  WORKFLOW_ID_CHARS,
  usableWorkflow,
  type ApprovedWorkflow,
  type AutoModelCandidate,
  type ApprovedWorkflowEntry,
  type PendingWorkflowRead,
  type PendingWorkflowVersion,
  type Workflow,
  type WorkflowAddSource,
  type WorkflowEntry,
  type WorkflowOrigin,
  type WorkflowProblem,
  type WorkflowSaveParams,
  type WorkflowSaveResult,
  type WorkflowSettingsChange,
  WORKFLOW_SOURCES,
  type WorkflowSource,
  type StepPick,
} from '@shared/workflow'
import type { AgentId } from '@shared/thread'
import { hostFetch } from '../network'
import { downloadFailure, downloadHostError } from '../download-failure'
import { HostError, invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import {
  JsonFile,
  renameWithRetry,
  writeFileAtomic,
  writeFileAtomicExclusive,
  type LogFn,
  type Migration,
} from '../storage'
import { fileProblem, parseWorkflow, problemText, workflowHash, toolProblems } from './format'
import { ReplacedCopies } from './replaced'

export const WORKFLOWS_VERSION = 2

/** Upgrades v1 flat `autoPick: Record<AgentId, boolean>` to v2 `{ agents, pool }`. */
export function migrateWorkflowsV1ToV2(data: Record<string, unknown>): Record<string, unknown> {
  const rawAutoPick = data.autoPick
  if (isRecord(rawAutoPick) && ('agents' in rawAutoPick || 'pool' in rawAutoPick)) {
    return {
      ...data,
      autoPick: {
        agents: isRecord(rawAutoPick.agents) ? rawAutoPick.agents : {},
        pool: rawAutoPick.pool === undefined ? null : rawAutoPick.pool,
      },
    }
  }
  const agents: Partial<Record<AgentId, boolean>> = {}
  if (isRecord(rawAutoPick)) {
    for (const [agentId, allowed] of Object.entries(rawAutoPick)) {
      if (isAgentId(agentId) && typeof allowed === 'boolean') agents[agentId] = allowed
    }
  }
  return {
    ...data,
    autoPick: { agents, pool: null },
  }
}

export const WORKFLOWS_MIGRATIONS: Readonly<Record<number, Migration>> = {
  1: migrateWorkflowsV1ToV2,
}
const FETCH_TIMEOUT_MS = 15_000
const MAX_LIBRARY = 200
const ID = /^[a-z0-9][a-z0-9-]*$/
const HASH = /^[0-9a-f]{64}$/
const YAML_EXT = /\.ya?ml$/i

function fileStemId(name: string): string | null {
  if (!YAML_EXT.test(name)) return null
  const id = name.replace(YAML_EXT, '').toLowerCase()
  return ID.test(id) ? id : null
}

function candidateRank(id: string, name: string): number {
  if (name === `${id}.yaml`) return 0
  if (name === `${id}.yml`) return 1
  if (/\.yaml$/i.test(name)) return 2
  return 3
}

function sortCandidates(id: string, names: readonly string[]): string[] {
  return [...names].sort((a, b) => {
    const diff = candidateRank(id, a) - candidateRank(id, b)
    if (diff !== 0) return diff
    return a < b ? -1 : a > b ? 1 : 0
  })
}

export interface LibraryRecord {
  source: WorkflowSource
  origin: WorkflowOrigin | null
  addedAt: number
  /** The hash the user approved; null until they do. */
  approved: string | null
  /** When `approved` was approved; absent on records saved before this was kept. */
  approvedAt?: number
  /**
   * The latest changed file hash seen after approval (empty when the file is gone or unreadable),
   * paired with `changedAt` so reading the same changed file again keeps one time.
   */
  changedHash?: string
  /** When that changed file was written or first noticed. */
  changedAt?: number
  /** 为 true 时在新建会话选择器与 Agent 建议列表中隐藏（#2853）。 */
  disabled?: boolean
  /**
   * A new version that arrived while the file was the approved one or may hold the user's edits:
   * its text waits in the pending folder, with the origin it came with, until the user approves
   * its hash or keeps their own file.
   */
  pending?: PendingRecord
  /** The version the user last kept their own file over, which is not offered again. */
  kept?: PendingRecord
  /**
   * The hash of the text its source last wrote as the file, so an edit is told from it even once
   * the user approved the edit; absent on records saved before this was kept.
   */
  installed?: string
}

export interface PendingRecord {
  hash: string
  origin: WorkflowOrigin | null
  at: number
}

export interface AutoPickConfig {
  /** Per-agent Auto permission override (`true` allow, `false` deny). */
  agents: Partial<Record<AgentId, boolean>>
  /**
   * Default `(Agent, Model)` candidate pool when Auto is restricted.
   * `null` keeps unrestricted Auto across all allowed agents.
   */
  pool: AutoModelCandidate[] | null
}

export interface WorkflowsFile {
  version: 2
  /** By workflow id; a file in the folder without a record is the user's own, unapproved. */
  entries: Record<string, LibraryRecord>
  pins: Record<string, Record<string, StepPick>>
  suggest: boolean
  autoPick: AutoPickConfig
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === 'string'

const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

const isHashOrEmpty = (value: unknown): value is string =>
  value === '' || (typeof value === 'string' && HASH.test(value))

/** A version of a workflow set aside, of the kind of origin the workflow has. */
function versionOf(value: unknown, origin: WorkflowOrigin | null): PendingRecord | undefined {
  if (!isRecord(value)) return undefined
  const from = originOf(value.origin)
  if (
    typeof value.hash !== 'string' ||
    !HASH.test(value.hash) ||
    from === undefined ||
    (from !== null && from.kind !== origin?.kind) ||
    !isTime(value.at)
  ) {
    return undefined
  }
  return { hash: value.hash, origin: from, at: value.at }
}

function originOf(value: unknown): WorkflowOrigin | null | undefined {
  if (value === null) return null
  if (!isRecord(value)) return undefined
  if (value.kind === 'github' && typeof value.url === 'string') {
    return { kind: 'github', url: value.url }
  }
  if (value.kind === 'file' && typeof value.name === 'string') {
    return { kind: 'file', name: value.name }
  }
  if (value.kind === 'agent' && typeof value.sessionId === 'string' && isAgentId(value.agentId)) {
    return { kind: 'agent', sessionId: value.sessionId, agentId: value.agentId }
  }
  if (
    value.kind === 'community' &&
    typeof value.listingId === 'string' &&
    LISTING_ID.test(value.listingId) &&
    typeof value.version === 'string' &&
    VERSION.test(value.version) &&
    typeof value.handle === 'string' &&
    HANDLE.test(value.handle) &&
    typeof value.slug === 'string' &&
    HANDLE.test(value.slug)
  ) {
    const { listingId, version, handle, slug } = value
    return {
      kind: 'community',
      listingId,
      version,
      handle,
      slug,
      official: value.official === true,
    }
  }
  if (
    value.kind === 'plugin' &&
    typeof value.pluginId === 'string' &&
    PLUGIN_ID.test(value.pluginId) &&
    typeof value.name === 'string' &&
    PLUGIN_ITEM_NAME.test(value.name) &&
    typeof value.plugin === 'string'
  ) {
    const { pluginId, name, plugin } = value
    return { kind: 'plugin', pluginId, name, plugin }
  }
  return undefined
}

const SOURCES: ReadonlySet<unknown> = new Set<WorkflowSource>(WORKFLOW_SOURCES)

/** Where a workflow a plugin brought came from. */
export type PluginOrigin = Extract<WorkflowOrigin, { kind: 'plugin' }>

/** Where a workflow from the Kettu Marketplace came from. */
export type CommunityOrigin = Extract<WorkflowOrigin, { kind: 'community' }>

/** Parses the file; an entry or pin that does not read is dropped alone. */
export function parseWorkflowsFile(data: Record<string, unknown>): WorkflowsFile | string {
  if (!isRecord(data.entries)) return 'entries is not an object'
  const entries: WorkflowsFile['entries'] = {}
  for (const [id, raw] of Object.entries(data.entries)) {
    if (!ID.test(id) || !isRecord(raw)) continue
    const origin = originOf(raw.origin)
    if (
      !SOURCES.has(raw.source) ||
      origin === undefined ||
      // Only a listing's install is the Kettu Marketplace's, and it always names its listing.
      (raw.source === 'community') !== (origin?.kind === 'community') ||
      (raw.source === 'plugin') !== (origin?.kind === 'plugin') ||
      typeof raw.addedAt !== 'number' ||
      !isNullableString(raw.approved)
    ) {
      continue
    }
    const record: LibraryRecord = {
      source: raw.source as WorkflowSource,
      origin,
      addedAt: raw.addedAt,
      approved: raw.approved,
    }
    if (raw.approved !== null) {
      if (isTime(raw.approvedAt)) record.approvedAt = raw.approvedAt
      if (
        isHashOrEmpty(raw.changedHash) &&
        raw.changedHash !== raw.approved &&
        isTime(raw.changedAt)
      ) {
        record.changedHash = raw.changedHash
        record.changedAt = raw.changedAt
      }
    }
    if (raw.disabled === true) record.disabled = true
    if (typeof raw.installed === 'string' && HASH.test(raw.installed)) {
      record.installed = raw.installed
    }
    const pending = versionOf(raw.pending, origin)
    if (pending) record.pending = pending
    const kept = versionOf(raw.kept, origin)
    if (kept) record.kept = kept
    entries[id] = record
  }
  const pins: WorkflowsFile['pins'] = {}
  if (isRecord(data.pins)) {
    for (const [workflowId, steps] of Object.entries(data.pins)) {
      if (!isRecord(steps)) continue
      const kept: Record<string, StepPick> = {}
      for (const [stepId, pick] of Object.entries(steps)) {
        if (isStepPick(pick)) kept[stepId] = { ...pick }
      }
      if (Object.keys(kept).length > 0) pins[workflowId] = kept
    }
  }
  const autoPickAgents: Partial<Record<AgentId, boolean>> = {}
  let autoPickPool: AutoModelCandidate[] | null = null
  if (isRecord(data.autoPick)) {
    if ('agents' in data.autoPick || 'pool' in data.autoPick) {
      if (isRecord(data.autoPick.agents)) {
        for (const [agentId, allowed] of Object.entries(data.autoPick.agents)) {
          if (isAgentId(agentId) && typeof allowed === 'boolean') {
            autoPickAgents[agentId] = allowed
          }
        }
      }
      if (Array.isArray(data.autoPick.pool)) {
        const valid = data.autoPick.pool.filter(isAutoModelCandidate)
        autoPickPool = normalizeAutoModelPool(valid) ?? []
      }
    } else {
      // Defensive upgrade if an unmigrated v1 map is passed directly to parseWorkflowsFile.
      for (const [agentId, allowed] of Object.entries(data.autoPick)) {
        if (isAgentId(agentId) && typeof allowed === 'boolean') autoPickAgents[agentId] = allowed
      }
    }
  }
  return {
    version: 2,
    entries,
    pins,
    suggest: typeof data.suggest === 'boolean' ? data.suggest : true,
    autoPick: { agents: autoPickAgents, pool: autoPickPool },
  }
}

export function emptyWorkflowsFile(): WorkflowsFile {
  return {
    version: 2,
    entries: {},
    pins: {},
    suggest: true,
    autoPick: { agents: {}, pool: null },
  }
}

export function workflowsFile(userDataPath: string, log: LogFn): JsonFile<WorkflowsFile> {
  return new JsonFile<WorkflowsFile>({
    file: path.join(userDataPath, 'state', 'workflows.json'),
    version: WORKFLOWS_VERSION,
    migrations: WORKFLOWS_MIGRATIONS,
    parse: parseWorkflowsFile,
    empty: emptyWorkflowsFile,
    log,
  })
}

/** What the library needs of the file, so tests can hand it one in memory. */
export type WorkflowsStore = Pick<JsonFile<WorkflowsFile>, 'load' | 'save' | 'flush'>

export interface WorkflowLibraryDeps {
  /** `<userData>/workflows`. */
  dir: string
  /** Where the approved copy of each workflow file is kept, one file per workflow id. */
  approvedDir?: string
  /** Where a new version waits for approval, one file per workflow id. */
  pendingDir?: string
  /** Where the user's edited files are kept when an approval replaces them. */
  replacedDir?: string
  file: WorkflowsStore
  /** The Marketplace's MCP servers and Skills by the names agents know them by. */
  knownTools(): { mcp: ReadonlySet<string>; skills: ReadonlySet<string> }
  log: LogFn
  fetch?: typeof fetch
  now?: () => number
  changed?(): void
  /** Whether a plugin is on; a workflow of one that is off is not listed and cannot start a task. */
  pluginOn?(pluginId: string): boolean
}

/** A workflow a task can lock: what it is and the hash of the file it came from. */
export interface ResolvedWorkflow {
  id: string
  source: WorkflowSource
  name: string
  workflow: Workflow
  hash: string
}

/** The raw file of a GitHub file URL, or null for any other URL. */
export function githubRawUrl(value: string): string | null {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null
  const parts = url.pathname.split('/').filter(Boolean)
  if (url.hostname === 'raw.githubusercontent.com' && parts.length >= 4) {
    return `https://raw.githubusercontent.com/${parts.map(encodeURIComponent).join('/')}`
  }
  if (url.hostname === 'github.com' && parts.length >= 5 && parts[2] === 'blob') {
    const [owner, repo, , ...rest] = parts
    return `https://raw.githubusercontent.com/${[owner!, repo!, ...rest].map(encodeURIComponent).join('/')}`
  }
  return null
}

/**
 * A file name stem for a workflow's name: lowercase ASCII words joined by dashes, or `workflow-` and
 * a short code made from the name when no Latin letter is left of it.
 */
export function workflowSlug(name: string): string {
  const slug = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '')
  if (/[a-z]/.test(slug)) return slug
  const code = createHash('sha256').update(name.normalize('NFC').trim()).digest('hex')
  return `workflow-${code.slice(0, 8)}`
}

/** Why a workflow with problems cannot be used, by the first of them. */
export function unusableText(name: string, problems: readonly WorkflowProblem[]): string {
  const problem = problems[0]
  return t('workflow.unusable', {
    name,
    problem: problem ? `${problem.at} ${problemText(problem)}`.trim() : '',
  })
}

interface Read {
  id: string
  file: string
  text: string | null
  problems: WorkflowProblem[]
  workflow: Workflow | null
  hash: string
  mtimeMs: number | null
}

export interface WorkflowLibraryRead {
  entry: WorkflowEntry
  text: string | null
  approved: ApprovedWorkflow | null
  pending: PendingWorkflowRead | null
}

export class WorkflowLibrary {
  private data: WorkflowsFile = emptyWorkflowsFile()
  private readonly approvedDir: string
  private readonly pendingDir: string
  private readonly replaced: ReplacedCopies
  private queue: Promise<unknown> = Promise.resolve()
  private readonly approvedSynced = new Map<string, string>()
  private readonly fetch: typeof fetch
  private readonly now: () => number

  constructor(private readonly deps: WorkflowLibraryDeps) {
    this.approvedDir = deps.approvedDir ?? path.join(deps.dir, '.approved')
    this.pendingDir = deps.pendingDir ?? path.join(deps.dir, '.pending')
    this.fetch = deps.fetch ?? hostFetch
    this.now = deps.now ?? Date.now
    this.replaced = new ReplacedCopies(
      deps.replacedDir ?? path.join(deps.dir, '.replaced'),
      this.now,
    )
  }

  /**
   * Runs the changes that write or remove workflow files one at a time, so each sees the ids and
   * records the one before it left. Never call it from inside a queued change, which would wait for
   * itself, and download before it, so a slow server holds nothing up.
   */
  private queued<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run)
    this.queue = next.catch(() => {})
    return next
  }

  async load(): Promise<void> {
    this.approvedSynced.clear()
    this.data = await this.deps.file.load()
  }

  flush(): Promise<void> {
    return this.deps.file.flush()
  }

  // Settings.

  get suggest(): boolean {
    return this.data.suggest
  }

  /** Whether Auto may pick the agent: the user's choice, else subscriptions yes and API keys no. */
  autoPick(agentId: AgentId, apiKey: boolean): { allowed: boolean; byDefault: boolean } {
    const byDefault = !apiKey
    return { allowed: this.data.autoPick.agents[agentId] ?? byDefault, byDefault }
  }

  /** Persisted default `(Agent, Model)` candidate pool; null means unrestricted. */
  autoModelPool(): AutoModelCandidate[] | null {
    return this.data.autoPick.pool ? this.data.autoPick.pool.map((c) => ({ ...c })) : null
  }

  setSettings(change: WorkflowSettingsChange) {
    if (change.suggest !== undefined) this.data.suggest = change.suggest
    for (const [agentId, allowed] of Object.entries(change.autoPick ?? {})) {
      if (allowed === null || allowed === undefined) {
        delete this.data.autoPick.agents[agentId as AgentId]
      } else {
        this.data.autoPick.agents[agentId as AgentId] = allowed
      }
    }
    if (change.autoModelPool !== undefined) {
      this.data.autoPick.pool =
        change.autoModelPool === null ? null : (normalizeAutoModelPool(change.autoModelPool) ?? [])
    }
    this.save()
  }

  // Reading.

  /** The library but the workflows of plugins that are off, which come back when they are on. */
  async list(): Promise<WorkflowEntry[]> {
    const library = await this.readLibrary()
    const visible = library.filter((read) => !this.pluginOff(read.id))
    await Promise.all(
      visible.map((read) => {
        const record = this.data.entries[read.id]
        return record ? this.ensureApprovedSnapshot(read, record) : Promise.resolve()
      }),
    )
    return visible.map((read) => this.entryOf(read, this.data.entries[read.id]?.source ?? 'user'))
  }

  async read(workflowId: string): Promise<WorkflowLibraryRead> {
    const read = await this.readOne(workflowId)
    const record = this.data.entries[workflowId]
    if (record) await this.ensureApprovedSnapshot(read, record)
    const entry = this.entryOf(read, record?.source ?? 'user')
    const approved =
      entry.approval === 'changed' && record?.approved
        ? await this.readApproved(workflowId, record, entry.changedAt)
        : null
    const pending = record ? await this.readPending(workflowId, record, read) : null
    return { entry, text: read.text, approved, pending }
  }

  /** The workflow a new task locks; refused when it does not read, has problems or is not approved. */
  async resolve(workflowId: string): Promise<ResolvedWorkflow> {
    const { entry } = await this.read(workflowId)
    if (!entry.workflow || entry.problems.length > 0) {
      throw invalidParams(unusableText(entry.name, entry.problems))
    }
    if (!usableWorkflow(entry))
      throw new HostError('restricted', t('workflow.notApproved', { name: entry.name }))
    return {
      id: entry.id,
      source: entry.source,
      name: entry.name,
      workflow: entry.workflow,
      hash: entry.hash,
    }
  }

  pins(workflowId: string): Record<string, StepPick> {
    return { ...(this.data.pins[workflowId] ?? {}) }
  }

  // Changes.

  /**
   * Approves the file, or the waiting version, with the hash the user was shown. When that replaces
   * a file the user may have edited, `replacedCopy` names the copy `undoApprove` puts back.
   */
  approve(workflowId: string, hash: string): Promise<ApprovedWorkflowEntry> {
    return this.queued(async () => {
      const waiting = this.data.entries[workflowId]
      if (!waiting?.pending || waiting.pending.hash !== hash) {
        return this.approveFile(workflowId, hash)
      }
      const replacedCopy = await this.promotePending(workflowId, waiting)
      if (replacedCopy === null) return this.approveFile(workflowId, hash)
      try {
        return { ...(await this.approveFile(workflowId, hash)), replacedCopy }
      } catch (error) {
        await this.putBack(workflowId, replacedCopy).catch((failure: unknown) => {
          this.deps.log(
            'warn',
            `Could not put back workflow ${workflowId}: ${(failure as Error).message}`,
          )
        })
        throw error
      }
    })
  }

  /**
   * Keeps the user's own file over the waiting version, named by the hash they were shown: the
   * version is dropped, and only one with another text is offered again. Their file and its
   * approval stay as they are.
   */
  keepMine(workflowId: string, hash: string): Promise<WorkflowEntry> {
    return this.queued(async () => {
      const record = this.data.entries[workflowId]
      if (record?.pending?.hash !== hash) {
        throw new HostError('conflict', t('workflow.changedSinceShown'))
      }
      record.kept = record.pending
      await this.dropPending(workflowId, record)
      this.save()
      this.deps.changed?.()
      return (await this.read(workflowId)).entry
    })
  }

  /**
   * Takes back an approval that replaced the user's file: the file, its approval and the waiting
   * version are as they were before. Refused once the workflow changed again.
   */
  undoApprove(workflowId: string, copyId: string): Promise<WorkflowEntry> {
    return this.queued(async () => {
      await this.putBack(workflowId, copyId)
      return (await this.read(workflowId)).entry
    })
  }

  private async approveFile(workflowId: string, hash: string): Promise<WorkflowEntry> {
    const read = await this.readOne(workflowId)
    if (read.text === null) throw notFound(t('workflow.notFound'))
    // The user approves what they saw: a file changed since then must be looked at again.
    if (read.hash !== hash) throw new HostError('conflict', t('workflow.changedSinceShown'))
    if (!read.workflow) throw invalidParams(t('workflow.invalid'))
    await this.keepApproved(workflowId, read.text)
    this.approvedSynced.set(workflowId, hash)
    const now = this.now()
    const record: LibraryRecord = this.data.entries[workflowId] ?? {
      source: 'user',
      origin: null,
      addedAt: now,
      approved: null,
    }
    const sameApproval = record.approved === hash
    record.approved = hash
    if (!sameApproval || record.approvedAt === undefined) record.approvedAt = now
    delete record.changedHash
    delete record.changedAt
    this.data.entries[workflowId] = record
    this.prunePins(workflowId, read.workflow)
    this.save()
    this.deps.changed?.()
    return this.entryOf(read, record.source)
  }

  remove(workflowId: string): Promise<void> {
    return this.queued(() => this.removeNow(workflowId))
  }

  private async removeNow(workflowId: string): Promise<void> {
    if (!ID.test(workflowId)) throw notFound(t('workflow.notFound'))
    const origin = this.data.entries[workflowId]?.origin
    if (origin?.kind === 'plugin') {
      throw new HostError('restricted', t('plugins.fromPlugin', { plugin: origin.plugin }))
    }
    await this.removeWorkflowFiles(workflowId)
    await rm(this.approvedFileOf(workflowId), { force: true })
    await rm(this.pendingFileOf(workflowId), { force: true })
    await this.replaced.dropAll(workflowId)
    this.approvedSynced.delete(workflowId)
    delete this.data.entries[workflowId]
    delete this.data.pins[workflowId]
    this.save()
    this.deps.changed?.()
  }

  setPin(workflowId: string, stepId: string, pick: StepPick | null): Promise<WorkflowEntry> {
    return this.queued(async () => {
      const { entry } = await this.read(workflowId)
      if (!entry.workflow?.steps.some((step) => step.id === stepId && step.by === 'agent')) {
        throw invalidParams(t('workflow.noSuchStep'))
      }
      const pins = { ...(this.data.pins[workflowId] ?? {}) }
      if (pick === null) delete pins[stepId]
      else pins[stepId] = { ...pick }
      if (Object.keys(pins).length === 0) delete this.data.pins[workflowId]
      else this.data.pins[workflowId] = pins
      this.save()
      this.deps.changed?.()
      return { ...entry, pins }
    })
  }

  /** 切换单条工作流的启用/隐藏状态（#2853）；停用后新建会话与 Agent 建议自动过滤。 */
  setEnabled(workflowId: string, enabled: boolean): Promise<WorkflowEntry> {
    return this.queued(async () => {
      const read = await this.readOne(workflowId)
      if (read.text === null && !this.data.entries[workflowId]) {
        throw notFound(t('workflow.notFound'))
      }
      const now = this.now()
      const record: LibraryRecord = this.data.entries[workflowId] ?? {
        source: 'user',
        origin: null,
        addedAt: now,
        approved: null,
      }
      if (enabled) delete record.disabled
      else record.disabled = true
      this.data.entries[workflowId] = record
      this.save()
      this.deps.changed?.()
      return this.entryOf(read, record.source)
    })
  }

  /** Adds a file from GitHub or the user's computer, unapproved. */
  async add(source: WorkflowAddSource): Promise<WorkflowEntry> {
    if (source.kind === 'url') {
      const raw = githubRawUrl(source.url)
      if (raw === null) throw invalidParams(t('workflow.notGithub'))
      const text = await this.download(raw)
      return this.queued(() => this.write(text, 'github', { kind: 'github', url: source.url }))
    }
    return this.queued(() => this.write(source.text, 'file', { kind: 'file', name: source.name }))
  }

  /**
   * Creates or overwrites a user-authored workflow YAML from the editor and optionally approves
   * the saved revision. Invalid YAML is refused before modifying or creating any file on disk.
   * Plugin-owned workflows remain read-only.
   */
  saveUserWorkflow(params: WorkflowSaveParams): Promise<WorkflowSaveResult> {
    return this.queued(() => this.saveUserFile(params))
  }

  private async saveUserFile(params: WorkflowSaveParams): Promise<WorkflowSaveResult> {
    const { text, approve } = params
    if (Buffer.byteLength(text, 'utf8') > WORKFLOW_FILE_BYTES) {
      throw invalidParams(t('workflow.tooLarge'))
    }
    const parsed = parseWorkflow(text, this.deps.log)
    if (!parsed.workflow) {
      const problem = parsed.problems[0]
      throw invalidParams(
        problem
          ? `${problem.at ? `${problem.at}: ` : ''}${problemText(problem)}`
          : t('workflow.invalid'),
      )
    }
    let id = params.workflowId
    const now = this.now()
    if (id !== undefined) {
      if (!ID.test(id)) throw notFound(t('workflow.notFound'))
      const existing = await this.readOne(id)
      const record = this.data.entries[id]
      if (existing.text === null && !record) throw notFound(t('workflow.notFound'))
      if (record?.origin?.kind === 'plugin') {
        throw new HostError('restricted', t('plugins.fromPlugin', { plugin: record.origin.plugin }))
      }
      await mkdir(this.deps.dir, { recursive: true })
      await this.overwrite(existing, text)
      const nextRecord: LibraryRecord = record ?? {
        source: 'user',
        origin: null,
        addedAt: now,
        approved: null,
      }
      this.markReplaced(nextRecord, text)
      this.data.entries[id] = nextRecord
    } else {
      id = await this.publishNew(parsed.workflow.name, text)
      this.data.entries[id] = { source: 'user', origin: null, addedAt: now, approved: null }
    }

    const saved = await this.readOne(id)
    const record = this.data.entries[id]!
    if (approve && saved.workflow) {
      await this.keepApproved(id, text)
      this.approvedSynced.set(id, saved.hash)
      record.approved = saved.hash
      record.approvedAt = now
      delete record.changedHash
      delete record.changedAt
      this.prunePins(id, saved.workflow)
    }
    this.save()
    this.deps.changed?.()
    const entry = this.entryOf(saved, record.source)
    return { entry, text, problems: entry.problems }
  }

  /** The Kettu Marketplace's listings the library has a workflow of. */
  listingIds(): string[] {
    return Object.values(this.data.entries).flatMap((record) =>
      record.origin?.kind === 'community' ? [record.origin.listingId] : [],
    )
  }

  /**
   * Writes a listing's workflow, unapproved, as a new workflow, or brings it to the one of it the
   * library has, beside a file that is approved or may hold the user's edits. One that does not
   * read is refused with why and nothing is written.
   */
  async installListing(
    text: string,
    origin: CommunityOrigin,
  ): Promise<{ entry: WorkflowEntry; updated: boolean }> {
    if (Buffer.byteLength(text, 'utf8') > WORKFLOW_FILE_BYTES)
      throw invalidParams(t('workflow.tooLarge'))
    const read = parseWorkflow(text, this.deps.log)
    if (!read.workflow) {
      const problem = read.problems[0]
      throw invalidParams(
        t('workflow.listingProblem', {
          problem: problem ? `${problem.at} ${problemText(problem)}`.trim() : '',
        }),
      )
    }
    return this.queued(async () => {
      const id = Object.entries(this.data.entries).find(
        ([, record]) =>
          record.origin?.kind === 'community' && record.origin.listingId === origin.listingId,
      )?.[0]
      if (id === undefined)
        return { entry: await this.write(text, 'community', origin), updated: false }
      await this.replaceOrStage(id, this.data.entries[id]!, text, { ...origin })
      this.save()
      this.deps.changed?.()
      return { entry: (await this.read(id)).entry, updated: true }
    })
  }

  /**
   * Writes a plugin's workflow as a new one, unapproved, or brings it to the one it has by that
   * name, beside a file that is approved or may hold the user's edits. Resolves to its id.
   */
  installPlugin(text: string, origin: PluginOrigin): Promise<string> {
    return this.queued(() => this.installPluginNow(text, origin))
  }

  private async installPluginNow(text: string, origin: PluginOrigin): Promise<string> {
    if (Buffer.byteLength(text, 'utf8') > WORKFLOW_FILE_BYTES)
      throw invalidParams(t('workflow.tooLarge'))
    const id = Object.entries(this.data.entries).find(
      ([, record]) =>
        record.origin?.kind === 'plugin' &&
        record.origin.pluginId === origin.pluginId &&
        record.origin.name === origin.name,
    )?.[0]
    if (id === undefined) return (await this.write(text, 'plugin', origin)).id
    await this.replaceOrStage(id, this.data.entries[id]!, text, { ...origin })
    this.save()
    this.deps.changed?.()
    return id
  }

  /** A lost inventory leaves no old package to reapply. Keep this plugin's files until the batch succeeds. */
  recoverPlugin(
    pluginId: string,
    items: { text: string; origin: PluginOrigin }[],
  ): Promise<string[]> {
    return this.queued(async () => {
      const owned = () =>
        Object.keys(this.data.entries).filter((id) => {
          const origin = this.data.entries[id]!.origin
          return origin?.kind === 'plugin' && origin.pluginId === pluginId
        })
      const before = new Map(
        owned().map((id) => [
          id,
          structuredClone({ record: this.data.entries[id]!, pins: this.data.pins[id] }),
        ]),
      )
      if (!before.size && !items.length) return []
      await mkdir(this.deps.dir, { recursive: true })
      const dir = await mkdtemp(path.join(this.deps.dir, '.recovery-'))
      const copies = new Map<string, string | null>()
      const retired: string[] = []
      let keep = false
      try {
        for (const id of before.keys()) {
          const files = await this.matchingFilesOf(id)
          if (!files.length) files.push(this.fileOf(id))
          for (const file of [...files, this.pendingFileOf(id), this.approvedFileOf(id)]) {
            const copy = path.join(dir, String(copies.size))
            try {
              await copyFile(file, copy)
              copies.set(file, copy)
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
              copies.set(file, null)
            }
          }
        }
        try {
          const ids = []
          for (const { text, origin } of items) ids.push(await this.installPluginNow(text, origin))
          await this.removePluginNow(
            pluginId,
            items.map((item) => item.origin.name),
            retired,
          )
          for (const id of retired)
            await this.replaced
              .dropAll(id)
              .catch(() => this.deps.log('warn', 'Could not discard old workflow copies'))
          return ids
        } catch (error) {
          for (const id of owned()) {
            if (before.has(id)) continue
            try {
              await this.removeWorkflowFiles(id)
            } catch {
              // Sync must still recognize the leftover file as plugin-owned.
              keep = true
              continue
            }
            delete this.data.entries[id]
            delete this.data.pins[id]
          }
          for (const [file, copy] of copies) {
            const restore = copy ? renameWithRetry(copy, file) : rm(file, { force: true })
            await restore.catch(() => {
              keep = true
            })
          }
          for (const [id, { record, pins }] of before) {
            this.data.entries[id] = record
            if (pins) this.data.pins[id] = pins
            this.approvedSynced.delete(id)
          }
          this.save()
          this.deps.changed?.()
          throw error
        }
      } finally {
        if (keep) this.deps.log('warn', 'Could not restore every workflow; kept recovery files')
        else
          await rm(dir, { recursive: true, force: true }).catch(() =>
            this.deps.log('warn', 'Could not discard workflow recovery files'),
          )
      }
    })
  }

  /** Removes a plugin's workflows, but for those it names in `keep`. */
  removePlugin(pluginId: string, keep: readonly string[] = []): Promise<void> {
    return this.queued(() => this.removePluginNow(pluginId, keep))
  }

  private async removePluginNow(
    pluginId: string,
    keep: readonly string[],
    retired?: string[],
  ): Promise<void> {
    let removed = false
    for (const [id, record] of Object.entries(this.data.entries)) {
      const { origin } = record
      if (origin?.kind !== 'plugin' || origin.pluginId !== pluginId) continue
      if (keep.includes(origin.name)) continue
      await this.removeWorkflowFiles(id)
      await rm(this.approvedFileOf(id), { force: true })
      await rm(this.pendingFileOf(id), { force: true })
      if (retired) retired.push(id)
      else await this.replaced.dropAll(id)
      this.approvedSynced.delete(id)
      delete this.data.entries[id]
      delete this.data.pins[id]
      removed = true
    }
    if (!removed) return
    this.save()
    this.deps.changed?.()
  }

  /** A plugin was turned on or off, which changes whether its workflows can be used. */
  pluginChanged(): void {
    this.deps.changed?.()
  }

  /** Ids of read-only workflows installed by plugins (excluded from cloud sync export). */
  pluginWorkflowIds(): string[] {
    return Object.entries(this.data.entries)
      .filter(([, record]) => record.source === 'plugin' || record.origin?.kind === 'plugin')
      .map(([id]) => id)
  }

  /**
   * Refreshes the library after cloud sync writes or removes user workflow files on disk,
   * cleaning up stale metadata/approved snapshots for deleted non-plugin workflows and notifying UI.
   */
  syncRefresh(deletedIds: readonly string[] = []): Promise<void> {
    const ids = [...deletedIds]
    return this.queued(async () => {
      let dirty = false
      for (const rawId of ids) {
        const id = rawId.toLowerCase()
        if (!ID.test(id)) continue
        const record = this.data.entries[id]
        if (record?.origin?.kind === 'plugin' || record?.source === 'plugin') continue
        await rm(this.approvedFileOf(id), { force: true }).catch(() => {})
        await rm(this.pendingFileOf(id), { force: true }).catch(() => {})
        await this.replaced.dropAll(id).catch(() => {})
        this.approvedSynced.delete(id)
        if (id in this.data.entries) {
          delete this.data.entries[id]
          dirty = true
        }
        if (id in this.data.pins) {
          delete this.data.pins[id]
          dirty = true
        }
      }
      if (dirty) this.save()
      this.deps.changed?.()
    })
  }

  /**
   * Reads a GitHub workflow again; a changed file waits for approval, beside the approved one while
   * there is one. Resolves to whether it changed.
   */
  async update(workflowId: string): Promise<{ entry: WorkflowEntry; changed: boolean }> {
    const origin = this.data.entries[workflowId]?.origin
    if (origin?.kind !== 'github') throw invalidParams(t('workflow.notFromGithub'))
    const raw = githubRawUrl(origin.url)
    if (raw === null) throw invalidParams(t('workflow.notGithub'))
    const text = await this.download(raw)
    return this.queued(() => this.updateTo(workflowId, origin.url, text))
  }

  private async updateTo(
    workflowId: string,
    url: string,
    text: string,
  ): Promise<{ entry: WorkflowEntry; changed: boolean }> {
    // The workflow may have been removed, or its id taken by another, during the download.
    const record = this.data.entries[workflowId]
    if (record?.origin?.kind !== 'github' || record.origin.url !== url) {
      throw notFound(t('workflow.notFound'))
    }
    const current = await this.readOne(workflowId)
    if (current.text === text) {
      if (record.pending || record.kept || record.installed !== current.hash) {
        await this.replaceOrStage(workflowId, record, text, record.origin)
        this.save()
        this.deps.changed?.()
      }
      return { entry: this.entryOf(current, record.source), changed: false }
    }
    if (Buffer.byteLength(text, 'utf8') > WORKFLOW_FILE_BYTES)
      throw invalidParams(t('workflow.tooLarge'))
    const before = record.pending?.hash ?? null
    const outcome = await this.replaceOrStage(workflowId, record, text, record.origin)
    this.save()
    this.deps.changed?.()
    const changed =
      outcome === 'replaced' || (outcome === 'staged' && record.pending?.hash !== before)
    return { entry: (await this.read(workflowId)).entry, changed }
  }

  /**
   * A workflow an agent wrote, saved for the user to approve. One that does not read is refused with
   * its problems, so the agent can fix it.
   */
  async create(
    text: string,
    by: { sessionId: string; agentId: AgentId },
  ): Promise<WorkflowEntry | { problems: WorkflowProblem[] }> {
    const read = parseWorkflow(text, this.deps.log)
    if (!read.workflow) return { problems: read.problems }
    const tools = toolProblems(read.workflow, this.deps.knownTools())
    if (tools.length > 0) return { problems: tools }
    return this.queued(() => this.write(text, 'agent', { kind: 'agent', ...by }))
  }

  /**
   * Writes a new workflow's file under the first free id for its name and resolves to the id. A
   * file something else put there since the library was read is never replaced: the next id is tried.
   */
  private async publishNew(name: string, text: string): Promise<string> {
    const existing = await this.readLibrary()
    if (existing.length >= MAX_LIBRARY) throw new HostError('restricted', t('workflow.libraryFull'))
    const taken = new Set(existing.map((r) => r.id))
    const base = workflowSlug(name)
    await mkdir(this.deps.dir, { recursive: true })
    let id = base
    for (let n = 2; ; n++) {
      if (!taken.has(id)) {
        try {
          await writeFileAtomicExclusive(this.fileOf(id), text)
          return id
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
      }
      id = `${base}-${n}`.slice(0, WORKFLOW_ID_CHARS)
    }
  }

  /** Writes a workflow's file in place of what was read, refused when a file appeared since. */
  private async overwrite(read: Read, text: string): Promise<void> {
    const gone = read.text === null && read.problems.length === 0
    if (!gone) return writeFileAtomic(read.file, text)
    try {
      await writeFileAtomicExclusive(read.file, text)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      throw new HostError('conflict', t('workflow.changedSinceShown'))
    }
  }

  /** Adds a workflow; call it only inside the queue. */
  private async write(
    text: string,
    source: WorkflowSource,
    origin: WorkflowOrigin,
  ): Promise<WorkflowEntry> {
    if (Buffer.byteLength(text, 'utf8') > WORKFLOW_FILE_BYTES)
      throw invalidParams(t('workflow.tooLarge'))
    const read = parseWorkflow(text, this.deps.log)
    const id = await this.publishNew(
      read.workflow?.name ?? path.parse(origin.kind === 'file' ? origin.name : '').name,
      text,
    )
    this.data.entries[id] = {
      source,
      origin,
      addedAt: this.now(),
      approved: null,
      installed: workflowHash(text),
    }
    this.save()
    this.deps.changed?.()
    return (await this.read(id)).entry
  }

  private async download(url: string): Promise<string> {
    const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS)
    const failed = (error: unknown, answer?: Response): HostError => {
      const failure = downloadFailure(error, url, answer)
      return downloadHostError(t('workflow.downloadFailed', { error: failure.message }), failure)
    }
    let response: Response
    try {
      response = await this.fetch(url, { signal, headers: { accept: 'text/plain' } })
    } catch (error) {
      throw failed(error)
    }
    if (!response.ok) {
      throw new HostError('not_found', t('workflow.downloadStatus', { status: response.status }))
    }
    const length = Number(response.headers.get('content-length') ?? 0)
    if (length > WORKFLOW_FILE_BYTES) throw invalidParams(t('workflow.tooLarge'))
    const text = await response.text().catch((error: unknown) => {
      throw failed(error, response)
    })
    if (Buffer.byteLength(text, 'utf8') > WORKFLOW_FILE_BYTES)
      throw invalidParams(t('workflow.tooLarge'))
    return text
  }

  // The files.

  private fileOf(id: string): string {
    return path.join(this.deps.dir, `${id}.yaml`)
  }

  private approvedFileOf(id: string): string {
    return path.join(this.approvedDir, `${id}.yaml`)
  }

  private pendingFileOf(id: string): string {
    return path.join(this.pendingDir, `${id}.yaml`)
  }

  /**
   * Takes the text a workflow's source has now, for an update from any source. A new version waits
   * beside a file that was approved or may hold the user's edits; only a file that is gone, or that
   * its source wrote and nobody approved or edited, is replaced. A text the source already wrote
   * or the user kept their file over is nothing new.
   */
  private async replaceOrStage(
    id: string,
    record: LibraryRecord,
    text: string,
    origin: WorkflowOrigin | null,
  ): Promise<'same' | 'staged' | 'replaced'> {
    const nextHash = workflowHash(text)
    const current = await this.readOne(id)
    const gone = current.text === null && current.problems.length === 0
    const untouched = record.approved === null && current.hash === record.installed
    if (gone || (untouched && nextHash !== current.hash)) {
      await mkdir(this.deps.dir, { recursive: true })
      await this.overwrite(current, text)
      await this.dropPending(id, record)
      delete record.kept
      record.origin = origin
      record.installed = nextHash
      this.markReplaced(record, text)
      return 'replaced'
    }
    // Without a record of what the source wrote, the approved text stands for it.
    if (nextHash === current.hash || nextHash === (record.installed ?? record.approved)) {
      await this.dropPending(id, record)
      if (nextHash === current.hash) delete record.kept
      record.origin = origin
      record.installed = nextHash
      return 'same'
    }
    if (nextHash === record.kept?.hash) {
      await this.dropPending(id, record)
      record.kept = { ...record.kept, origin }
      return 'same'
    }
    await mkdir(this.pendingDir, { recursive: true })
    await writeFileAtomic(this.pendingFileOf(id), text)
    const at = record.pending?.hash === nextHash ? record.pending.at : this.now()
    record.pending = { hash: nextHash, origin, at }
    return 'staged'
  }

  private async dropPending(id: string, record: LibraryRecord): Promise<void> {
    if (!record.pending) return
    delete record.pending
    await rm(this.pendingFileOf(id), { force: true })
  }

  /** The waiting version's text, only while it still has the hash it arrived with. */
  private async readPendingText(id: string, hash: string): Promise<string | null> {
    if (!ID.test(id) || !HASH.test(hash)) return null
    try {
      const file = this.pendingFileOf(id)
      if ((await stat(file)).size > WORKFLOW_FILE_BYTES) return null
      const text = await readFile(file, 'utf8')
      return workflowHash(text) === hash ? text : null
    } catch {
      return null
    }
  }

  private async readPending(
    id: string,
    record: LibraryRecord,
    read: Read,
  ): Promise<PendingWorkflowRead | null> {
    const pending = this.pendingOf(record, read)
    if (!pending) return null
    const text = await this.readPendingText(id, pending.hash)
    if (text === null) return null
    return { ...pending, text, ...this.checkPending(text) }
  }

  /** A waiting version's text as a workflow, with all that keeps it from being approved. */
  private checkPending(text: string): Pick<PendingWorkflowRead, 'workflow'> & {
    problems: WorkflowProblem[]
  } {
    const { workflow, problems } = parseWorkflow(text, this.deps.log)
    return {
      workflow,
      problems: workflow ? toolProblems(workflow, this.deps.knownTools()) : problems,
    }
  }

  private pendingOf(record: LibraryRecord | undefined, read: Read): PendingWorkflowVersion | null {
    const pending = record?.pending
    if (!pending) return null
    const edited = this.editedOf(record, read)
    return {
      ...(edited !== undefined ? { edited } : {}),
      keepable: true,
      hash: pending.hash,
      version: pending.origin?.kind === 'community' ? pending.origin.version : null,
      at: pending.at,
    }
  }

  /**
   * Whether the file holds changes of the user's that a waiting version would replace, by its
   * content; undefined when an older record does not say what its source wrote.
   */
  private editedOf(record: LibraryRecord, read: Read): boolean | undefined {
    const gone = read.text === null && read.problems.length === 0
    if (gone || read.hash === record.pending?.hash) return false
    if (record.installed !== undefined) return read.hash !== record.installed
    if (record.approved === null) return undefined
    if (read.hash !== record.approved) return true
    // What was approved after the version arrived is not that version, so it is the user's edit.
    if (record.pending && (record.approvedAt ?? 0) > record.pending.at) return true
    return undefined
  }

  /**
   * Keeps a copy of the file as it is now, when the user may have edited it; null when they did
   * not. A copy that cannot be kept refuses the approval, so nothing is replaced.
   */
  private async keepEdited(id: string, record: LibraryRecord, by: string): Promise<string | null> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const read = await this.readOne(id)
      if (this.editedOf(record, read) === false) return null
      try {
        const copyId = await this.replaced.keep(id, read.file, {
          by,
          record,
          pins: this.data.pins[id] ?? {},
          approvedText:
            record.approved === null ? null : await this.readApprovedText(id, record.approved),
        })
        // A file saved again while it was copied is copied again.
        if (await this.replaced.matches(id, copyId, read.file)) return copyId
        await this.replaced.drop(id, copyId)
      } catch (error) {
        throw new HostError(
          'unavailable',
          t('workflow.copyFailed', { error: (error as Error).message }),
        )
      }
    }
    throw new HostError('conflict', t('workflow.changedSinceShown'))
  }

  /** Puts a kept copy back with the approval and the waiting version it was replaced under. */
  private async putBack(id: string, copyId: string): Promise<void> {
    const record = this.data.entries[id]
    const state = record && ID.test(id) ? await this.replaced.state(id, copyId) : null
    if (!record || !state) throw notFound(t('workflow.undoGone'))
    const before = parseWorkflowsFile({
      entries: { [id]: state.record },
      pins: { [id]: state.pins },
    })
    const old = typeof before === 'string' ? undefined : before.entries[id]
    if (typeof before === 'string' || !old) throw notFound(t('workflow.undoGone'))
    const current = await this.readOne(id)
    if (current.text === null || current.hash !== state.by) {
      throw new HostError('conflict', t('workflow.undoChanged'))
    }
    // A still newer version that arrived since stays the one waiting.
    const newer = record.pending
    if (!newer && old.pending) {
      await mkdir(this.pendingDir, { recursive: true })
      await writeFileAtomic(this.pendingFileOf(id), current.text)
    }
    this.approvedSynced.delete(id)
    if (state.approvedText !== null) await this.keepApproved(id, state.approvedText)
    await this.replaced.putBack(id, copyId, current.file)
    const restored: LibraryRecord = { ...old }
    if (newer) restored.pending = newer
    if (record.disabled) restored.disabled = true
    else delete restored.disabled
    this.data.entries[id] = restored
    const pins = { ...before.pins[id], ...this.data.pins[id] }
    if (Object.keys(pins).length > 0) this.data.pins[id] = pins
    this.save()
    await this.replaced.drop(id, copyId).catch(() => {})
    this.deps.changed?.()
  }

  /**
   * Makes the waiting version the workflow's file, as the user approves its hash: refused when
   * the waiting file no longer has that hash, does not read or has problems, and nothing is
   * changed, since it would replace a version that works with one no task can start with. Resolves
   * to the copy kept of a file the user may have edited.
   */
  private async promotePending(id: string, record: LibraryRecord): Promise<string | null> {
    const pending = record.pending!
    const text = await this.readPendingText(id, pending.hash)
    if (text === null) throw new HostError('conflict', t('workflow.changedSinceShown'))
    const { workflow, problems } = this.checkPending(text)
    if (!workflow || problems.length > 0) {
      throw invalidParams(unusableText(workflow?.name ?? id, problems))
    }
    await mkdir(this.deps.dir, { recursive: true })
    const target = await this.targetFileOf(id)
    const copyId = await this.keepEdited(id, record, pending.hash)
    try {
      await writeFileAtomic(target, text)
    } catch (error) {
      if (copyId !== null) await this.replaced.drop(id, copyId).catch(() => {})
      throw error
    }
    if (pending.origin) record.origin = pending.origin
    record.installed = pending.hash
    delete record.kept
    await this.dropPending(id, record)
    this.save()
    if (copyId !== null) await this.replaced.prune(id).catch(() => {})
    return copyId
  }

  private async keepApproved(id: string, text: string): Promise<void> {
    await mkdir(this.approvedDir, { recursive: true })
    await writeFileAtomic(this.approvedFileOf(id), text)
  }

  private async readApprovedText(id: string, expectedHash: string): Promise<string | null> {
    if (!ID.test(id) || !HASH.test(expectedHash)) return null
    try {
      const file = this.approvedFileOf(id)
      if ((await stat(file)).size > WORKFLOW_FILE_BYTES) return null
      const text = await readFile(file, 'utf8')
      return workflowHash(text) === expectedHash ? text : null
    } catch {
      return null
    }
  }

  private async readApproved(
    id: string,
    record: LibraryRecord,
    changedAt: number | null,
  ): Promise<ApprovedWorkflow> {
    const hash = record.approved!
    const text = await this.readApprovedText(id, hash)
    const workflow = text === null ? null : parseWorkflow(text, this.deps.log).workflow
    return {
      hash,
      text,
      workflow,
      approvedAt: record.approvedAt ?? null,
      changedAt,
    }
  }

  /**
   * Keeps an approved copy for records saved before snapshots existed, once the matching file is
   * read unchanged, without inventing an approval time.
   */
  private async ensureApprovedSnapshot(read: Read, record: LibraryRecord): Promise<void> {
    if (read.text === null || record.approved === null || record.approved !== read.hash) return
    if (this.approvedSynced.get(read.id) === read.hash) return
    const existing = await this.readApprovedText(read.id, read.hash)
    if (existing !== null) {
      this.approvedSynced.set(read.id, read.hash)
      return
    }
    try {
      await this.keepApproved(read.id, read.text)
      this.approvedSynced.set(read.id, read.hash)
    } catch (error) {
      this.deps.log(
        'warn',
        `Could not keep approved copy of workflow ${read.id}: ${(error as Error).message}`,
      )
    }
  }

  private markReplaced(record: LibraryRecord, text: string): void {
    if (record.approved === null) return
    const nextHash = workflowHash(text)
    if (nextHash === record.approved) {
      delete record.changedHash
      delete record.changedAt
    } else if (record.changedHash !== nextHash || record.changedAt === undefined) {
      record.changedHash = nextHash
      record.changedAt = this.now()
    }
  }

  private changedAtFor(read: Read, record: LibraryRecord): number {
    const now = this.now()
    if (read.mtimeMs !== null) {
      const mtime = Math.trunc(read.mtimeMs)
      if (
        mtime >= 0 &&
        mtime <= now &&
        (record.approvedAt === undefined || mtime >= record.approvedAt)
      ) {
        return mtime
      }
    }
    return now
  }

  private async listWorkflowFileNames(): Promise<string[]> {
    try {
      return (await readdir(this.deps.dir, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && YAML_EXT.test(entry.name))
        .map((entry) => entry.name)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return []
      throw error
    }
  }

  private async matchingFilesOf(id: string): Promise<string[]> {
    if (!ID.test(id)) return []
    let names: string[]
    try {
      names = await this.listWorkflowFileNames()
    } catch {
      return [path.join(this.deps.dir, `${id}.yaml`), path.join(this.deps.dir, `${id}.yml`)]
    }
    const matched = names.filter((name) => fileStemId(name) === id)
    return sortCandidates(id, matched).map((name) => path.join(this.deps.dir, name))
  }

  private async targetFileOf(id: string): Promise<string> {
    const files = await this.matchingFilesOf(id)
    return files[0] ?? this.fileOf(id)
  }

  private async removeWorkflowFiles(id: string): Promise<void> {
    const files = await this.matchingFilesOf(id)
    for (const file of files) {
      await rm(file, { force: true })
    }
  }

  private async readLibrary(): Promise<Read[]> {
    const names = await this.listWorkflowFileNames()
    const byId = new Map<string, string[]>()
    for (const name of names) {
      const id = fileStemId(name)
      if (id === null || id.length > WORKFLOW_ID_CHARS) continue
      const bucket = byId.get(id)
      if (bucket) bucket.push(name)
      else byId.set(id, [name])
    }
    const ids = [...byId.keys()].sort().slice(0, MAX_LIBRARY)
    return Promise.all(
      ids.map((id) =>
        this.readOne(
          id,
          sortCandidates(id, byId.get(id)!).map((name) => path.join(this.deps.dir, name)),
        ),
      ),
    )
  }

  private async readOne(id: string, candidates?: readonly string[]): Promise<Read> {
    const fallbackFile = this.fileOf(id)
    if (!ID.test(id))
      return {
        id,
        file: fallbackFile,
        text: null,
        problems: [],
        workflow: null,
        hash: '',
        mtimeMs: null,
      }
    const files = candidates ?? (await this.matchingFilesOf(id))
    for (const file of files) {
      let info: Stats
      let text: string
      try {
        info = await stat(file)
        if (info.size > WORKFLOW_FILE_BYTES) {
          return {
            id,
            file,
            text: null,
            workflow: null,
            hash: '',
            mtimeMs: Number.isFinite(info.mtimeMs) ? info.mtimeMs : null,
            problems: [
              fileProblem('', 'workflowFile.fileTooLarge', { kb: WORKFLOW_FILE_BYTES / 1024 }),
            ],
          }
        }
        text = await readFile(file, 'utf8')
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT') continue
        return {
          id,
          file,
          text: null,
          workflow: null,
          hash: '',
          mtimeMs: null,
          problems: [
            fileProblem('', 'workflowFile.unreadable', { reason: (error as Error).message }),
          ],
        }
      }
      const read = parseWorkflow(text, this.deps.log)
      return {
        id,
        file,
        text,
        workflow: read.workflow,
        problems: read.problems,
        hash: workflowHash(text),
        mtimeMs: Number.isFinite(info.mtimeMs) ? info.mtimeMs : null,
      }
    }
    return {
      id,
      file: fallbackFile,
      text: null,
      workflow: null,
      hash: '',
      mtimeMs: null,
      problems: [],
    }
  }

  private entryOf(read: Read, source: WorkflowSource): WorkflowEntry {
    const record = this.data.entries[read.id]
    const problems = [...read.problems]
    if (read.text === null && problems.length === 0) {
      problems.push(fileProblem('', 'workflowFile.fileGone'))
    }
    if (read.workflow) {
      problems.push(...toolProblems(read.workflow, this.deps.knownTools(), this.pins(read.id)))
    }
    const from = record?.origin
    if (from?.kind === 'plugin' && this.pluginOff(read.id)) {
      problems.push(fileProblem('', 'workflowFile.pluginOff', { plugin: from.plugin }))
    }
    const approval: WorkflowEntry['approval'] =
      record?.approved == null ? 'pending' : record.approved === read.hash ? 'approved' : 'changed'
    let changedAt: number | null = null
    if (record && record.approved !== null) {
      if (approval === 'changed') {
        if (record.changedHash !== read.hash || record.changedAt === undefined) {
          record.changedHash = read.hash
          record.changedAt = this.changedAtFor(read, record)
          this.save()
        }
        changedAt = record.changedAt
      } else if (record.changedHash !== undefined || record.changedAt !== undefined) {
        delete record.changedHash
        delete record.changedAt
        this.save()
      }
    }
    const edited = record && this.editedOf(record, read)
    const kept = record?.kept
    return {
      id: read.id,
      source,
      workflow: read.workflow,
      name: read.workflow?.name ?? read.id,
      problems: problems.map((problem) => ({ at: problem.at, message: problemText(problem) })),
      approval,
      hash: read.hash,
      origin: record?.origin ?? null,
      file: read.file,
      addedAt: record?.addedAt ?? null,
      approvedAt: record?.approved != null ? (record.approvedAt ?? null) : null,
      changedAt,
      pins: this.livePins(read.id, read.workflow, approval === 'approved'),
      enabled: record?.disabled !== true,
      ...(edited !== undefined ? { edited } : {}),
      pending: this.pendingOf(record, read),
      ...(kept
        ? { kept: { version: kept.origin?.kind === 'community' ? kept.origin.version : null } }
        : {}),
    }
  }

  private pluginOff(workflowId: string): boolean {
    const from = this.data.entries[workflowId]?.origin
    return from?.kind === 'plugin' && this.deps.pluginOn?.(from.pluginId) === false
  }

  /**
   * Removes pins for steps that no longer exist (or became manual `by: you`) in `workflow`,
   * preserving every surviving step's local pin across workflow upgrades.
   */
  private prunePins(workflowId: string, workflow: Workflow): boolean {
    const pins = this.data.pins[workflowId]
    if (!pins) return false
    const kept: Record<string, StepPick> = {}
    let dropped = false
    for (const [stepId, pick] of Object.entries(pins)) {
      if (workflow.steps.some((step) => step.id === stepId && step.by === 'agent')) {
        kept[stepId] = pick
      } else {
        dropped = true
      }
    }
    if (!dropped) return false
    if (Object.keys(kept).length === 0) delete this.data.pins[workflowId]
    else this.data.pins[workflowId] = kept
    return true
  }

  /**
   * The workflow's pins: while an upgraded file awaits approval (`prune === false`), all saved
   * pins stay intact so the Diff card can show which pins survive vs drop and reverts lose nothing.
   */
  private livePins(
    workflowId: string,
    workflow: Workflow | null,
    prune = true,
  ): Record<string, StepPick> {
    const pins = this.data.pins[workflowId]
    if (!pins || !workflow) return { ...(pins ?? {}) }
    if (!prune) return { ...pins }
    if (this.prunePins(workflowId, workflow)) {
      this.save()
    }
    return { ...(this.data.pins[workflowId] ?? {}) }
  }

  private save(): void {
    this.deps.file.save(this.data)
  }
}
