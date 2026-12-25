import type { TFunction } from 'i18next'
import type { ActiveControl, ControlAsk, SurfaceControl } from '@shared/control'
import {
  isAgentPasswordWaiting,
  type TerminalOwner,
  type TerminalWaitingSource,
} from '@shared/terminal-host'
import type { SessionSummary } from '@shared/agent-host'
import { isScheduledOnlyBackground, resolveScheduledFireAt } from '@shared/scheduled-tasks'
import type { BackgroundTaskView, ComputerUseView } from '@shared/thread'
import { countdown, scheduledTime, timeLeft } from '@renderer/lib/format'

export type DockPriority = 1 | 2 | 3 | 4 | 5
export type DockTone = 'agent' | 'asks' | 'you' | 'computer' | 'neutral'
export type DockGroupKind = 'terminals' | 'devices' | 'background'
export type DockPopoverMode = null | 'rest' | 'primary-group'

export interface BackgroundWork {
  commands: number
  subagents: number
  monitors: number
  workflows: number
  scheduled: number
  nextScheduledAt?: number
  reportsBack: boolean
  unnamed: boolean
}

/** One running task or sub-agent the dock lists, with its own stop control. */
export type BackgroundItem =
  | { kind: 'task'; id: string; task: BackgroundTaskView }
  | { kind: 'agent'; id: string; child: SessionSummary; startedAt: number | null }

/** Past this long, a running task's time turns to the warning color. */
export const LONG_RUNNING_MS = 10 * 60_000

export interface ScheduleHint {
  /** Nearest fire timestamp (ms) when a single one-shot timer is running and no cron runs. */
  fireAt: number | null
  /** Cron expression when a single recurring cron is running and no one-shot timer runs. */
  cron: string | null
}

export interface DockGroupItem {
  id: string
  name: string
  acting: boolean
  surface: 'terminal' | 'device'
}

export interface DockTerminalInput {
  id: string
  name: string
  control: SurfaceControl
  waiting: 'password' | null
  waitingSource?: TerminalWaitingSource | null
  owner?: TerminalOwner | null
}

export interface DockDeviceInput {
  id: string
  name: string
  control: ActiveControl
}

export interface DockInput {
  computer: ComputerUseView | null
  computerWaitingApp: string | null
  computerStopping: boolean
  browser: ActiveControl | null
  devices: readonly DockDeviceInput[]
  terminals: readonly DockTerminalInput[]
  background: BackgroundWork | null
  /** What `background` counts, as far as the dock can name it. */
  backgroundItems?: readonly BackgroundItem[]
  hasAgent: boolean
}

export type DockEntry =
  | {
      key: string
      kind: 'computer-waiting'
      priority: 1
      tone: 'asks'
      app: string
    }
  | {
      key: string
      kind: 'terminal-password'
      priority: 1
      tone: 'asks'
      id: string
      name: string
    }
  | {
      key: string
      kind: 'browser-asks'
      priority: 1
      tone: 'asks'
      ask: ControlAsk
    }
  | {
      key: string
      kind: 'device-asks'
      priority: 1
      tone: 'asks'
      id: string
      name: string
      ask: ControlAsk
    }
  | {
      key: string
      kind: 'terminal-asks'
      priority: 1
      tone: 'asks'
      id: string
      name: string
      ask: ControlAsk
    }
  | {
      key: string
      kind: 'computer-asks'
      priority: 1
      tone: 'asks'
      app: string | null
      ask: ControlAsk
      remoteHost: { hostId: string; hostName: string } | null
    }
  | {
      key: string
      kind: 'computer-stopping'
      priority: 2
      tone: 'computer'
    }
  | {
      key: string
      kind: 'computer-agent'
      priority: 2
      tone: 'computer'
      app: string | null
      appPath: string | null
      looking: boolean
      remoteHost: { hostId: string; hostName: string } | null
    }
  | {
      key: string
      kind: 'computer-you'
      priority: 3
      tone: 'you'
      app: string | null
      remoteHost: { hostId: string; hostName: string } | null
    }
  | {
      key: string
      kind: 'browser-you'
      priority: 3
      tone: 'you'
    }
  | {
      key: string
      kind: 'device-you'
      priority: 3
      tone: 'you'
      id: string
      name: string
    }
  | {
      key: string
      kind: 'terminal-you'
      priority: 3
      tone: 'you'
      id: string
      name: string
    }
  | {
      key: string
      kind: 'browser-agent'
      priority: 4
      tone: 'agent'
      acting: boolean
    }
  | {
      key: string
      kind: 'device-agent'
      priority: 4
      tone: 'agent'
      id: string
      name: string
      acting: boolean
    }
  | {
      key: string
      kind: 'device-group'
      groupKind: 'devices'
      priority: 4
      tone: 'agent'
      items: DockGroupItem[]
    }
  | {
      key: string
      kind: 'terminal-agent'
      priority: 4
      tone: 'agent'
      id: string
      name: string
      acting: boolean
    }
  | {
      key: string
      kind: 'terminal-group'
      groupKind: 'terminals'
      priority: 4
      tone: 'agent'
      items: DockGroupItem[]
    }
  | {
      key: string
      kind: 'background'
      priority: 5
      tone: 'neutral'
      work: BackgroundWork
      items: readonly BackgroundItem[]
    }

export type DockGroupEntry = Extract<DockEntry, { kind: 'terminal-group' | 'device-group' }>

export function isDockGroupEntry(entry: DockEntry | null | undefined): entry is DockGroupEntry {
  return entry?.kind === 'terminal-group' || entry?.kind === 'device-group'
}

/** How many tasks and sub-agents the host counts as running. */
function backgroundTotal(work: BackgroundWork): number {
  return work.commands + work.subagents + work.monitors + work.workflows + work.scheduled
}

/** The only thing running in the background, when the dock can name it. */
export function soleBackgroundItem(
  entry: Extract<DockEntry, { kind: 'background' }>,
): BackgroundItem | null {
  return entry.items.length === 1 && backgroundTotal(entry.work) <= 1 ? entry.items[0]! : null
}

/** The group a row opens in place, null for a row that stands for one thing. */
export function dockGroupKind(entry: DockEntry | null | undefined): DockGroupKind | null {
  if (isDockGroupEntry(entry)) return entry.groupKind
  if (entry?.kind !== 'background' || entry.items.length === 0) return null
  return soleBackgroundItem(entry) ? null : 'background'
}

/**
 * The running tasks and sub-agents behind the host's counts, the longest running first. Like the
 * counts, it leaves out daemons and, once a Swarm's workers are idle, its preview servers.
 */
export function listBackgroundItems(
  work: BackgroundWork,
  tasks: readonly BackgroundTaskView[],
  agents: readonly { child: SessionSummary; startedAt: number | null }[],
  hasSwarm: boolean,
): BackgroundItem[] {
  const items: BackgroundItem[] = []
  if (work.subagents > 0) {
    for (const { child, startedAt } of agents) {
      items.push({ kind: 'agent', id: child.id, child, startedAt })
    }
  }
  for (const task of tasks) {
    if (task.status !== 'running') continue
    if (!task.schedule) {
      if (task.daemon === true && task.kind !== 'monitor') continue
      if (hasSwarm && work.subagents === 0 && task.kind === 'shell') continue
    }
    items.push({ kind: 'task', id: task.id, task })
  }
  const order = (item: BackgroundItem) => runningSince(item) ?? Number.POSITIVE_INFINITY
  return items.sort((a, b) => {
    const [left, right] = [order(a), order(b)]
    return left === right ? 0 : left - right
  })
}

/** When an item started; null for a timer or cron, which waits rather than runs. */
export function runningSince(item: BackgroundItem): number | null {
  if (item.kind === 'agent') return item.startedAt
  const mode = item.task.schedule?.mode
  return mode === 'timer' || mode === 'cron' ? null : item.task.startedAt
}

/**
 * Extracts the earliest next-trigger timestamp and optional cron expression across active
 * scheduled tasks so the dock can show the next trigger time instead of a running spinner.
 */
export function selectScheduleHint(
  tasks: readonly BackgroundTaskView[] | undefined,
  now = Date.now(),
): ScheduleHint {
  if (!tasks || tasks.length === 0) return { fireAt: null, cron: null }
  let fireAt: number | null = null
  let cron: string | null = null
  let scheduledCount = 0
  for (const task of tasks) {
    if (task.status !== 'running' || !task.schedule) continue
    const mode = task.schedule.mode
    if (mode !== 'timer' && mode !== 'cron') continue
    scheduledCount++
    const nextAt = resolveScheduledFireAt(task.schedule, now)
    if (nextAt !== null && (fireAt === null || nextAt < fireAt)) fireAt = nextAt
    if (mode === 'cron' && task.schedule.cron && cron === null) cron = task.schedule.cron
  }
  return { fireAt, cron: scheduledCount === 1 ? cron : null }
}

export interface BackgroundDisplay {
  /** Primary concise label for a full dock row (e.g. "2 sub-agents running"). */
  headline: string
  /** Compact phrase for the Tier 2 summary strip (e.g. "2 sub-agents"). */
  summary: string
  /** Optional secondary hint when the background work reports back on completion. */
  hint: string | null
  /** Whether the display depends on a live countdown timer. */
  hasCountdown: boolean
}

/**
 * Formats background work into concise primary and summary phrases, preserving full support for
 * sub-agents, shell commands, monitors, scheduled timers/crons, and unnamed tasks.
 */
export function formatBackgroundDisplay(
  t: TFunction<'session'>,
  work: BackgroundWork,
  hint: ScheduleHint,
  nowMs?: number,
): BackgroundDisplay {
  const { commands, subagents, monitors, workflows, scheduled } = work
  const total = backgroundTotal(work)
  const reportsHint = work.reportsBack ? t('stillRunning.reportsBack') : null
  const now = nowMs ?? Date.now()

  if (total === 0) {
    return {
      headline: t('stillRunning.dockUnnamed'),
      summary: t('stillRunning.summaryUnnamed'),
      hint: reportsHint,
      hasCountdown: false,
    }
  }

  if (isScheduledOnlyBackground(work)) {
    const nextAt = hint.fireAt ?? work.nextScheduledAt ?? null
    let nextHint: string
    let hasCountdown = false
    if (nextAt !== null) {
      const remaining = nextAt - now
      if (remaining > 0 && remaining < 60_000) {
        hasCountdown = true
        nextHint = t('stillRunning.nextIn', { left: countdown(remaining) })
      } else {
        nextHint = t('stillRunning.nextAt', { time: scheduledTime(nextAt, now) })
      }
    } else if (hint.cron !== null) {
      nextHint = t('stillRunning.cronExpr', { cron: hint.cron })
    } else {
      nextHint = t('stillRunning.waitingForTime')
    }
    return {
      headline: t('stillRunning.dockScheduled', { count: scheduled }),
      summary: t('stillRunning.scheduled', { count: scheduled }),
      hint: nextHint,
      hasCountdown,
    }
  }

  if (monitors === 0 && workflows === 0 && scheduled === 0) {
    const agents = t('stillRunning.subagents', { count: subagents })
    const shell = t('stillRunning.commands', { count: commands })
    const what =
      commands === 0
        ? agents
        : subagents === 0
          ? shell
          : t('stillRunning.both', { subagents: agents, commands: shell })
    return {
      headline: t('stillRunning.dockRunning', { work: what }),
      summary: what,
      hint: reportsHint,
      hasCountdown: false,
    }
  }

  const parts: string[] = []
  if (subagents > 0) parts.push(t('stillRunning.subagents', { count: subagents }))
  if (commands > 0) parts.push(t('stillRunning.commands', { count: commands }))
  if (workflows > 0) parts.push(t('stillRunning.workflows', { count: workflows }))
  if (monitors > 0) parts.push(t('stillRunning.monitors', { count: monitors }))

  let hasCountdown = false
  if (scheduled === 1 && hint.fireAt !== null) {
    hasCountdown = true
    const left = timeLeft(Math.max(0, hint.fireAt - (nowMs ?? Date.now())))
    parts.push(t('stillRunning.timerLeft', { left }))
  } else if (scheduled > 0) {
    parts.push(
      scheduled === 1 && hint.cron !== null
        ? t('stillRunning.cronExpr', { cron: hint.cron })
        : t('stillRunning.scheduled', { count: scheduled }),
    )
  }

  const what = parts.join(t('stillRunning.listSeparator'))
  return {
    headline: t('stillRunning.dockRunning', { work: what }),
    summary: what,
    hint: reportsHint,
    hasCountdown,
  }
}

/**
 * Formats the preview suffix for a folded group (first 2 names, plus overflow marker when > 2).
 */
export function formatGroupPreview(
  t: TFunction<'control'>,
  items: readonly DockGroupItem[],
): string {
  const sep = t('dock.nameSeparator')
  const shown = items
    .slice(0, 2)
    .map((item) => item.name)
    .join(sep)
  const more = items.length - 2
  if (more > 0) return t('dock.groupPreviewMore', { names: shown, more })
  return t('dock.groupPreview', { names: shown })
}

/**
 * Builds the unified live dock entry list sorted strictly from P1 (needs immediate user action)
 * down to P5 (background still-running tasks). P1 items are never folded into groups; P4 agent
 * terminals or devices fold into a single collapsible group when 2 or more are active.
 */
export function buildDockEntries(input: DockInput): DockEntry[] {
  const p1: DockEntry[] = []
  const p2: DockEntry[] = []
  const p3: DockEntry[] = []
  const p4: DockEntry[] = []
  const p5: DockEntry[] = []

  const {
    computer,
    computerWaitingApp,
    computerStopping,
    browser,
    devices,
    terminals,
    background,
    backgroundItems = [],
    hasAgent,
  } = input

  // Computer use: stopping takes precedence over waiting app, matching ComputerLabel behavior.
  if (computer) {
    if (computerStopping) {
      p2.push({
        key: 'computer:stopping',
        kind: 'computer-stopping',
        priority: 2,
        tone: 'computer',
      })
    } else if (computerWaitingApp) {
      p1.push({
        key: 'computer:waiting',
        kind: 'computer-waiting',
        priority: 1,
        tone: 'asks',
        app: computerWaitingApp,
      })
    } else if (hasAgent) {
      if (computer.ask) {
        p1.push({
          key: 'computer:asks',
          kind: 'computer-asks',
          priority: 1,
          tone: 'asks',
          app: computer.app,
          ask: computer.ask,
          remoteHost: computer.remoteHost ?? null,
        })
      } else if (computer.control === 'you') {
        p3.push({
          key: 'computer:you',
          kind: 'computer-you',
          priority: 3,
          tone: 'you',
          app: computer.app,
          remoteHost: computer.remoteHost ?? null,
        })
      } else {
        p2.push({
          key: 'computer:agent',
          kind: 'computer-agent',
          priority: 2,
          tone: 'computer',
          app: computer.app,
          appPath: computer.appPath ?? null,
          looking: !!computer.app && computer.action === 'read',
          remoteHost: computer.remoteHost ?? null,
        })
      }
    }
  }

  if (hasAgent) {
    // Browser
    if (browser) {
      if (browser.kind === 'asks') {
        p1.push({
          key: 'browser:asks',
          kind: 'browser-asks',
          priority: 1,
          tone: 'asks',
          ask: browser.ask,
        })
      } else if (browser.kind === 'you') {
        p3.push({ key: 'browser:you', kind: 'browser-you', priority: 3, tone: 'you' })
      } else {
        p4.push({
          key: 'browser:agent',
          kind: 'browser-agent',
          priority: 4,
          tone: 'agent',
          acting: browser.acting,
        })
      }
    }

    // Devices
    const agentDevices: DockGroupItem[] = []
    for (const device of devices) {
      if (device.control.kind === 'asks') {
        p1.push({
          key: `device:asks:${device.id}`,
          kind: 'device-asks',
          priority: 1,
          tone: 'asks',
          id: device.id,
          name: device.name,
          ask: device.control.ask,
        })
      } else if (device.control.kind === 'you') {
        p3.push({
          key: `device:you:${device.id}`,
          kind: 'device-you',
          priority: 3,
          tone: 'you',
          id: device.id,
          name: device.name,
        })
      } else {
        agentDevices.push({
          id: device.id,
          name: device.name,
          acting: device.control.acting,
          surface: 'device',
        })
      }
    }
    if (agentDevices.length === 1) {
      const only = agentDevices[0]!
      p4.push({
        key: `device:agent:${only.id}`,
        kind: 'device-agent',
        priority: 4,
        tone: 'agent',
        id: only.id,
        name: only.name,
        acting: only.acting,
      })
    } else if (agentDevices.length >= 2) {
      p4.push({
        key: 'group:devices',
        kind: 'device-group',
        groupKind: 'devices',
        priority: 4,
        tone: 'agent',
        items: agentDevices,
      })
    }

    // Terminals: agent-awaited password requests and asks always stay ungrouped in P1.
    const agentTerminals: DockGroupItem[] = []
    for (const terminal of terminals) {
      if (
        isAgentPasswordWaiting({
          waiting: terminal.waiting,
          waitingSource: terminal.waitingSource,
          owner: terminal.owner ?? null,
          control: terminal.control,
        })
      ) {
        p1.push({
          key: `terminal:password:${terminal.id}`,
          kind: 'terminal-password',
          priority: 1,
          tone: 'asks',
          id: terminal.id,
          name: terminal.name,
        })
        continue
      }
      if (terminal.control.kind === 'idle') continue
      if (terminal.control.kind === 'asks') {
        p1.push({
          key: `terminal:asks:${terminal.id}`,
          kind: 'terminal-asks',
          priority: 1,
          tone: 'asks',
          id: terminal.id,
          name: terminal.name,
          ask: terminal.control.ask,
        })
      } else if (terminal.control.kind === 'you') {
        p3.push({
          key: `terminal:you:${terminal.id}`,
          kind: 'terminal-you',
          priority: 3,
          tone: 'you',
          id: terminal.id,
          name: terminal.name,
        })
      } else {
        agentTerminals.push({
          id: terminal.id,
          name: terminal.name,
          acting: terminal.control.acting,
          surface: 'terminal',
        })
      }
    }
    if (agentTerminals.length === 1) {
      const only = agentTerminals[0]!
      p4.push({
        key: `terminal:agent:${only.id}`,
        kind: 'terminal-agent',
        priority: 4,
        tone: 'agent',
        id: only.id,
        name: only.name,
        acting: only.acting,
      })
    } else if (agentTerminals.length >= 2) {
      p4.push({
        key: 'group:terminals',
        kind: 'terminal-group',
        groupKind: 'terminals',
        priority: 4,
        tone: 'agent',
        items: agentTerminals,
      })
    }
  }

  // Background still-running work (P5)
  if (background) {
    p5.push({
      key: 'background',
      kind: 'background',
      priority: 5,
      tone: 'neutral',
      work: background,
      items: backgroundItems,
    })
  }

  return [...p1, ...p2, ...p3, ...p4, ...p5]
}

/**
 * Reconciles popover visibility and expanded groups against the latest entries so the popover
 * automatically closes when the dock collapses to a single row or the primary group disappears.
 */
export function reconcilePopoverState(
  mode: DockPopoverMode,
  expandedGroups: ReadonlySet<DockGroupKind>,
  entries: readonly DockEntry[],
): { mode: DockPopoverMode; expandedGroups: Set<DockGroupKind> } {
  const primary = entries[0] ?? null
  const rest = entries.slice(1)

  if (mode === 'rest') {
    if (rest.length === 0) return { mode: null, expandedGroups: new Set() }
    const available = new Set<DockGroupKind>()
    for (const entry of rest) {
      const kind = dockGroupKind(entry)
      if (kind) available.add(kind)
    }
    const nextExpanded = new Set<DockGroupKind>()
    for (const kind of expandedGroups) {
      if (available.has(kind)) nextExpanded.add(kind)
    }
    return { mode: 'rest', expandedGroups: nextExpanded }
  }

  if (mode === 'primary-group') {
    if (!dockGroupKind(primary)) return { mode: null, expandedGroups: new Set() }
    return { mode: 'primary-group', expandedGroups: new Set() }
  }

  return { mode: null, expandedGroups: new Set() }
}
