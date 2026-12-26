// Tracks Claude Code's in-session scheduled cron jobs (`CronCreate`, `CronDelete`, `CronList`,
// and the authoritative `Stop` hook `session_crons` list) as board-visible `BackgroundTaskView`s.

import { nextRuns } from '@shared/schedule'
import type { BackgroundTaskView } from '@shared/thread'
import type { MapperEffect } from '../session-updates'
import type { SessionCronSummary } from './sdk'

const TITLE_LIMIT = 80
const ENDED_KEPT = 12
const EMPTY_LIST_RE =
  /(?:no (?:active |running |scheduled )?(?:cron|scheduled) (?:jobs?|tasks?)|no jobs? scheduled|^\s*\[\s*\]\s*$)/i
const LOOKUP_ERROR_RE = /\b(?:timed?\s*out|timeout|unavailable|failed to list|error:)\b/i
const JOB_ID_RE =
  /(?:job|cron|task)\s*(?:id\s*[:#]?\s*|#)?([A-Za-z0-9][A-Za-z0-9._-]{1,63})|\bid\s*[:=]\s*["'`]?([A-Za-z0-9][A-Za-z0-9._-]{1,63})/i

interface ParsedCronJob {
  id: string
  cron?: string
  prompt?: string
  recurring?: boolean
  fireAt?: number
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function oneLine(text: string, limit: number): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length > limit ? `${compact.slice(0, limit - 1)}…` : compact
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Guard against seconds vs milliseconds.
    return value < 1e11 ? Math.round(value * 1000) : value
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value.trim())
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return undefined
}

function explicitFireAt(obj: Record<string, unknown> | null): number | undefined {
  if (!obj) return undefined
  for (const key of [
    'fireAt',
    'fire_at',
    'nextRun',
    'next_run',
    'nextFireAt',
    'next_fire_at',
    'scheduledFor',
    'scheduled_for',
  ]) {
    const ts = parseTimestamp(obj[key])
    if (ts !== undefined) return ts
  }
  return undefined
}

function computeFireAt(
  explicit: number | undefined,
  cron: string | undefined,
  now: number,
): number | undefined {
  if (explicit !== undefined) return explicit
  if (!cron) return undefined
  return nextRuns({ kind: 'cron', expression: cron }, now, { count: 1 })[0]?.at
}

function extractId(structured: Record<string, unknown> | null, text: string): string | null {
  for (const key of ['id', 'job_id', 'jobId', 'task_id', 'taskId']) {
    const value = nonEmptyString(structured?.[key])
    if (value) return value
  }
  try {
    const parsed = record(JSON.parse(text))
    if (parsed) {
      for (const key of ['id', 'job_id', 'jobId', 'task_id', 'taskId']) {
        const value = nonEmptyString(parsed[key])
        if (value) return value
      }
    }
  } catch {
    // Not JSON; fall through to text regex.
  }
  const match = JOB_ID_RE.exec(text)
  return nonEmptyString(match?.[1] ?? match?.[2])
}

function parseJobRecord(raw: unknown, fallbackId?: string): ParsedCronJob | null {
  const obj = record(raw)
  if (!obj) return null
  const id =
    nonEmptyString(obj.id) ??
    nonEmptyString(obj.job_id) ??
    nonEmptyString(obj.jobId) ??
    nonEmptyString(obj.task_id) ??
    fallbackId
  if (!id) return null
  // `Stop` hook `SessionCronSummary` uses `schedule`, while `CronList` / `CronCreate` use `cron`.
  const cron =
    nonEmptyString(obj.schedule) ??
    nonEmptyString(obj.cron) ??
    nonEmptyString(obj.expression) ??
    undefined
  const prompt = nonEmptyString(obj.prompt) ?? nonEmptyString(obj.description) ?? undefined
  const recurring = typeof obj.recurring === 'boolean' ? obj.recurring : undefined
  const fireAt = explicitFireAt(obj)
  return {
    id,
    ...(cron ? { cron } : {}),
    ...(prompt ? { prompt } : {}),
    ...(recurring !== undefined ? { recurring } : {}),
    ...(fireAt !== undefined ? { fireAt } : {}),
  }
}

function parseListedJobs(structured: unknown, text: string): ParsedCronJob[] | null {
  let rawArray: unknown[] | null = null
  if (Array.isArray(structured)) {
    rawArray = structured
  } else {
    const obj = record(structured)
    if (obj) {
      for (const key of ['jobs', 'crons', 'tasks', 'session_crons']) {
        if (Array.isArray(obj[key])) {
          rawArray = obj[key]
          break
        }
      }
    }
  }
  if (rawArray === null) {
    if (EMPTY_LIST_RE.test(text)) return []
    if (LOOKUP_ERROR_RE.test(text)) return null
    const start = text.indexOf('[')
    const end = text.lastIndexOf(']')
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(text.slice(start, end + 1)) as unknown
        if (Array.isArray(parsed)) rawArray = parsed
      } catch {
        return null
      }
    }
  }
  if (rawArray === null) return null
  if (rawArray.length === 0) return []
  const out: ParsedCronJob[] = []
  for (const item of rawArray) {
    const parsed = parseJobRecord(item)
    if (parsed) out.push(parsed)
  }
  return out.length > 0 ? out : null
}

function makeTaskView(
  job: ParsedCronJob,
  now: number,
  existing?: BackgroundTaskView,
  entryId?: string,
): BackgroundTaskView {
  const cron = job.cron ?? existing?.schedule?.cron
  const recurring = job.recurring ?? existing?.schedule?.recurring ?? false
  const existingFireAt = existing?.schedule?.fireAt
  const cronChanged =
    job.cron !== undefined &&
    existing?.schedule?.cron !== undefined &&
    job.cron !== existing.schedule.cron
  const fireAt =
    job.fireAt ??
    (!cronChanged && existingFireAt !== undefined && (!recurring || existingFireAt > now)
      ? existingFireAt
      : computeFireAt(undefined, cron, now))
  const title = job.prompt
    ? oneLine(job.prompt, TITLE_LIMIT)
    : existing?.title || (cron ? `Cron (${cron})` : 'Scheduled task')
  const command = cron
    ? recurring
      ? `Cron: ${cron}`
      : `Once: ${cron}`
    : (existing?.command ?? title)
  return {
    id: job.id,
    kind: 'monitor',
    title,
    command,
    status: 'running',
    startedAt: existing?.startedAt ?? now,
    endedAt: null,
    summary: null,
    ...((entryId ?? existing?.entryId) ? { entryId: entryId ?? existing?.entryId } : {}),
    stopCapability: 'ask_agent',
    outputReadable: false,
    schedule: {
      mode: 'cron',
      ...(cron ? { cron } : {}),
      ...(fireAt !== undefined ? { fireAt } : {}),
      recurring,
      survivesRestart: true,
    },
  }
}

export class ClaudeScheduledTracker {
  private readonly items = new Map<string, BackgroundTaskView>()

  get count(): number {
    let n = 0
    for (const task of this.items.values()) {
      if (task.status === 'running') n++
    }
    return n
  }

  get recurringCount(): number {
    let n = 0
    for (const task of this.items.values()) {
      if (task.status === 'running' && task.schedule?.recurring !== false) n++
    }
    return n
  }

  tasks(): BackgroundTaskView[] {
    return [...this.items.values()].map((task) => ({
      ...task,
      ...(task.schedule ? { schedule: { ...task.schedule } } : {}),
    }))
  }

  cancelPrompt(taskId: string): string | null {
    const task = this.items.get(taskId)
    if (!task || task.status !== 'running') return null
    return `Please cancel the scheduled task "${task.title}" (id: ${task.id}) using CronDelete.`
  }

  /** Merges non-scheduled background tasks with scheduled tasks into fresh copies. */
  mergeTasks(background: ReadonlyMap<string, BackgroundTaskView>): BackgroundTaskView[] {
    return [...Array.from(background.values(), (task) => ({ ...task })), ...this.tasks()]
  }

  /** Applies a Claude tool_result block if it targets a scheduled tool, pushing mapper effects. */
  applyBlock(
    ctx: { replaying?: boolean; now: number },
    out: { effects: MapperEffect[] },
    block: { content?: unknown; is_error?: boolean },
    tool: { name: string; input?: unknown } | undefined,
    structured: unknown,
    entryId: string | null | undefined,
    background: ReadonlyMap<string, BackgroundTaskView>,
  ): void {
    if (ctx.replaying || !tool) return
    const text =
      typeof block.content === 'string'
        ? block.content
        : Array.isArray(block.content)
          ? block.content
              .flatMap((item) =>
                item &&
                typeof item === 'object' &&
                (item as { type?: unknown }).type === 'text' &&
                typeof (item as { text?: unknown }).text === 'string'
                  ? [(item as { text: string }).text]
                  : [],
              )
              .join('\n')
          : ''
    this.applyToolResult(
      tool.name,
      tool.input,
      text,
      structured,
      block.is_error === true,
      entryId ?? undefined,
      ctx.now,
      background.values(),
      out.effects,
    )
  }

  /** Tracks `CronCreate`/`CronDelete`/`CronList` tool results and appends updated task/scheduled effects. */
  applyToolResult(
    name: string,
    input: unknown,
    text: string,
    structured: unknown,
    isError: boolean,
    entryId: string | undefined,
    now: number,
    otherTasks: Iterable<BackgroundTaskView>,
    effects: MapperEffect[],
  ): void {
    if (name !== 'CronCreate' && name !== 'CronDelete' && name !== 'CronList') return
    const res = this.onToolResult(name, input, text, structured, isError, entryId, now)
    if (!res.changed && !res.forceSync) return
    effects.push(
      { kind: 'tasks', tasks: [...Array.from(otherTasks, (t) => ({ ...t })), ...this.tasks()] },
      { kind: 'scheduled', jobs: this.count, recurring: this.recurringCount },
    )
  }

  /** Tracks `CronCreate`, `CronDelete`, and `CronList` tool results (skipped during replay). */
  onToolResult(
    name: string,
    input: unknown,
    text: string,
    structured: unknown,
    isError: boolean,
    entryId: string | undefined,
    now: number,
  ): { changed: boolean; forceSync: boolean } {
    if (isError) return { changed: false, forceSync: false }
    const args = record(input)
    const struct = record(structured)

    if (name === 'CronCreate') {
      const id = extractId(struct, text) ?? entryId ?? `cron-${now}`
      const cron =
        nonEmptyString(struct?.schedule) ??
        nonEmptyString(struct?.cron) ??
        nonEmptyString(args?.schedule) ??
        nonEmptyString(args?.cron) ??
        undefined
      const prompt = nonEmptyString(struct?.prompt) ?? nonEmptyString(args?.prompt) ?? undefined
      const recurring = struct?.recurring === false || args?.recurring === false ? false : true
      const fireAt = computeFireAt(explicitFireAt(struct) ?? explicitFireAt(args), cron, now)
      const view = makeTaskView(
        {
          id,
          ...(cron ? { cron } : {}),
          ...(prompt ? { prompt } : {}),
          recurring,
          ...(fireAt !== undefined ? { fireAt } : {}),
        },
        now,
        this.items.get(id),
        entryId,
      )
      this.items.set(id, view)
      this.trimEnded()
      return { changed: true, forceSync: true }
    }

    if (name === 'CronDelete') {
      const targetId =
        nonEmptyString(args?.id) ??
        nonEmptyString(args?.job_id) ??
        nonEmptyString(args?.jobId) ??
        nonEmptyString(args?.task_id) ??
        extractId(struct, text)
      const target = this.findRunning(targetId)
      if (!target) return { changed: false, forceSync: false }
      this.items.set(target.id, {
        ...target,
        status: 'stopped',
        endedAt: now,
        summary: 'Cancelled',
      })
      this.trimEnded()
      return { changed: true, forceSync: true }
    }

    if (name === 'CronList') {
      const listed = parseListedJobs(structured, text)
      if (listed === null) return { changed: false, forceSync: false }
      const changed = this.reconcile(listed, now)
      return { changed: changed || listed.length === 0, forceSync: listed.length === 0 || changed }
    }

    return { changed: false, forceSync: false }
  }

  /** Reconciles against the authoritative `Stop` hook `session_crons` snapshot. */
  syncSessionCrons(
    crons: readonly SessionCronSummary[],
    now = Date.now(),
  ): {
    changed: boolean
    jobs: number
    recurring: number
  } {
    const parsed: ParsedCronJob[] = []
    for (let i = 0; i < crons.length; i++) {
      const job = parseJobRecord(crons[i], `cron-${i + 1}`)
      if (job) parsed.push(job)
    }
    const changed = this.reconcile(parsed, now)
    return { changed, jobs: this.count, recurring: this.recurringCount }
  }

  clear(): boolean {
    if (this.items.size === 0) return false
    this.items.clear()
    return true
  }

  private findRunning(targetId: string | null): BackgroundTaskView | null {
    if (targetId) {
      const direct = this.items.get(targetId)
      if (direct?.status === 'running') return direct
      return null
    }
    let sole: BackgroundTaskView | null = null
    for (const task of this.items.values()) {
      if (task.status !== 'running') continue
      if (sole !== null) return null
      sole = task
    }
    return sole
  }

  private reconcile(listed: readonly ParsedCronJob[], now: number): boolean {
    let changed = false
    const liveIds = new Set<string>()
    for (const job of listed) {
      liveIds.add(job.id)
      let existing = this.items.get(job.id)
      if (!existing && job.cron) {
        // Adopt a `CronCreate` entry whose fallback id came from its tool entry id.
        const fallback = [...this.items.values()].find(
          (item) =>
            item.status === 'running' &&
            !liveIds.has(item.id) &&
            item.entryId === item.id &&
            item.schedule?.cron === job.cron,
        )
        if (fallback) {
          this.items.delete(fallback.id)
          existing = fallback
          changed = true
        }
      }
      const next = makeTaskView(job, now, existing)
      if (
        !existing ||
        existing.status !== 'running' ||
        existing.title !== next.title ||
        existing.command !== next.command ||
        existing.schedule?.cron !== next.schedule?.cron ||
        existing.schedule?.recurring !== next.schedule?.recurring ||
        existing.schedule?.fireAt !== next.schedule?.fireAt
      ) {
        this.items.set(job.id, next)
        changed = true
      }
    }
    for (const [id, task] of this.items) {
      if (task.status !== 'running' || liveIds.has(id)) continue
      this.items.set(id, { ...task, status: 'completed', endedAt: now })
      changed = true
    }
    if (changed) this.trimEnded()
    return changed
  }

  private trimEnded(): void {
    const ended = [...this.items.values()]
      .filter((task) => task.status !== 'running')
      .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
    for (const task of ended.slice(ENDED_KEPT)) {
      this.items.delete(task.id)
    }
  }
}
