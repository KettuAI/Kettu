// agy's sub-agents as Kettu's. agy 1.5.15 starts one with `invoke_subagent`, whose call ends at once
// and says nothing of the child over ACP, even to a client that declares `subagents`; the turn that
// started it stays open until the child reports back with `send_message`. agy keeps each child in
// its conversation store under the parent's session id, with its run status. A `session/load` of a
// running child on the parent's own process streams the child's updates from then on and asks a
// question it waits on again, tied to the child's session; of a finished child, it replays it. So
// Kettu reads the store while a session's turn starts or messages sub-agents and while its children
// run, shows each child it finds as a sub-agent, and loads it in the parent's process.

import os from 'node:os'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type * as acp from '@agentclientprotocol/sdk/unstable'
import {
  inferSwarmWorkerRole,
  normalizeSwarmWorkspaceMode,
  parseSwarmMentions,
  type SwarmMemberInfo,
  type SwarmMemberState,
  type SwarmSnapshot,
  type SwarmWorkspaceMode,
} from '@shared/swarm'
import type { SessionTarget } from '../connection'
import { addEntry, toLf, type MapperOutput, type SubagentState } from '../session-updates'
import { compareVersions } from '../versions'
import {
  BACKGROUND_AGY_SQLITE_OPTIONS,
  sqliteWalStatSignature,
  statSqliteWithWal,
  withAgySqliteReadOnly,
} from './agy-sqlite'
import { DEFAULT_AGY_APP_DATA_DIR, isSafeAgyAppDataDir } from './agy-store'
import { expandSwarmAddNames } from './agy-swarm'

export const AGY_SUBAGENTS_VERSION = '1.5.15'

// Where a `session/load` names the session whose process runs the one it opens, as the session
// router reads it.
export const PARENT_SESSION_META = 'sh.kettu/parent-session'

/** Whether Kettu follows agy's sub-agents: a version they were measured on. */
export function followsSubagents(version: string | null): boolean {
  return version !== null && compareVersions(version, AGY_SUBAGENTS_VERSION) >= 0
}

/** A child agy keeps in its store. */
export interface AgyChild {
  id: string
  parentId: string
  /** agy's run status, such as `CASCADE_RUN_STATUS_RUNNING`. */
  status: string
  killed: boolean
  /** The type it was started as, such as `self` or `teamwork`. */
  agent: string
  title: string
}

/** The children of `parentIds` in agy's store, in the order agy started them. */
export type AgyStore = (parentIds: readonly string[]) => Promise<AgyChild[]>

// agy's tools that start, message or stop sub-agents, after which its store is read.
const SUBAGENT_TOOLS: ReadonlySet<string> = new Set([
  'invoke_subagent',
  'send_message',
  'manage_subagents',
  'swarm',
  'post_message',
  'swarm_wait',
  'run_workflow',
])
const RUNNING: ReadonlySet<string> = new Set([
  'CASCADE_RUN_STATUS_RUNNING',
  'CASCADE_RUN_STATUS_BUSY',
  'CASCADE_RUN_STATUS_CANCELING',
])
const IDLE = 'CASCADE_RUN_STATUS_IDLE'
/** The type agy gives a child started as a copy of its parent, which names nothing. */
const SELF = 'self'

/** How soon the store is read after such a call, and how often while the work runs. */
export const FIRST_READ_MS = 300
export const READ_MS = 1_000
/** Consecutive non-RUNNING SQLite polls required before marking a running subagent ended. */
export const NON_RUNNING_CONFIRM_POLLS = 2
/** Grace period after live ACP child activity during which a non-RUNNING SQLite read is deferred. */
export const CHILD_ACTIVITY_GRACE_MS = 2_000
/** 连续无子代理状态变化时的轮询退避阶梯（毫秒）：1s -> 2s -> 4s -> 6s。 */
export const IDLE_BACKOFF_MS = [1_000, 2_000, 4_000, 6_000] as const
/** 遭遇 SQLITE_BUSY 或读取异常时的轮询退避阶梯（毫秒，上限 8s）：1s -> 2s -> 4s -> 8s。 */
export const ERROR_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000] as const
/** How far below a session a replay looks for children of children. */
const REPLAY_DEPTH = 4
const DESCRIPTION_LIMIT = 200
const STORE_CACHE_FILE_LIMIT = 32
const STORE_CACHE_PARENTS_LIMIT = 32

interface ChildrenFileCacheEntry {
  statSig: string
  /** 规范化（去重排序）后的 parentIds 键 -> 上次查询结果。 */
  byParents: Map<string, AgyChild[]>
}

const childrenFileCache = new Map<string, ChildrenFileCacheEntry>()

function touchChildrenFileCache(
  file: string,
  entry: ChildrenFileCacheEntry,
): ChildrenFileCacheEntry {
  childrenFileCache.delete(file)
  childrenFileCache.set(file, entry)
  while (childrenFileCache.size > STORE_CACHE_FILE_LIMIT) {
    const oldest = childrenFileCache.keys().next().value
    if (oldest === undefined) break
    childrenFileCache.delete(oldest)
  }
  return entry
}

function parentIdsCacheKey(parentIds: readonly string[]): string {
  return [...new Set(parentIds)].sort().join('\0')
}

function cloneChildren(rows: readonly AgyChild[]): AgyChild[] {
  return rows.map((row) => ({ ...row }))
}

/** agy's conversation store, under the home folder (1.5.15). */
export function agyStoreFile(home = os.homedir(), appDataDir = DEFAULT_AGY_APP_DATA_DIR): string {
  const dir = isSafeAgyAppDataDir(appDataDir) ? appDataDir : DEFAULT_AGY_APP_DATA_DIR
  return path.join(home, '.gemini', dir, 'conversation_summaries.db')
}

/** agy's conversation store directly under an explicit `--gemini-dir` folder. */
export function agyStoreFileInGeminiDir(
  geminiDir: string,
  appDataDir = DEFAULT_AGY_APP_DATA_DIR,
): string {
  const dir = isSafeAgyAppDataDir(appDataDir) ? appDataDir : DEFAULT_AGY_APP_DATA_DIR
  return path.join(geminiDir, dir, 'conversation_summaries.db')
}

async function readChildrenFromFile(
  file: string,
  parentIds: readonly string[],
): Promise<AgyChild[]> {
  const statInfo = await statSqliteWithWal(file).catch(() => null)
  if (!statInfo) {
    childrenFileCache.delete(file)
    return []
  }
  const statSig = sqliteWalStatSignature(statInfo)
  const parentsKey = parentIdsCacheKey(parentIds)
  let entry = childrenFileCache.get(file)
  if (entry && entry.statSig === statSig) {
    touchChildrenFileCache(file, entry)
    const cached = entry.byParents.get(parentsKey)
    if (cached) return cloneChildren(cached)
  } else {
    entry = undefined
  }

  const read = (db: DatabaseSync) => {
    const placeholders = parentIds.map(() => '?').join(', ')
    const rows = db
      .prepare(
        `SELECT conversation_id, parent_conversation_id, status, killed, agent_name, title
         FROM conversation_summaries
         WHERE parent_conversation_id IN (${placeholders})
         ORDER BY rowid`,
      )
      .all(...parentIds)
    const byId = new Map<string, AgyChild>()
    for (const row of rows) {
      const id = row.conversation_id
      const parentId = row.parent_conversation_id
      if (typeof id !== 'string' || typeof parentId !== 'string' || id === '') continue
      byId.set(id, {
        id,
        parentId,
        status: typeof row.status === 'string' ? row.status : '',
        killed: row.killed === 1 || row.killed === 1n,
        agent: typeof row.agent_name === 'string' ? row.agent_name : '',
        title: typeof row.title === 'string' ? row.title : '',
      })
    }

    // 补充查询 conversation_parents 表（部分旁路提问或子会话的父子关系只写在该表）。
    try {
      const linked = db
        .prepare(
          `SELECT cp.conversation_id, cp.parent_id, cs.status, cs.killed, cs.agent_name, cs.title
           FROM conversation_parents cp
           LEFT JOIN conversation_summaries cs ON cs.conversation_id = cp.conversation_id
           WHERE cp.parent_id IN (${placeholders})`,
        )
        .all(...parentIds)
      for (const row of linked) {
        const id = row.conversation_id
        const parentId = row.parent_id
        if (typeof id !== 'string' || typeof parentId !== 'string' || id === '' || byId.has(id)) {
          continue
        }
        byId.set(id, {
          id,
          parentId,
          status: typeof row.status === 'string' ? row.status : '',
          killed: row.killed === 1 || row.killed === 1n,
          agent: typeof row.agent_name === 'string' ? row.agent_name : '',
          title: typeof row.title === 'string' ? row.title : '',
        })
      }
    } catch {
      // 旧库不含 conversation_parents 表时静默忽略。
    }

    return [...byId.values()]
  }
  const result = await withAgySqliteReadOnly(file, read, BACKGROUND_AGY_SQLITE_OPTIONS)
  if (result === null) return []
  const targetEntry = entry ?? touchChildrenFileCache(file, { statSig, byParents: new Map() })
  targetEntry.byParents.delete(parentsKey)
  targetEntry.byParents.set(parentsKey, cloneChildren(result))
  while (targetEntry.byParents.size > STORE_CACHE_PARENTS_LIMIT) {
    const oldest = targetEntry.byParents.keys().next().value
    if (oldest === undefined) break
    targetEntry.byParents.delete(oldest)
  }
  return result
}

/**
 * Reads agy's store as a read-only connection, which takes agy's write-ahead log as it is and never
 * writes the database. A lookup in a table of one row per conversation takes about a millisecond,
 * so it runs in the host; a store agy holds locked uses `BACKGROUND_AGY_SQLITE_OPTIONS` for bounded
 * busy waits and async backoff retries before rejecting, leaving callers to read it again on the
 * next poll.
 */
export function agyStore(
  file = agyStoreFile(),
  fileForParent?: (parentId: string) => string | undefined,
): AgyStore {
  return async (parentIds) => {
    if (parentIds.length === 0) return []
    if (!fileForParent) return readChildrenFromFile(file, parentIds)
    const groups = new Map<string, string[]>()
    for (const parentId of parentIds) {
      const target = fileForParent(parentId) ?? file
      let list = groups.get(target)
      if (!list) {
        list = []
        groups.set(target, list)
      }
      list.push(parentId)
    }
    const out: AgyChild[] = []
    for (const [storeFile, ids] of groups) {
      out.push(...(await readChildrenFromFile(storeFile, ids)))
    }
    return out
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function oneLine(value: string): string {
  const line = [...value.replace(/\s+/g, ' ').trim()]
  return line.length > DESCRIPTION_LIMIT
    ? `${line.slice(0, DESCRIPTION_LIMIT).join('').trimEnd()}…`
    : line.join('')
}

/** The name agy gives the tool beside a call, which ACP has no field for. */
function toolName(update: acp.SessionUpdate): string | null {
  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') {
    return null
  }
  const name = (update as { name?: unknown }).name
  if (typeof name === 'string') return name
  return update.title?.startsWith('Run ') ? update.title.slice('Run '.length) : null
}

/**
 * Whether a live ACP `session/update` reflects active ongoing execution by a subagent (as opposed
 * to metadata refreshes, empty chunks, `swarm_wait`, or trailing tool completion updates).
 */
export function isActiveSubagentUpdate(update: acp.SessionUpdate): boolean {
  if (update.sessionUpdate === 'tool_call') {
    return toolName(update) !== 'swarm_wait'
  }
  if (update.sessionUpdate === 'tool_call_update') {
    if (toolName(update) === 'swarm_wait') return false
    return (
      update.status === undefined || update.status === 'pending' || update.status === 'in_progress'
    )
  }
  if (
    update.sessionUpdate === 'agent_thought_chunk' ||
    update.sessionUpdate === 'agent_message_chunk'
  ) {
    return update.content.type === 'text' ? update.content.text.trim() !== '' : true
  }
  return update.sessionUpdate === 'plan'
}

/** An `invoke_subagent` call: what the child is to do, which names and describes it. */
interface StartCall {
  toolCallId: string
  role: string | null
  prompt: string | null
  type: string | null
  /** The child it started, once the store showed one. */
  child: string | null
  failed?: boolean
}

/** 一次 `swarm(action="add")` 调用展开出的单个 Worker 启动记录。 */
interface SwarmStartCall {
  toolCallId: string
  memberName: string
  brief: string | null
  task: string | null
  model: string | null
  workspaceMode: SwarmWorkspaceMode
  killed: boolean
  /** 关联到的子会话 conversation_id。 */
  child: string | null
}

interface Known {
  parentId: string
  running: boolean
  killed: boolean
  /** Opened in the process that runs it now. */
  loaded: boolean
  /**
   * Set when a process restart or replay observes a child that ran in an earlier agy process so a
   * stale `CASCADE_RUN_STATUS_RUNNING` row left in SQLite cannot resurrect it until SQLite reports
   * a non-running status or the child is messaged again.
   */
  staleRunning: boolean
  /**
   * Set when a Swarm worker parked itself via `swarm_wait` (or disk `members.json` reported
   * `waiting` / `stopped`) so a lingering `CASCADE_RUN_STATUS_RUNNING` SQLite row does not keep
   * it spinning until the worker genuinely wakes up.
   */
  swarmWaiting: boolean
  /** 若该子代理属于 Swarm，则保存最近一次下发的成员元数据。 */
  swarmMember: SwarmMemberInfo | null
  /** Consecutive SQLite polls that reported this running child as non-RUNNING or missing. */
  nonRunningStreak: number
  /** Timestamp of the most recent live non-replay ACP execution update observed for this child. */
  lastActivityAt: number
}

/** What the tracker needs of the connection. */
export interface SubagentHost {
  /** The thread of a session Kettu shows, or undefined. */
  target(sessionId: string): SessionTarget | undefined
  /** Whether Kettu's prompt in the session runs. */
  prompting(sessionId: string): boolean
  /** Whether the session is currently idle waiting on background work (open prompt in agy). */
  waitingBackground?(sessionId: string): boolean
  /**
   * 查询宿主是否已记录指定历史子代理（即使该子代理已从活跃内存卸载）。
   */
  hasStored?(childId: string, parentId: string): boolean
  /**
   * 在需要把历史子代理重新接入父进程前，通知宿主先按需恢复这单个子代理到活跃内存。
   */
  prepareLive?(childId: string, parentId: string): Promise<void>
  /**
   * Opens a child in its parent's process, which replays it and streams it from then on; `quiet`
   * leaves out the replay, of a child whose thread Kettu has.
   */
  load(childId: string, parentId: string, quiet: boolean): Promise<void>
  /** The sub-agents under a session all stopped running. */
  settled(sessionId: string): void
  /** A child sub-agent transitioned from running to idle/cancelled. */
  childEnded?(parentId: string, childId: string): void
  /** 子代理运行态或移除状态发生任意变化时的通知回调（供 Swarm 快照同步刷新）。 */
  childStateChanged?(parentId: string, childId: string): void
  /** 当缺失 `swarm(action="add")` 工具调用（如历史重放）时，从磁盘/快照补查 Swarm 成员信息。 */
  swarmMemberFor?(
    childId: string,
    parentId: string,
    agentName: string,
  ):
    | (Omit<SwarmMemberInfo, 'coordinatorSessionId' | 'directPromptable'> & {
        state?: SwarmMemberState
      })
    | null
  log(level: 'info' | 'warn', message: string): void
}

/** Follows the sub-agents of one connection's agy sessions. */
export class AgySubagents {
  private readonly calls = new Map<string, StartCall[]>()
  private readonly swarmCalls = new Map<string, SwarmStartCall[]>()
  private readonly killedSwarmNames = new Map<string, Set<string>>()
  private readonly known = new Map<string, Known>()
  /** Sessions whose running turn called one of the tools that start or message sub-agents. */
  private readonly watching = new Set<string>()
  /**
   * Root sessions whose post-restart SQLite baseline seed failed (e.g. SQLITE_BUSY); until a
   * subsequent read succeeds, pre-existing stored children reporting RUNNING are treated as stale
   * unless explicitly messaged via `send_message`.
   */
  private readonly pendingRestartSeeds = new Set<string>()
  /** Subagents explicitly messaged since the latest process restart. */
  private readonly messagedSinceRestart = new Set<string>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private timerDueAt = 0
  private reading = false
  private failed = false
  private stopped = false
  /** 连续无任何子代理状态变化的轮询次数，驱动 1s -> 2s -> 4s -> 6s 退避。 */
  private idleStreak = 0
  /** 连续读取异常（含 SQLITE_BUSY）次数，驱动 1s -> 2s -> 4s -> 8s 退避。 */
  private errorStreak = 0
  /** 在途读取期间收到 noted / turnEnded / restarted 快速探测信号时置位。 */
  private fastProbeRequested = false
  /** Set during a tick when any running child deferred a non-RUNNING read awaiting confirmation. */
  private pendingConfirm = false

  constructor(
    private readonly store: AgyStore,
    private readonly host: SubagentHost,
  ) {}

  /**
   * Notes a session's update: a start of a sub-agent names and describes it, and in a running turn
   * the store is read soon; a replay's calls name the children the replay shows after it.
   */
  noted(sessionId: string, update: acp.SessionUpdate, replaying: boolean): void {
    const selfKnown = this.known.get(sessionId)
    if (selfKnown && !replaying) {
      if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        const selfTool = toolName(update)
        if (selfTool === 'swarm_wait') {
          if (update.status === 'completed') {
            this.markChildSwarmWaiting(sessionId)
          }
        } else if (isActiveSubagentUpdate(update)) {
          if (!selfKnown.swarmWaiting || update.sessionUpdate === 'tool_call') {
            selfKnown.nonRunningStreak = 0
            selfKnown.lastActivityAt = Date.now()
          }
          if (selfKnown.swarmWaiting && !selfKnown.killed && update.sessionUpdate === 'tool_call') {
            this.markChildSwarmAwake(sessionId)
          } else if (
            !selfKnown.running &&
            !selfKnown.killed &&
            !selfKnown.swarmWaiting &&
            selfKnown.loaded
          ) {
            this.reviveRunningChild(sessionId, selfKnown)
          }
        }
      } else if (isActiveSubagentUpdate(update)) {
        selfKnown.nonRunningStreak = 0
        selfKnown.lastActivityAt = Date.now()
        if (selfKnown.swarmWaiting && !selfKnown.killed) {
          this.markChildSwarmAwake(sessionId)
        } else if (
          !selfKnown.running &&
          !selfKnown.killed &&
          !selfKnown.swarmWaiting &&
          selfKnown.loaded
        ) {
          this.reviveRunningChild(sessionId, selfKnown)
        }
      }
    }

    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    const name = toolName(update)
    if (name === null || !SUBAGENT_TOOLS.has(name)) return
    if (name === 'invoke_subagent') this.noteStart(sessionId, update)
    else if (name === 'swarm') this.noteSwarm(sessionId, update)
    else if (name === 'send_message') this.noteSendMessage(update)
    else if (name === 'post_message' && !replaying) this.notePostMessage(sessionId, update)
    if (replaying || name === 'swarm_wait' || !this.host.prompting(sessionId)) return
    this.watching.add(sessionId)
    this.requestFastProbe()
  }

  private noteSendMessage(update: acp.ToolCallUpdate): void {
    const input = record(update.rawInput) ?? record((update as { args?: unknown }).args)
    const recipient = text(input?.Recipient)?.trim() ?? text(input?.recipient)?.trim()
    if (!recipient) return
    this.messagedSinceRestart.add(recipient)
    const known = this.known.get(recipient)
    if (known && !known.killed) {
      known.staleRunning = false
      known.swarmWaiting = false
    }
  }

  private notePostMessage(sessionId: string, update: acp.ToolCallUpdate): void {
    const input = record(update.rawInput) ?? record((update as { args?: unknown }).args)
    const body = text(input?.text) ?? text(input?.message) ?? text(input?.body)
    if (!body) return
    const mentions = parseSwarmMentions(body)
    if (mentions.length === 0) return
    const mentionsAll = mentions.includes('all')
    const root = this.rootOf(sessionId)
    let woke = false
    for (const [childId, known] of this.known) {
      if (childId === sessionId || known.killed || !known.swarmWaiting) continue
      if (this.rootOf(childId) !== root) continue
      const memberName = known.swarmMember?.name.trim().toLowerCase() ?? ''
      if (!mentionsAll && (memberName === '' || !mentions.includes(memberName))) continue
      known.swarmWaiting = false
      known.staleRunning = false
      this.watching.add(known.parentId)
      woke = true
    }
    if (woke) this.requestFastProbe()
  }

  private noteStart(sessionId: string, update: acp.ToolCallUpdate): void {
    const calls = this.calls.get(sessionId) ?? []
    if (!this.calls.has(sessionId)) this.calls.set(sessionId, calls)
    const input = record(update.rawInput)
    const existing = calls.find((call) => call.toolCallId === update.toolCallId)
    const call = existing ?? {
      toolCallId: update.toolCallId,
      role: null,
      prompt: null,
      type: null,
      child: null,
    }
    if (!existing) calls.push(call)
    call.role = text(input?.Role) ?? call.role
    call.prompt = text(input?.Prompt) ?? call.prompt
    call.type = text(input?.TypeName) ?? call.type
    if (update.status === 'failed') call.failed = true
    else if (update.status === 'completed' || update.status === 'in_progress') call.failed = false
  }

  /** 解析 `swarm(action="add" | "model" | "kill")` 工具调用，提前记录成员元数据并同步移除/换模型状态。 */
  private noteSwarm(sessionId: string, update: acp.ToolCallUpdate): void {
    const input = record(update.rawInput) ?? record((update as { args?: unknown }).args)
    if (!input) return
    const action = text(input.action)?.trim().toLowerCase()
    if (!action) return

    const list = this.swarmCalls.get(sessionId) ?? []
    if (!this.swarmCalls.has(sessionId)) this.swarmCalls.set(sessionId, list)

    if (action === 'add') {
      const expanded = expandSwarmAddNames(input)
      if (expanded.length === 0) return
      const killedNames = this.killedSwarmNames.get(this.rootOf(sessionId))
      const brief = text(input.brief)
      const model = text(input.model)
      const workspaceMode = normalizeSwarmWorkspaceMode(input.workspace)
      for (const item of expanded) {
        killedNames?.delete(item.name)
        const existing = list.find(
          (entry) => entry.toolCallId === update.toolCallId && entry.memberName === item.name,
        )
        if (existing) {
          existing.brief = brief ?? existing.brief
          existing.task = item.task ?? existing.task
          existing.model = model ?? existing.model
          if (typeof input.workspace === 'string') existing.workspaceMode = workspaceMode
        } else {
          list.push({
            toolCallId: update.toolCallId,
            memberName: item.name,
            brief,
            task: item.task ?? null,
            model,
            workspaceMode,
            killed: false,
            child: null,
          })
        }
      }
      return
    }

    if (action === 'model') {
      const targetName = text(input.name)?.trim()
      const nextModel = text(input.model)?.trim()
      if (!targetName || !nextModel) return
      for (const entry of list) {
        if (entry.memberName !== targetName) continue
        entry.model = nextModel
        if (entry.child) {
          this.updateKnownSwarmMember(entry.child, (prev) => ({ ...prev, model: nextModel }))
        }
      }
      return
    }

    if (action === 'kill') {
      if (update.status === 'failed') return
      const targetName = text(input.name)?.trim()
      if (!targetName) return
      const root = this.rootOf(sessionId)
      let killedNames = this.killedSwarmNames.get(root)
      if (!killedNames) {
        killedNames = new Set()
        this.killedSwarmNames.set(root, killedNames)
      }
      killedNames.add(targetName)
      const killedIds = new Set<string>()
      for (const entry of list) {
        if (entry.memberName !== targetName) continue
        entry.killed = true
        if (entry.child) killedIds.add(entry.child)
      }
      for (const [childId, known] of this.known) {
        if (known.swarmMember?.name === targetName && this.rootOf(childId) === root) {
          killedIds.add(childId)
        }
      }
      for (const childId of killedIds) {
        this.markChildKilled(childId)
      }
    }
  }

  /** 查询指定子会话最近观测到的运行与移除状态（供 `AgySwarm` 精准区分 working / waiting / killed）。 */
  memberState(childId: string): { running: boolean; killed: boolean } | null {
    const known = this.known.get(childId)
    return known ? { running: known.running, killed: known.killed } : null
  }

  /** Returns the tracked parent ACP session id of `childId`, or null when unknown. */
  parentOf(childId: string): string | null {
    return this.known.get(childId)?.parentId ?? null
  }

  /** Whether `childId` is known to have been explicitly killed. */
  isKilled(childId: string): boolean {
    return this.known.get(childId)?.killed === true
  }

  /** Whether `sessionId` has invoked any subagent or swarm worker in memory. */
  hasInvoked(sessionId: string): boolean {
    if (this.calls.get(sessionId)?.some((call) => call.child !== null || !call.failed)) {
      return true
    }
    if ((this.swarmCalls.get(sessionId)?.length ?? 0) > 0) return true
    for (const [childId, known] of this.known) {
      if (known.parentId === sessionId || this.rootOf(childId) === sessionId) return true
    }
    return false
  }

  /** Whether `sessionId` has any tracked or persisted child subagents in agy's store. */
  async hasStoredChildren(sessionId: string): Promise<boolean> {
    if (this.hasInvoked(sessionId)) return true
    try {
      const rows = await this.store([sessionId])
      return rows.length > 0
    } catch {
      return false
    }
  }

  /**
   * Re-activates tracking and resumes polling when a live ACP stream update arrives for a known
   * subagent that was prematurely marked ended or unloaded.
   */
  reviveFromLiveUpdate(childId: string, parentId: string): void {
    if (this.stopped) return
    let known = this.known.get(childId)
    if (known?.killed) return
    if (!known) {
      known = {
        parentId,
        running: false,
        killed: false,
        loaded: true,
        staleRunning: false,
        swarmWaiting: false,
        swarmMember: null,
        nonRunningStreak: 0,
        lastActivityAt: 0,
      }
      this.known.set(childId, known)
    }
    known.loaded = true
    known.staleRunning = false
    known.swarmWaiting = false
    known.nonRunningStreak = 0
    known.lastActivityAt = Date.now()
    if (!known.running) {
      this.reviveRunningChild(childId, known)
    } else if (!this.timer && !this.reading) {
      this.requestFastProbe()
    }
  }

  /** 查询指定子会话是否已在当前父进程中通过 `session/load` 加载。 */
  isLoaded(childId: string): boolean {
    return this.known.get(childId)?.loaded === true
  }

  /** 标记某子会话已被按需加载到父进程中。 */
  markLoaded(childId: string, parentId: string): void {
    const known = this.known.get(childId)
    if (known) {
      known.loaded = true
      return
    }
    this.known.set(childId, {
      parentId,
      running: false,
      killed: false,
      loaded: true,
      staleRunning: false,
      swarmWaiting: false,
      swarmMember: null,
      nonRunningStreak: 0,
      lastActivityAt: 0,
    })
  }

  /**
   * Clears `swarmWaiting` and triggers a fast SQLite probe when a Swarm member transitions from
   * `waiting` to `working` on disk (`members.json` / `board.jsonl`).
   */
  noteSwarmMemberDiskWake(childId: string): void {
    const known = this.known.get(childId)
    if (!known || known.killed || !known.swarmWaiting) return
    known.swarmWaiting = false
    this.watching.add(known.parentId)
    this.requestFastProbe()
  }

  /**
   * 当 `AgySwarm` 从磁盘观测到成员 `killed` / `waiting` / `stopped` / `model` / `workspaceMode` 变更时，
   * 同步刷新对应子代理的运行态与 `SubagentInfo.swarmMember`，确保侧栏与 `directPromptable` 与磁盘一致。
   */
  syncSwarmSnapshot(
    coordinatorId: string,
    snapshot: SwarmSnapshot,
    diskStates?: ReadonlyMap<string, SwarmMemberState>,
  ): void {
    const coordTarget = this.host.target(coordinatorId)
    const coordinatorSessionId = coordTarget?.context().thread.session.id ?? coordinatorId
    const endedRoots = new Set<string>()
    let wakeProbe = false
    let deferredWaitCheck = false
    const now = Date.now()
    for (const member of snapshot.members) {
      if (member.role === 'coordinator' || !member.conversationId) continue
      const known = this.known.get(member.conversationId)
      if (!known) continue
      const diskState = diskStates?.get(member.conversationId)
      const effectiveState = diskState ?? member.state
      const killed = member.state === 'killed' || effectiveState === 'killed' || known.killed
      const recentLiveActivity =
        known.lastActivityAt > 0 && now - known.lastActivityAt < CHILD_ACTIVITY_GRACE_MS
      const waitingOrStopped =
        !killed &&
        !this.host.prompting(member.conversationId) &&
        (effectiveState === 'stopped' || (effectiveState === 'waiting' && !recentLiveActivity))
      if (
        !killed &&
        !this.host.prompting(member.conversationId) &&
        effectiveState === 'waiting' &&
        recentLiveActivity &&
        known.running
      ) {
        deferredWaitCheck = true
      }
      const stopRunning = (killed || waitingOrStopped) && known.running
      const next: SwarmMemberInfo = {
        coordinatorSessionId: known.swarmMember?.coordinatorSessionId ?? coordinatorSessionId,
        name: member.name,
        role: inferSwarmWorkerRole(member.name, member.role),
        model: member.model ?? known.swarmMember?.model ?? null,
        workspaceMode: member.workspaceMode,
        killed,
        directPromptable: !killed,
      }
      if (killed) {
        known.killed = true
        known.running = false
        known.staleRunning = false
        known.swarmWaiting = false
        known.nonRunningStreak = 0
      } else if (waitingOrStopped) {
        known.swarmWaiting = true
        known.staleRunning = false
        known.running = false
        known.nonRunningStreak = 0
      } else if (!diskStates && member.state === 'working' && known.swarmWaiting) {
        known.swarmWaiting = false
        this.watching.add(known.parentId)
        wakeProbe = true
      }
      const swarmChanged = !sameSwarmMemberInfo(known.swarmMember, next)
      if (swarmChanged) known.swarmMember = next
      if (stopRunning || swarmChanged) {
        this.host.target(known.parentId)?.apply(
          subagent(member.conversationId, {
            ...(stopRunning
              ? {
                  state: killed || effectiveState === 'stopped' ? cancelledState() : idleState(),
                }
              : {}),
            ...(swarmChanged ? { swarmMember: next } : {}),
          }),
        )
      }
      if (stopRunning) {
        this.host.childEnded?.(known.parentId, member.conversationId)
        endedRoots.add(this.rootOf(member.conversationId))
      }
    }
    for (const root of endedRoots) {
      if (!this.running(root)) this.host.settled(root)
    }
    if (wakeProbe) this.requestFastProbe()
    else if (deferredWaitCheck && !this.timer && !this.reading) this.schedule(IDLE_BACKOFF_MS[0])
  }

  private markChildSwarmWaiting(childId: string, stopped = false): void {
    const known = this.known.get(childId)
    if (!known || known.killed || this.host.prompting(childId)) return
    const wasRunning = known.running
    known.swarmWaiting = true
    known.staleRunning = false
    known.nonRunningStreak = 0
    known.lastActivityAt = 0
    if (!wasRunning) return
    known.running = false
    this.host.target(known.parentId)?.apply(
      subagent(childId, {
        state: stopped ? cancelledState() : idleState(),
      }),
    )
    this.host.childStateChanged?.(known.parentId, childId)
    this.host.childEnded?.(known.parentId, childId)
    const root = this.rootOf(childId)
    if (!this.running(root)) this.host.settled(root)
  }

  private markChildSwarmAwake(childId: string): void {
    const known = this.known.get(childId)
    if (!known || known.killed || !known.swarmWaiting) return
    known.swarmWaiting = false
    known.staleRunning = false
    known.nonRunningStreak = 0
    if (known.running) return
    this.reviveRunningChild(childId, known)
  }

  private reviveRunningChild(childId: string, known: Known): void {
    if (known.running || known.killed) return
    known.running = true
    known.staleRunning = false
    known.nonRunningStreak = 0
    this.host.target(known.parentId)?.apply(subagent(childId, { state: { kind: 'running' } }))
    this.host.childStateChanged?.(known.parentId, childId)
    this.requestFastProbe()
  }

  private markChildKilled(childId: string): void {
    const known = this.known.get(childId)
    if (!known) return
    const wasRunning = known.running
    const wasKilled = known.killed
    known.killed = true
    known.running = false
    known.staleRunning = false
    known.swarmWaiting = false
    known.nonRunningStreak = 0
    let nextSwarmMember: SwarmMemberInfo | undefined
    if (known.swarmMember && (!known.swarmMember.killed || known.swarmMember.directPromptable)) {
      known.swarmMember = {
        ...known.swarmMember,
        killed: true,
        directPromptable: false,
      }
      nextSwarmMember = known.swarmMember
    }
    if (!wasRunning && wasKilled && !nextSwarmMember) return
    this.host.target(known.parentId)?.apply(
      subagent(childId, {
        ...(wasRunning ? { state: cancelledState() } : {}),
        ...(nextSwarmMember ? { swarmMember: nextSwarmMember } : {}),
      }),
    )
    this.host.childStateChanged?.(known.parentId, childId)
    if (wasRunning) {
      this.host.childEnded?.(known.parentId, childId)
      const root = this.rootOf(childId)
      if (!this.running(root)) this.host.settled(root)
    }
  }

  private updateKnownSwarmMember(
    childId: string,
    updater: (prev: SwarmMemberInfo) => SwarmMemberInfo,
  ): void {
    const known = this.known.get(childId)
    if (!known?.swarmMember) return
    const next = updater(known.swarmMember)
    if (sameSwarmMemberInfo(known.swarmMember, next)) return
    known.swarmMember = next
    this.host.target(known.parentId)?.apply(subagent(childId, { swarmMember: next }))
  }

  /** The session's turn ended: the store is read once more for what it started late. */
  turnEnded(sessionId: string): void {
    if (this.watching.has(sessionId) || this.running(sessionId)) this.requestFastProbe()
  }

  /** Whether a sub-agent under the session runs. */
  running(sessionId: string): boolean {
    for (const [id, known] of this.known) {
      if (known.running && this.rootOf(id) === sessionId) return true
    }
    return false
  }

  /**
   * After a session's replay: its children and theirs, as agy's store has them, each replayed in
   * the session's process. A child of an earlier process no longer runs.
   */
  async replay(sessionId: string): Promise<void> {
    let level = [sessionId]
    for (let depth = 0; depth < REPLAY_DEPTH && level.length > 0; depth++) {
      const rows = await this.read(level)
      if (!rows) return
      for (const row of rows) await this.see(row, true)
      level = rows.filter((row) => this.known.has(row.id)).map((row) => row.id)
    }
  }

  /**
   * The session's process started again (or agy reported a server restart): sub-agents that ran in
   * the earlier process stopped with it and converge to idle/cancelled.
   */
  restarted(sessionId: string): void {
    const root = this.rootOf(sessionId)
    const stoppedIds: Array<{ id: string; parentId: string }> = []
    for (const [id, known] of this.known) {
      if (this.rootOf(id) !== root) continue
      this.messagedSinceRestart.delete(id)
      known.loaded = false
      if (!known.running) continue
      known.running = false
      known.staleRunning = true
      known.swarmWaiting = false
      known.nonRunningStreak = 0
      stoppedIds.push({ id, parentId: known.parentId })
    }
    for (const { id, parentId } of stoppedIds) {
      this.host.target(parentId)?.apply(subagent(id, { state: cancelledState() }))
      this.host.childStateChanged?.(parentId, id)
      this.host.childEnded?.(parentId, id)
    }
    if (stoppedIds.length > 0 && !this.running(root)) {
      this.host.settled(root)
    }
    this.idleStreak = 0
    this.errorStreak = 0
    if (this.watching.has(root) || this.running(root) || this.parents().length > 0) {
      this.requestFastProbe()
    }
  }

  /**
   * Converges in-memory children and seeds pre-restart rows from agy's SQLite store so a fresh
   * `AgySubagents` instance after a process crash/reconnect never resurrects orphaned
   * `CASCADE_RUN_STATUS_RUNNING` rows from the dead process.
   */
  async reconcileRestarted(sessionId: string): Promise<void> {
    const root = this.rootOf(sessionId)
    this.restarted(root)
    if (this.stopped) return
    let level = [root]
    const visited = new Set<string>(level)
    for (let depth = 0; depth < REPLAY_DEPTH && level.length > 0; depth++) {
      const rows = await this.read(level)
      if (this.stopped) return
      if (rows === null) {
        this.pendingRestartSeeds.add(root)
        return
      }
      const nextLevel: string[] = []
      for (const row of rows) {
        if (!visited.has(row.id)) {
          visited.add(row.id)
          nextLevel.push(row.id)
        }
        this.seedPreRestartRow(row, root)
      }
      level = nextLevel
    }
    this.pendingRestartSeeds.delete(root)
  }

  private seedPreRestartRow(row: AgyChild, root: string): void {
    const existing = this.known.get(row.id)
    if (existing) {
      existing.loaded = false
      if (row.killed) {
        existing.killed = true
        existing.running = false
        existing.staleRunning = false
      } else if (!existing.running && RUNNING.has(row.status)) {
        existing.staleRunning = true
      }
      return
    }
    const hostSwarm = this.host.swarmMemberFor?.(row.id, row.parentId, row.agent) ?? null
    const killed =
      row.killed || hostSwarm?.killed === true || this.isSwarmNameKilled(row.parentId, row.agent)
    const hostSwarmWaiting =
      !killed &&
      !this.host.prompting(row.id) &&
      (hostSwarm?.state === 'waiting' || hostSwarm?.state === 'stopped')
    const staleRunning = !killed && !hostSwarmWaiting && RUNNING.has(row.status)
    const parent = this.host.target(row.parentId)
    let swarmMember: SwarmMemberInfo | null = null
    if (hostSwarm) {
      const rootTarget = this.host.target(root) ?? parent
      const coordinatorSessionId = rootTarget?.context().thread.session.id ?? root
      swarmMember = {
        coordinatorSessionId,
        name: hostSwarm.name,
        role: inferSwarmWorkerRole(hostSwarm.name, hostSwarm.role),
        model: hostSwarm.model ?? null,
        workspaceMode: hostSwarm.workspaceMode,
        killed,
        directPromptable: !killed,
      }
    }
    this.known.set(row.id, {
      parentId: row.parentId,
      running: false,
      killed,
      loaded: false,
      staleRunning,
      swarmWaiting: hostSwarmWaiting,
      swarmMember,
      nonRunningStreak: 0,
      lastActivityAt: 0,
    })
    if (!parent) return
    const childTarget = this.host.target(row.id)
    const childSession = childTarget?.context().thread.session
    const stored = this.host.hasStored?.(row.id, row.parentId) === true
    const childNeedsConverge =
      childTarget !== undefined &&
      (childSession?.status === 'running' ||
        childSession?.status === 'awaiting_permission' ||
        (staleRunning && childSession?.subagent?.stopReason === null) ||
        hasOpenTargetEntries(childTarget) ||
        (killed && childSession?.subagent?.swarmMember?.killed === false))
    if (!childNeedsConverge && !(staleRunning && !stored)) return
    parent.apply(
      subagent(row.id, {
        state: cancelledState(),
        ...(swarmMember ? { swarmMember } : {}),
      }),
    )
    this.host.childStateChanged?.(row.parentId, row.id)
    this.host.childEnded?.(row.parentId, row.id)
    if (!this.running(root)) this.host.settled(root)
  }

  /** Forgets a session and what is below it, as it closes or before it is replayed again. */
  forget(sessionId: string): void {
    this.calls.delete(sessionId)
    this.swarmCalls.delete(sessionId)
    this.killedSwarmNames.delete(sessionId)
    this.watching.delete(sessionId)
    this.pendingRestartSeeds.delete(sessionId)
    this.messagedSinceRestart.delete(sessionId)
    for (const [id, known] of [...this.known]) {
      if (known.parentId === sessionId && this.known.delete(id)) this.forget(id)
    }
  }

  stop(options?: { converge?: boolean }): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.timerDueAt = 0
    this.watching.clear()
    this.pendingRestartSeeds.clear()
    this.messagedSinceRestart.clear()
    if (options?.converge !== true) return
    const stoppedIds: Array<{ id: string; parentId: string; root: string }> = []
    for (const [id, known] of this.known) {
      known.loaded = false
      if (!known.running) continue
      const root = this.rootOf(id)
      known.running = false
      known.staleRunning = true
      known.swarmWaiting = false
      known.nonRunningStreak = 0
      stoppedIds.push({ id, parentId: known.parentId, root })
    }
    const affectedRoots = new Set<string>()
    for (const { id, parentId, root } of stoppedIds) {
      affectedRoots.add(root)
      this.host.target(parentId)?.apply(subagent(id, { state: cancelledState() }))
      this.host.childStateChanged?.(parentId, id)
      this.host.childEnded?.(parentId, id)
    }
    for (const root of affectedRoots) {
      if (!this.running(root)) this.host.settled(root)
    }
  }

  private rootOf(sessionId: string): string {
    let id = sessionId
    for (let known = this.known.get(id); known; known = this.known.get(id)) id = known.parentId
    return id
  }

  /** 重置退避并立刻安排（或提前重排）一次快速探测。 */
  private requestFastProbe(): void {
    this.idleStreak = 0
    this.errorStreak = 0
    if (this.reading) {
      this.fastProbeRequested = true
      return
    }
    this.schedule(FIRST_READ_MS, true)
  }

  private schedule(ms: number, urgent = false): void {
    if (this.stopped) return
    const dueAt = Date.now() + ms
    if (this.timer) {
      if (!urgent || this.timerDueAt <= dueAt) return
      clearTimeout(this.timer)
      this.timer = null
    }
    this.timerDueAt = dueAt
    this.timer = setTimeout(() => {
      this.timer = null
      this.timerDueAt = 0
      void this.tick()
    }, ms)
    this.timer.unref?.()
  }

  /** The sessions whose children are read: those watched, and around each child that runs. */
  private parents(): string[] {
    const ids = new Set<string>()
    for (const id of this.watching) if (this.host.target(id)) ids.add(id)
    for (const [id, known] of this.known) {
      if (known.running) {
        if (this.host.target(known.parentId)) ids.add(known.parentId)
        if (this.host.target(id)) ids.add(id)
      } else if (
        !known.killed &&
        !known.swarmWaiting &&
        !known.staleRunning &&
        this.host.waitingBackground?.(this.rootOf(id)) === true &&
        this.host.target(known.parentId)
      ) {
        ids.add(known.parentId)
      }
    }
    return [...ids]
  }

  private async tick(): Promise<void> {
    if (this.stopped) return
    if (this.reading) {
      this.schedule(IDLE_BACKOFF_MS[0])
      return
    }
    const parents = this.parents()
    if (parents.length === 0) {
      this.watching.clear()
      this.idleStreak = 0
      this.errorStreak = 0
      return
    }
    // A turn that ended before this read started everything it started by now.
    const ended = [...this.watching].filter((id) => !this.host.prompting(id))
    this.reading = true
    this.pendingConfirm = false
    let nextDelay: number | undefined
    try {
      const rows = await this.read(parents)
      if (rows === null) {
        // 遇到 SQLITE_BUSY 或其他读取异常时指数退避（上限 8s）。
        this.errorStreak += 1
        this.idleStreak = 0
        nextDelay = ERROR_BACKOFF_MS[Math.min(this.errorStreak - 1, ERROR_BACKOFF_MS.length - 1)]!
      } else {
        this.errorStreak = 0
        let changed = false
        let hasInitializing = false
        const seen = new Set(rows.map((row) => row.id))
        // 优先处理运行中的子代理，避免本轮刚记录的 invoke_subagent 调用被历史已结束记录误匹配。
        const ordered = [
          ...rows.filter((row) => !row.killed && RUNNING.has(row.status)),
          ...rows.filter((row) => row.killed || !RUNNING.has(row.status)),
        ]
        for (const row of ordered) {
          if (
            !this.known.has(row.id) &&
            !row.killed &&
            !RUNNING.has(row.status) &&
            row.status !== IDLE
          ) {
            hasInitializing = true
          }
          if (await this.see(row, false)) changed = true
        }
        // After consecutive confirmations that a previously running child row is gone from the store,
        // settle its running state so mode switches are not blocked forever.
        const queried = new Set(parents)
        for (const parentId of parents) {
          this.pendingRestartSeeds.delete(this.rootOf(parentId))
        }
        const now = Date.now()
        for (const [id, known] of this.known) {
          if (!known.running || !queried.has(known.parentId) || seen.has(id)) continue
          if (!known.killed) {
            if (known.lastActivityAt > 0 && now - known.lastActivityAt < CHILD_ACTIVITY_GRACE_MS) {
              known.nonRunningStreak = 0
              this.pendingConfirm = true
              continue
            }
            known.nonRunningStreak += 1
            if (known.nonRunningStreak < NON_RUNNING_CONFIRM_POLLS) {
              this.pendingConfirm = true
              continue
            }
          }
          known.nonRunningStreak = 0
          known.running = false
          changed = true
          this.host.target(known.parentId)?.apply(subagent(id, { state: cancelledState() }))
          const root = this.rootOf(id)
          this.host.childStateChanged?.(known.parentId, id)
          this.host.childEnded?.(known.parentId, id)
          if (!this.running(root)) this.host.settled(root)
        }

        if (changed || hasInitializing || this.pendingConfirm) {
          // Keep the fastest 1s probe interval after any state change, initializing child, or
          // pending non-RUNNING confirmation; back off to 2s -> 4s -> 6s once quiet.
          nextDelay = IDLE_BACKOFF_MS[0]
          this.idleStreak = 1
        } else {
          nextDelay = IDLE_BACKOFF_MS[Math.min(this.idleStreak, IDLE_BACKOFF_MS.length - 1)]!
          this.idleStreak = Math.min(this.idleStreak + 1, IDLE_BACKOFF_MS.length - 1)
        }
      }
    } finally {
      this.reading = false
    }
    for (const id of ended) if (!this.host.prompting(id)) this.watching.delete(id)
    const fastProbe = this.fastProbeRequested
    this.fastProbeRequested = false
    if (this.parents().length > 0) {
      if (fastProbe) {
        this.idleStreak = 0
        this.errorStreak = 0
        this.schedule(FIRST_READ_MS, true)
      } else {
        this.schedule(nextDelay ?? IDLE_BACKOFF_MS[0])
      }
    }
  }

  private async read(parents: readonly string[]): Promise<AgyChild[] | null> {
    try {
      const rows = await this.store(parents)
      this.failed = false
      return rows
    } catch (error) {
      // Logged once while it keeps failing, since it is read again repeatedly.
      if (!this.failed) {
        this.host.log('warn', `Could not read agy's sub-agents: ${(error as Error).message}`)
      }
      this.failed = true
      return null
    }
  }

  /** The `invoke_subagent` call that started a child: the first open one of its type, or any. */
  private startOf(row: AgyChild): StartCall | null {
    const open = (this.calls.get(row.parentId) ?? []).filter((call) => call.child === null)
    const call = open.find((item) => item.type === row.agent) ?? open[0] ?? null
    if (call) call.child = row.id
    return call
  }

  /** 按 `agent_name`（支持 `<name>` 与 `<name>-k`）匹配对应的 `swarm(action="add")` 启动记录。 */
  private swarmStartOf(row: AgyChild): SwarmStartCall | null {
    const agentName = row.agent.trim()
    if (!agentName) return null
    const list = this.swarmCalls.get(row.parentId) ?? []
    const openMatch = list.find((item) => item.child === null && item.memberName === agentName)
    if (openMatch) {
      openMatch.child = row.id
      return openMatch
    }
    const existingMatch = list.find((item) => item.child === row.id)
    if (existingMatch) return existingMatch
    return null
  }

  private peekSwarmCall(row: AgyChild): SwarmStartCall | null {
    const agentName = row.agent.trim()
    if (!agentName) return null
    const list = this.swarmCalls.get(row.parentId) ?? []
    return (
      list.find((item) => item.child === null && item.memberName === agentName) ??
      list.find((item) => item.child === row.id) ??
      null
    )
  }

  private isSwarmNameKilled(parentId: string, agentName: string): boolean {
    const trimmed = agentName.trim()
    if (!trimmed) return false
    return this.killedSwarmNames.get(this.rootOf(parentId))?.has(trimmed) === true
  }

  /** Shows a child the store has, or the change of its run since it was shown. Returns whether state changed. */
  private async see(row: AgyChild, replay: boolean): Promise<boolean> {
    const known = this.known.get(row.id)
    if (known) {
      const hostSwarm = this.host.swarmMemberFor?.(row.id, row.parentId, row.agent) ?? null
      const hostSwarmKilled = hostSwarm?.killed === true
      const killed =
        row.killed ||
        known.killed ||
        hostSwarmKilled ||
        this.isSwarmNameKilled(row.parentId, row.agent)
      const recentLiveActivity =
        known.lastActivityAt > 0 && Date.now() - known.lastActivityAt < CHILD_ACTIVITY_GRACE_MS
      const deferredSwarmWaiting =
        !killed &&
        !this.host.prompting(row.id) &&
        hostSwarm?.state === 'waiting' &&
        recentLiveActivity
      const hostSwarmWaiting =
        !killed &&
        !this.host.prompting(row.id) &&
        (hostSwarm?.state === 'stopped' || (hostSwarm?.state === 'waiting' && !recentLiveActivity))
      if (killed || !RUNNING.has(row.status) || this.host.prompting(row.id)) {
        known.staleRunning = false
        known.swarmWaiting = false
      }
      if (hostSwarmWaiting) {
        known.swarmWaiting = true
      } else if (deferredSwarmWaiting && known.running) {
        this.pendingConfirm = true
      }
      const running =
        !killed && !known.staleRunning && !known.swarmWaiting && RUNNING.has(row.status)
      if (running) known.nonRunningStreak = 0
      const killedChanged = killed && !known.killed
      const runningChanged = known.running !== running
      // 已跟踪的子智能体只要不再处于运行态（无论是 IDLE、killed 还是其他非空终态），都应解除运行标记。
      if (!running && row.status === '' && !killed && !killedChanged) return false
      if ((!runningChanged && !killedChanged) || replay) return false
      if (runningChanged && !running && !killed && !known.swarmWaiting && !known.staleRunning) {
        // Require consecutive non-RUNNING SQLite polls (and no recent live ACP activity) before
        // settling a running child, guarding against transient shared-SQLite clobbers.
        const now = Date.now()
        if (known.lastActivityAt > 0 && now - known.lastActivityAt < CHILD_ACTIVITY_GRACE_MS) {
          known.nonRunningStreak = 0
          this.pendingConfirm = true
          return false
        }
        known.nonRunningStreak += 1
        if (known.nonRunningStreak < NON_RUNNING_CONFIRM_POLLS) {
          this.pendingConfirm = true
          return false
        }
        known.nonRunningStreak = 0
      } else if (!running) {
        known.nonRunningStreak = 0
      }
      known.running = running
      if (killed) known.killed = true
      if (running) {
        // 历史子代理被父会话重新唤醒前，先通知宿主按需从磁盘恢复到活跃内存，避免增量消息覆盖历史。
        await this.host.prepareLive?.(row.id, known.parentId)
      }
      let nextSwarmMember: SwarmMemberInfo | undefined
      if (killedChanged && known.swarmMember) {
        known.swarmMember = {
          ...known.swarmMember,
          killed: true,
          directPromptable: false,
        }
        nextSwarmMember = known.swarmMember
      }
      this.host.target(known.parentId)?.apply(
        subagent(row.id, {
          ...(runningChanged
            ? {
                state: running
                  ? { kind: 'running' }
                  : stopped(row, killed || hostSwarm?.state === 'stopped'),
              }
            : {}),
          ...(nextSwarmMember ? { swarmMember: nextSwarmMember } : {}),
        }),
      )
      if (running && !known.loaded) {
        const kept = (this.host.target(row.id)?.context().thread.order.length ?? 0) > 0
        await this.open(row, known, kept)
      }
      this.host.childStateChanged?.(known.parentId, row.id)
      if (runningChanged && !running) {
        this.host.childEnded?.(known.parentId, row.id)
        if (!this.running(this.rootOf(row.id))) this.host.settled(this.rootOf(row.id))
      }
      return true
    }
    const hostSwarm = this.host.swarmMemberFor?.(row.id, row.parentId, row.agent) ?? null
    const peekedSwarm = this.peekSwarmCall(row)
    const killed =
      row.killed ||
      peekedSwarm?.killed === true ||
      hostSwarm?.killed === true ||
      this.isSwarmNameKilled(row.parentId, row.agent)
    const hostSwarmWaiting =
      !killed &&
      !this.host.prompting(row.id) &&
      (hostSwarm?.state === 'waiting' || hostSwarm?.state === 'stopped')
    const running = !killed && !hostSwarmWaiting && RUNNING.has(row.status)
    // A child agy has not given a status yet is read again.
    if (!running && row.status !== IDLE && !killed && !hostSwarmWaiting) return false
    const parent = this.host.target(row.parentId)
    if (!parent) return false
    const stored = this.host.hasStored?.(row.id, row.parentId) === true
    const staleAfterRestart =
      !replay &&
      running &&
      stored &&
      this.pendingRestartSeeds.has(this.rootOf(row.parentId)) &&
      !this.messagedSinceRestart.has(row.id)
    const runs = running && !replay && !staleAfterRestart
    const liveTarget = this.host.target(row.id)
    const liveSession = liveTarget?.context().thread.session
    const needsLiveConverge =
      liveSession !== undefined &&
      (liveSession.status === 'running' ||
        liveSession.status === 'awaiting_permission' ||
        (staleAfterRestart &&
          (liveSession.subagent?.stopReason === null ||
            (liveTarget !== undefined && hasOpenTargetEntries(liveTarget)))) ||
        (killed && liveSession.subagent?.swarmMember?.killed === false))
    // 非全量回放场景下，已结束且宿主已登记的历史子代理直接跳过，既不拉进活跃内存，也不向父 agy 发 session/load。
    if (!runs && !replay && stored && !needsLiveConverge) {
      this.known.set(row.id, {
        parentId: row.parentId,
        running: false,
        killed,
        loaded: false,
        staleRunning: staleAfterRestart,
        swarmWaiting: hostSwarmWaiting,
        swarmMember: null,
        nonRunningStreak: 0,
        lastActivityAt: 0,
      })
      return false
    }
    if (runs && stored) {
      // 已落盘卸载的历史子代理以运行态重新出现时，先恢复既有历史线程再继续流式追加。
      await this.host.prepareLive?.(row.id, row.parentId)
    }

    const swarmCall = staleAfterRestart ? null : this.swarmStartOf(row)
    const call = staleAfterRestart || swarmCall || hostSwarm ? null : this.startOf(row)

    let swarmMember: SwarmMemberInfo | null = null
    if (swarmCall || hostSwarm) {
      const rootAcpId = this.rootOf(row.parentId)
      const rootTarget = this.host.target(rootAcpId) ?? parent
      const coordinatorSessionId = rootTarget.context().thread.session.id
      const memberName = swarmCall?.memberName ?? hostSwarm!.name
      const memberKilled = killed || swarmCall?.killed === true
      swarmMember = {
        coordinatorSessionId,
        name: memberName,
        role: inferSwarmWorkerRole(memberName, hostSwarm?.role ?? null),
        model: hostSwarm?.model ?? swarmCall?.model ?? null,
        workspaceMode: hostSwarm?.workspaceMode ?? swarmCall?.workspaceMode ?? 'inherit',
        killed: memberKilled,
        directPromptable: !memberKilled,
      }
    }

    const shown: Known = {
      parentId: row.parentId,
      running: runs,
      killed: swarmMember?.killed ?? killed,
      loaded: false,
      staleRunning: (replay || staleAfterRestart) && running,
      swarmWaiting: hostSwarmWaiting,
      swarmMember,
      nonRunningStreak: 0,
      lastActivityAt: 0,
    }
    this.known.set(row.id, shown)

    const agent = row.agent !== '' && row.agent !== SELF ? row.agent : null
    const swarmDescription =
      swarmCall?.task && swarmCall.brief
        ? oneLine(`${swarmCall.task} — ${swarmCall.brief}`)
        : swarmCall?.brief
          ? oneLine(swarmCall.brief)
          : swarmCall?.task
            ? oneLine(swarmCall.task)
            : null
    const title = swarmMember ? `@${swarmMember.name}` : (call?.role ?? text(row.title) ?? agent)
    const description = swarmMember ? swarmDescription : call?.prompt ? oneLine(call.prompt) : null
    // What is not known is left out, so a child Kettu shows from before keeps its name.
    parent.apply(
      subagent(row.id, {
        ...(title !== null ? { title } : {}),
        ...(description !== null ? { description } : {}),
        canCancel: false,
        // A child that ran in an earlier process stopped with it.
        state: runs
          ? { kind: 'running' }
          : stopped(
              row,
              ((replay || staleAfterRestart) && running) ||
                shown.killed ||
                hostSwarm?.state === 'stopped',
            ),
        ...(swarmMember ? { swarmMember } : {}),
      }),
    )
    this.host.childStateChanged?.(row.parentId, row.id)
    const child = this.host.target(row.id)
    if (!child) return true
    // A child whose thread Kettu kept, as after its parent was let go, is not replayed into it.
    const kept = child.context().thread.order.length > 0
    // 仅对运行中的子代理，或本轮刚发起但 300ms 轮询前已极速完结的全新子代理发 session/load；
    // 其余历史已完成子代理（含 replay 全量恢复）绝不灌入父 agy 进程，改为用户点开时按需独立懒加载。
    const shouldLoad =
      runs || (!replay && (call !== null || swarmCall !== null) && !kept && !stored)
    if (!shouldLoad) return true
    const openingPrompt =
      call?.prompt ??
      (swarmCall?.task && swarmCall.brief
        ? `${swarmCall.task}\n\n${swarmCall.brief}`
        : (swarmCall?.brief ?? swarmCall?.task ?? null))
    const openingCallId = call?.toolCallId ?? swarmCall?.toolCallId ?? null
    if (openingPrompt && openingCallId && !kept) {
      child.apply(instruction(child, openingCallId, row.parentId, openingPrompt))
    }
    await this.open(row, shown, kept)
    return true
  }

  private async open(row: AgyChild, known: Known, quiet: boolean): Promise<void> {
    if (!this.host.target(row.id)) return
    try {
      await this.host.load(row.id, row.parentId, quiet)
      known.loaded = true
    } catch (error) {
      this.host.log('warn', `Could not open agy's sub-agent ${row.id}: ${(error as Error).message}`)
    }
  }
}

function hasOpenTargetEntries(target: SessionTarget): boolean {
  const { order, byId } = target.context().thread
  for (const id of order) {
    const entry = byId[id]
    if (!entry) continue
    if (entry.kind === 'tool' && (entry.status === 'pending' || entry.status === 'in_progress')) {
      return true
    }
    if ((entry.kind === 'agent' || entry.kind === 'thought') && entry.streaming) {
      return true
    }
  }
  return false
}

function sameSwarmMemberInfo(a: SwarmMemberInfo | null, b: SwarmMemberInfo | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.coordinatorSessionId === b.coordinatorSessionId &&
    a.name === b.name &&
    a.role === b.role &&
    a.model === b.model &&
    a.workspaceMode === b.workspaceMode &&
    a.killed === b.killed &&
    a.directPromptable === b.directPromptable
  )
}

function subagent(
  sessionId: string,
  changes: {
    title?: string | null
    description?: string | null
    canCancel?: boolean
    state?: SubagentState
    swarmMember?: SwarmMemberInfo | null
  },
): MapperOutput {
  return { patches: [], effects: [{ kind: 'subagent', sessionId, ...changes }] }
}

function cancelledState(): SubagentState {
  return {
    kind: 'idle',
    stopReason: 'cancelled',
    error: null,
    tokens: null,
  }
}

function idleState(): SubagentState {
  return {
    kind: 'idle',
    stopReason: 'end_turn',
    error: null,
    tokens: null,
  }
}

function stopped(row: AgyChild, cut = false): SubagentState {
  return {
    kind: 'idle',
    stopReason: row.killed || cut ? 'cancelled' : 'end_turn',
    error: null,
    tokens: null,
  }
}

/** What the parent asked the child to do, at the top of the child's thread. */
function instruction(
  child: SessionTarget,
  toolCallId: string,
  parentId: string,
  prompt: string,
): MapperOutput {
  const ctx = child.context()
  const out: MapperOutput = { patches: [], effects: [] }
  const id = `sm:${toolCallId}`
  if (ctx.thread.byId[id]) return out
  addEntry(ctx, out, {
    kind: 'session_message',
    id,
    senderId: ctx.sessionIdFor(parentId),
    content: [{ type: 'text', text: toLf(prompt) }],
  })
  return out
}
