import type { KeyboardEvent } from 'react'
import type { BaseUIEvent } from '@base-ui/react/types'
import { isDefaultAgent } from '@shared/agents'
import type { SessionPinScope, SessionSummary } from '@shared/agent-host'
import type { BotWorkVisibility } from '@shared/bots'
import { canCreateChildSession } from '@shared/delegation'
import {
  archiveWavesForAlone,
  canArchiveSession,
  isBotWorkSessionActive,
  rootSessionIds,
} from '@shared/session-archive'
import { sessionPinScope, supportsProjectPin } from '@shared/session-pin'
import type { WorkAtStake } from './running-work'

export {
  archiveWavesForAlone,
  canArchiveSession,
  canCreateChildSession,
  isBotWorkSessionActive,
  rootSessionIds,
}

export type SessionMenuItem =
  | 'stop'
  | 'retry'
  | 'restart'
  | 'open'
  | 'pin'
  | 'pinProject'
  | 'pinGlobal'
  | 'unpin'
  | 'unread'
  | 'remindMenu'
  | 'rename'
  | 'regenerateTitle'
  | 'fork'
  | 'forkSame'
  | 'newInWorktree'
  | 'newSubSession'
  | 'subagents'
  | 'pinMenu'
  | 'worktreeMenu'
  | 'copyMenu'
  | 'referenceInConversation'
  | 'openInSplit'
  | 'pullRequest'
  | 'openInEditor'
  | 'showInFolder'
  | 'openTerminal'
  | 'projectScripts'
  | 'closeTerminals'
  | 'copyResume'
  | 'copySessionId'
  | 'exportConversation'
  | 'showInParent'
  | 'showInProject'
  | 'moveToBotPrivate'
  | 'removeWorktree'
  | 'leave'
  | 'archive'
  | 'delete'

/**
 * Where the menu opens: the row's context menu, or the top bar's More menu, which leaves out what
 * the sidebar row is for and adds what the session in front needs.
 */
export type SessionMenuPlace = 'row' | 'more'

/**
 * The keys that run an item while the menu is open, in `formatShortcut`'s notation: a letter
 * alone, or a key with modifiers.
 */
export const ACCELERATORS: Partial<Record<SessionMenuItem, string>> = {
  stop: 'Mod+.',
  retry: 'T',
  pin: 'P',
  pinProject: 'P',
  pinGlobal: 'Shift+P',
  unpin: 'P',
  unread: 'U',
  rename: 'R',
  fork: 'F',
  showInFolder: 'Alt+Mod+R',
  openTerminal: 'Ctrl+`',
  exportConversation: 'E',
  archive: 'A',
  delete: 'Backspace',
}

/** Archive's second item, beside it for a session with sub-sessions: archive it alone. */
export const ARCHIVE_ALONE = 'Shift+A'

/** Secondary pin accelerator used when a second pin option appears beside the primary pin/unpin item. */
export const PIN_SECONDARY = 'Shift+P'

/** Open in split view's sides, which take their keys while its submenu is open. */
export const SPLIT_ACCELERATORS = { right: 'Mod+\\', below: 'Shift+Mod+\\' } as const

/** The Delete item's second key, which deletes at once when there is nothing to lose. */
export const QUICK_DELETE = 'Mod+Backspace'

/** Brief pointer guard after a session menu opens so stray taps cannot immediately activate Stop. */
export const MENU_STOP_GUARD_MS = 250

/**
 * Whether a Stop click in a session menu looks like an accidental pointer tap right as the menu
 * opened. Keyboard activation and menu accelerators (`detail === 0`) are never delayed.
 */
export function isAccidentalMenuStop(
  openedAt: number | null,
  now: number,
  detail: number | undefined,
): boolean {
  if (!detail || detail <= 0) return false
  return openedAt === null || now - openedAt < MENU_STOP_GUARD_MS
}

export function isRunning(summary: Pick<SessionSummary, 'status'>): boolean {
  return summary.status === 'running' || summary.status === 'awaiting_permission'
}

/** What the session can do where its menu opens. */
export interface SessionMenuContext {
  canFork: boolean
  /** A pane shows the session already. */
  shown?: boolean
  /** This session is the currently active session in front (hides Mention in conversation). */
  current?: boolean
  place?: SessionMenuPlace
  /** Its folder is on this computer, which its file manager and editors open. */
  local: boolean
  /** The terminal may open in its folder. */
  terminal: boolean
  /** The session currently has at least one open terminal. */
  hasTerminals?: boolean
  /** Its harness has a command that resumes it. */
  resume: boolean
  /** The menu's place has a title field to rename it in; true when left out. */
  rename?: boolean
  /** It works in a worktree Kettu made that a fork can share. */
  worktree?: boolean
  /** Its host supports opening a new top-level session in this live worktree. */
  newInWorktree?: boolean
  /** Its worktree can be removed now. */
  removeWorktree?: boolean
  /** Its row's badge lists sub-agents, which the menu lists too. */
  subagents?: boolean
  /** 单窗格会话顶栏菜单支持离开当前会话回到新建会话。 */
  leave?: boolean
  /** True when a Bot work session's linked BotRequest is still active (running/waiting_user). */
  botWorkActive?: boolean
  /** Effective visibility of a Bot work session (`bot_private` or `project`). */
  botWorkVisibility?: BotWorkVisibility | null
  /** True when this Bot work session belongs to a registered project and can toggle visibility. */
  canToggleBotWorkVisibility?: boolean
  /** Its agent can be restarted, or the menu says why not. */
  restart?: boolean
  /** The More menu lists the project's scripts. */
  scripts?: boolean
  /** Its computer keeps reminders. */
  remind?: boolean
}

/**
 * The groups a session's menu shows, by its state and where it opens, with no empty group. A
 * session a pane already shows has no **Open in split view**, which only opens one the split does
 * not hold.
 */
export function sessionMenuGroups(
  summary: Pick<SessionSummary, 'status' | 'parentId' | 'origin' | 'pr' | 'prs'> & {
    archivedAt?: number | null
    pinnedAt?: number | null
    pinScope?: SessionPinScope
    scratch?: boolean
    workPending?: boolean
    stillRunning?: SessionSummary['stillRunning']
  },
  {
    canFork,
    shown = false,
    current = false,
    place = 'row',
    local,
    terminal,
    hasTerminals = false,
    resume,
    rename = true,
    worktree = false,
    newInWorktree = false,
    removeWorktree = false,
    subagents = false,
    leave = false,
    botWorkActive = false,
    botWorkVisibility = null,
    canToggleBotWorkVisibility = false,
    restart = false,
    scripts = false,
    remind = false,
  }: SessionMenuContext,
): SessionMenuItem[][] {
  const running = isRunning(summary)
  const restartItem: SessionMenuItem[] = restart ? ['restart'] : []
  const remindItem: SessionMenuItem[] = remind ? ['remindMenu'] : []
  // Its parent archives and deletes a subagent, so its menu opens it, finds it, or stops it.
  // Keep destructive Stop out of the leading slot so touch long-press / More taps cannot hit it.
  if (summary.origin === 'subagent') {
    return [
      ['open'],
      summary.parentId ? ['showInParent'] : [],
      terminal && hasTerminals ? ['closeTerminals'] : [],
      place === 'more' && leave ? ['leave'] : [],
      running ? ['stop'] : [],
    ].filter((group) => group.length > 0) as SessionMenuItem[][]
  }
  // Bot work sessions: `bot_private` stays watch-only; `project` allows collaborative editing
  // (rename/title regeneration) and moving back to Bot-private.
  if (summary.origin === 'bot_work') {
    const canStop = running || summary.status === 'starting'
    const topLevelUnarchived = summary.parentId === null && summary.archivedAt == null
    const archiveCandidate = botWorkActive ? { ...summary, activeBotRequest: true } : summary
    const canArchive = canArchiveSession(archiveCandidate)
    const showArchive =
      topLevelUnarchived && (canArchive || isBotWorkSessionActive(archiveCandidate))
    const projectVisible = botWorkVisibility === 'project'
    const visibilityItem: SessionMenuItem[] = !canToggleBotWorkVisibility
      ? []
      : projectVisible
        ? ['moveToBotPrivate']
        : ['showInProject']
    const unreadItem: SessionMenuItem[] =
      projectVisible && summary.archivedAt == null ? ['unread'] : []
    const editItems: SessionMenuItem[] =
      projectVisible && rename ? ['rename', 'regenerateTitle'] : []
    const ending: SessionMenuItem[] = [
      ...(place === 'more' && leave ? (['leave'] as const) : []),
      ...(canStop ? (['stop'] as const) : []),
      ...(showArchive ? (['archive'] as const) : []),
    ]
    const groups: SessionMenuItem[][] =
      place === 'more'
        ? [
            [...remindItem, ...editItems, ...visibilityItem, ...restartItem],
            ['openInEditor', 'showInFolder'],
            ['copyMenu'],
            ending,
          ]
        : [
            [...unreadItem, ...remindItem, ...editItems, ...visibilityItem, ...restartItem],
            [
              ...(projectVisible && !current ? (['referenceInConversation'] as const) : []),
              ...(shown ? [] : (['openInSplit'] as const)),
              ...((summary.prs?.length ?? (summary.pr ? 1 : 0)) > 0
                ? (['pullRequest'] as const)
                : []),
              'showInFolder',
              'copyMenu',
            ],
            ending,
          ]
    const missing = new Set<SessionMenuItem>(local ? [] : ['openInEditor', 'showInFolder'])
    return groups
      .map((group) => group.filter((item) => !missing.has(item)))
      .filter((group) => group.length > 0)
  }
  // The Bot's page and its chat menu manage a Bot's chat, so its row only recovers it, marks it
  // unread, regenerates its title, copies or exports it, and stops it.
  if (summary.origin === 'bot_main') {
    const recovery: SessionMenuItem[] =
      !running && (summary.status === 'failed' || summary.status === 'auth_required')
        ? ['retry']
        : []
    const groups: SessionMenuItem[][] = [
      recovery,
      ['unread', ...(place === 'row' && rename ? (['regenerateTitle'] as const) : [])],
      ['copyMenu', ...restartItem],
      running ? ['stop'] : [],
    ]
    return groups.filter((group) => group.length > 0)
  }
  const topLevel = summary.parentId === null && summary.origin !== 'task'
  const pinItems = sessionPinItems(summary)
  const canArchive = canArchiveSession(summary)
  const { status } = summary
  const forks: SessionMenuItem[] =
    topLevel && canFork ? (worktree ? ['fork', 'forkSame'] : ['fork']) : []
  const newInWorktreeItems: SessionMenuItem[] = topLevel && newInWorktree ? ['newInWorktree'] : []
  const newSubSession: SessionMenuItem[] = canCreateChildSession(summary) ? ['newSubSession'] : []
  const ending: SessionMenuItem[] = [
    ...(place === 'row' ? (['closeTerminals'] as const) : []),
    ...(place === 'more' && leave ? (['leave'] as const) : []),
    ...(removeWorktree ? (['removeWorktree'] as const) : []),
    ...(running ? (['stop'] as const) : []),
    ...(canArchive ? (['archive'] as const) : []),
    'delete',
  ]
  const recovery: SessionMenuItem[] =
    !running && (status === 'failed' || status === 'auth_required') ? ['retry'] : []
  if (place === 'row') {
    // The row menu keeps one level within 14 rows: the pin, worktree and copy choices sit in
    // submenus, and the rare items show only when they apply.
    const worktreeItems = rowWorktreeItems({
      topLevel,
      canFork,
      worktree,
      newInWorktree,
      removeWorktree,
    })
    const groups: SessionMenuItem[][] = [
      running ? ['stop'] : recovery,
      [
        ...(pinItems.length > 1 ? (['pinMenu'] as const) : pinItems),
        'unread',
        ...remindItem,
        'rename',
        'regenerateTitle',
      ],
      [
        ...(summary.origin === 'user' && !current ? (['referenceInConversation'] as const) : []),
        ...(shown ? [] : (['openInSplit'] as const)),
        ...((summary.prs?.length ?? (summary.pr ? 1 : 0)) > 0 ? (['pullRequest'] as const) : []),
        'showInFolder',
      ],
      [
        ...(topLevel && canFork ? (['fork'] as const) : []),
        ...newSubSession,
        ...(subagents ? (['subagents'] as const) : []),
        ...(worktreeItems.length > 0 ? (['worktreeMenu'] as const) : []),
        'copyMenu',
        ...restartItem,
      ],
      ['closeTerminals', ...(canArchive ? (['archive'] as const) : []), 'delete'],
    ]
    const hidden = new Set<SessionMenuItem>([
      ...(local ? [] : (['showInFolder'] as const)),
      ...(terminal && hasTerminals ? [] : (['closeTerminals'] as const)),
      ...(rename ? [] : (['rename', 'regenerateTitle'] as const)),
    ])
    return groups
      .map((group) => group.filter((item) => !hidden.has(item)))
      .filter((group) => group.length > 0)
  }
  const groups: SessionMenuItem[][] =
    place === 'more'
      ? [
          recovery,
          [
            ...remindItem,
            'rename',
            'regenerateTitle',
            ...pinItems,
            ...forks,
            ...newInWorktreeItems,
          ],
          [
            'openInEditor',
            'showInFolder',
            'openTerminal',
            ...(scripts ? (['projectScripts'] as const) : []),
            'closeTerminals',
          ],
          ['copyMenu', ...restartItem],
          ending,
        ]
      : [
          recovery,
          [...pinItems, 'unread', 'rename', 'regenerateTitle'],
          [
            ...forks,
            ...newInWorktreeItems,
            ...newSubSession,
            ...(subagents ? (['subagents'] as const) : []),
          ],
          [
            ...(summary.origin === 'user' && !current
              ? (['referenceInConversation'] as const)
              : []),
            ...(shown ? [] : (['openInSplit'] as const)),
            ...((summary.prs?.length ?? (summary.pr ? 1 : 0)) > 0
              ? (['pullRequest'] as const)
              : []),
            'copyResume',
            'copySessionId',
            'showInFolder',
            'exportConversation',
            ...restartItem,
          ],
          ending,
        ]
  const missing = new Set<SessionMenuItem>([
    ...(local ? [] : (['openInEditor', 'showInFolder'] as const)),
    ...(terminal ? [] : (['openTerminal'] as const)),
    ...(terminal && hasTerminals ? [] : (['closeTerminals'] as const)),
    ...(resume ? [] : (['copyResume'] as const)),
    ...(rename ? [] : (['rename', 'regenerateTitle'] as const)),
  ])
  return groups
    .map((group) => group.filter((item) => !missing.has(item)))
    .filter((group) => group.length > 0)
}

/**
 * A top-level session's pin choices: both scopes for a session in a project, the one it lacks
 * beside Unpin once pinned, and a plain Pin or Unpin where only the global scope exists.
 */
export function sessionPinItems(
  summary: Pick<SessionSummary, 'parentId' | 'origin'> & {
    pinnedAt?: number | null
    pinScope?: SessionPinScope
    scratch?: boolean
  },
): SessionMenuItem[] {
  if (summary.parentId !== null || summary.origin === 'task') return []
  const scratch = summary.scratch ?? false
  if (!supportsProjectPin({ parentId: summary.parentId, origin: summary.origin, scratch })) {
    return ['pin']
  }
  const scope = sessionPinScope({
    pinnedAt: summary.pinnedAt ?? null,
    pinScope: summary.pinScope,
    scratch,
  })
  return scope === 'project'
    ? ['unpin', 'pinGlobal']
    : scope === 'global'
      ? ['unpin', 'pinProject']
      : ['pinProject', 'pinGlobal']
}

/** What the row menu's Worktree submenu holds: the forks and new sessions that share it, and removing it. */
export function rowWorktreeItems({
  topLevel,
  canFork,
  worktree,
  newInWorktree,
  removeWorktree,
}: {
  topLevel: boolean
  canFork: boolean
  worktree: boolean
  newInWorktree: boolean
  removeWorktree: boolean
}): SessionMenuItem[] {
  return [
    ...(topLevel && canFork && worktree ? (['forkSame'] as const) : []),
    ...(topLevel && newInWorktree ? (['newInWorktree'] as const) : []),
    ...(removeWorktree ? (['removeWorktree'] as const) : []),
  ]
}

/** What the Copy and export submenu holds. */
export function rowCopyItems({ resume }: { resume: boolean }): SessionMenuItem[] {
  return [...(resume ? (['copyResume'] as const) : []), 'copySessionId', 'exportConversation']
}

export type MultiSessionMenuItem =
  | 'referenceInConversation'
  | 'stop'
  | 'read'
  | 'unread'
  | 'pin'
  | 'pinProject'
  | 'pinGlobal'
  | 'unpin'
  | 'archive'
  | 'delete'

export const MULTI_ACCELERATORS: Partial<Record<MultiSessionMenuItem, string>> = {
  stop: 'Mod+.',
  read: 'U',
  unread: 'U',
  archive: 'A',
}

/**
 * The menu for several sessions at once: only what applies to every one of them, so an item never
 * does something to a part of the selection and skips the rest. `isProjectBotWork` tells which are
 * a Bot's work sessions shown in their project, which have an unread state of their own.
 */
export function multiSessionMenuGroups(
  summaries: readonly (Pick<
    SessionSummary,
    'status' | 'parentId' | 'origin' | 'attention' | 'pinnedAt'
  > & {
    archivedAt?: number | null
    manualUnread?: true
    pinScope?: SessionPinScope
    scratch?: boolean
    workPending?: boolean
    stillRunning?: SessionSummary['stillRunning']
  })[],
  isProjectBotWork: (index: number) => boolean = () => false,
  isActiveBotWork?: (index: number) => boolean,
): MultiSessionMenuItem[][] {
  const every = (test: (s: (typeof summaries)[number], index: number) => boolean) =>
    summaries.length > 0 && summaries.every(test)
  const own = every(
    (s) => s.origin !== 'subagent' && s.origin !== 'bot_work' && s.origin !== 'bot_main',
  )
  const topLevel = own && every((s) => s.parentId === null && s.origin !== 'task')
  // Allow ordinary sessions, ordinary sub-sessions, and finished top-level bot_work in bulk archive
  // while keeping subagent, bot_main, task, and running/active/nested bot_work boundaries intact.
  const canArchive = every((s, index) =>
    canArchiveSession(isActiveBotWork?.(index) === true ? { ...s, activeBotRequest: true } : s),
  )
  const running = every(isRunning)
  const unread = (s: (typeof summaries)[number]) =>
    s.attention === 'unread' || s.manualUnread === true
  const canMark = every(
    (s, index) => s.origin !== 'subagent' && (s.origin !== 'bot_work' || isProjectBotWork(index)),
  )
  const reading: MultiSessionMenuItem[] = !canMark ? [] : every(unread) ? ['read'] : ['unread']
  const allProject =
    topLevel &&
    every((s) =>
      supportsProjectPin({
        parentId: s.parentId,
        origin: s.origin,
        scratch: s.scratch ?? false,
      }),
    )
  const scopeOf = (s: (typeof summaries)[number]) =>
    sessionPinScope({
      pinnedAt: s.pinnedAt,
      pinScope: s.pinScope,
      scratch: s.scratch ?? false,
    })
  const pinning: MultiSessionMenuItem[] = !topLevel
    ? []
    : every((s) => scopeOf(s) !== null)
      ? allProject && every((s) => scopeOf(s) === 'project')
        ? ['unpin', 'pinGlobal']
        : allProject && every((s) => scopeOf(s) === 'global')
          ? ['unpin', 'pinProject']
          : ['unpin']
      : every((s) => scopeOf(s) === null)
        ? allProject
          ? ['pinProject', 'pinGlobal']
          : ['pin']
        : []
  const canReference = every(
    (s) => s.origin === 'user' || (s.origin === 'bot_work' && s.parentId === null),
  )
  const groups: MultiSessionMenuItem[][] = [
    canReference ? ['referenceInConversation'] : [],
    [...reading, ...pinning],
    [
      ...(running ? (['stop'] as const) : []),
      ...(canArchive ? (['archive'] as const) : []),
      ...(own && every((s) => !isRunning(s)) ? (['delete'] as const) : []),
    ],
  ]
  return groups.filter((group) => group.length > 0)
}

/** Runs one call per id, all at once: the ids that went through, and the errors of the rest. */
export async function settle(
  ids: readonly string[],
  run: (id: string) => Promise<unknown>,
): Promise<{ done: string[]; errors: unknown[] }> {
  const results = await Promise.allSettled(ids.map(async (id) => run(id)))
  const done: string[] = []
  const errors: unknown[] = []
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') done.push(ids[index]!)
    else errors.push(result.reason)
  })
  return { done, errors }
}

/**
 * Whether the Delete item's second key deletes at once: no sub-session goes with them, their
 * folders hold no uncommitted file, and every host confirmed no running work. A folder the host
 * could not read (`null`) or an unverified running-work check blocks quick delete.
 */
export function canDeleteAtOnce(
  files: readonly (number | null)[],
  withChildren: boolean,
  work: Pick<WorkAtStake, 'items' | 'unverified'> | null,
): boolean {
  if (!work || work.unverified || work.items.length > 0) return false
  return !withChildren && files.every((count) => count === 0)
}

/**
 * The command that resumes the session in its harness's own CLI, run from its folder as its host
 * writes it, quoted for that host's shell by the path's form; null for a harness without one, or
 * an added agent, whose CLI reads another config folder.
 */
export function resumeCommand(
  summary: Pick<SessionSummary, 'agentId' | 'acpSessionId'>,
  folder: string,
): string | null {
  const id = summary.acpSessionId
  if (!id || !isDefaultAgent(summary.agentId)) return null
  const windows = /^[a-z]:[\\/]/i.test(folder) || folder.startsWith('\\\\')
  const quote = windows ? quoteWindows : quotePosix
  // cmd's cd keeps the shell's drive and refuses a network path; pushd does neither.
  const cd = `${windows ? 'pushd' : 'cd'} ${quote(folder)} && `
  switch (summary.agentId) {
    case 'claude-code':
      return `${cd}claude --resume ${quote(id)}`
    case 'codex':
      return `${cd}codex resume ${quote(id)}`
    default:
      return null
  }
}

function quotePosix(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`
}

function quoteWindows(arg: string): string {
  return /^[\w@%+=:,./\\-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '""')}"`
}

/** Whether a key press is the shortcut, written in `formatShortcut`'s notation. */
export function matchesShortcut(
  event: Pick<
    globalThis.KeyboardEvent,
    'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'
  >,
  shortcut: string,
  mac: boolean,
): boolean {
  const parts = shortcut.split('+')
  // A lone "+" key would split into empty parts; no accelerator uses it.
  const key = parts.pop()!
  const want = new Set(parts)
  const mod = want.has('Mod')
  const ctrl = want.has('Ctrl') || (mod && !mac)
  const meta = mod && mac
  if (event.metaKey !== meta || event.ctrlKey !== ctrl) return false
  if (event.altKey !== want.has('Alt') || event.shiftKey !== want.has('Shift')) return false
  switch (key) {
    case '.':
      return event.code === 'Period' || event.key === '.'
    case '`':
      return event.code === 'Backquote'
    case '\\':
      return event.code === 'Backslash'
    case 'Backspace':
      return event.key === 'Backspace' || event.key === 'Delete'
    default:
      // A letter is the one the layout types. Where `key` is another character, as with Alt held
      // on macOS or on a layout without Latin letters, the physical key decides.
      if (/^[a-z]$/i.test(event.key)) return event.key.toUpperCase() === key
      return event.code === `Key${key.toUpperCase()}`
  }
}

/**
 * Runs the item whose accelerator was pressed, in place of the menu's first-letter typeahead. Keys
 * pressed in a submenu reach this through React's tree but belong to the submenu. The Delete item's
 * second key clicks it with the main modifier held, which its handler reads.
 */
export function runSessionMenuAccelerator(
  event: BaseUIEvent<KeyboardEvent<HTMLElement>>,
  mac: boolean,
): void {
  if (!event.currentTarget.contains(event.target as Node)) return
  const letter = /^[a-z]$/i.test(event.key) && !event.metaKey && !event.ctrlKey && !event.altKey
  if (letter) event.preventBaseUIHandler()
  const items = event.currentTarget.querySelectorAll<HTMLElement>(
    '[data-accelerator]:not([data-disabled])',
  )
  for (const item of items) {
    const quick = item.dataset.quickAccelerator
    if (quick && matchesShortcut(event.nativeEvent, quick, mac)) {
      event.preventDefault()
      event.preventBaseUIHandler()
      item.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: mac, ctrlKey: !mac }),
      )
      return
    }
    if (matchesShortcut(event.nativeEvent, item.dataset.accelerator!, mac)) {
      event.preventDefault()
      event.preventBaseUIHandler()
      item.click()
      return
    }
  }
}
