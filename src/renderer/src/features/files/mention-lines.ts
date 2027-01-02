// Mentions files, folders, and lines picked in the Files pane in the composer of the session or
// New session screen the pane serves, with the file attached as a chosen mention attaches it; and
// quotes a passage selected in an open file there.

import { useMemo } from 'react'
import { EditorView } from '@codemirror/view'
import type { SelectedLineRange } from '@pierre/diffs'
import type { Project, SessionSummary } from '@shared/agent-host'
import type { ComposerContent } from '@shared/composer-content'
import { formatDiffMentionText, type DiffAskSide } from '@shared/diff-ask'
import { isWorktreeUnreadable } from '@shared/git'
import type { SessionView } from '@shared/thread'
import { usePendingSession } from '@renderer/stores/pending-sessions'
import { attachMention } from '@renderer/features/session/composer/attachments'
import { isNewSessionDraft, newSessionDraftId } from '@renderer/features/session/composer/drafts'
import { allPanes, findPane, focusedPane, type Layout } from '@renderer/features/split/layout'
import { queryShown } from '@renderer/lib/covered'
import { ownTab } from '@renderer/lib/window-role'
import { isAway, otherHosts, useHostsStore, useOtherHost } from '@renderer/stores/hosts'
import {
  findProjectForSession,
  isProjectArchived,
  useProjectsStore,
} from '@renderer/stores/projects'
import { hostOfSession, sessionArchived, useSessionsStore } from '@renderer/stores/sessions'
import { composeInSession } from '@renderer/stores/tab-session'
import { useThreadsStore } from '@renderer/stores/threads'
import {
  isNewSessionNoProjectPanel,
  isNewSessionPanel,
  isTaskPanel,
  newSessionPanelHost,
  newSessionPanelPath,
  panelOf,
  panelSession,
  sessionsShown,
  useViewStore,
  type MainView,
} from '@renderer/stores/view'
import { nameOf } from './paths'

/** Resolved editable composer target for Files pane mention and quote actions. */
export interface ComposerTarget {
  /** Draft/session key used for attachments and draft state: a session id or scoped New session draft key. */
  draft: string
  /** Split pane id hosting the target composer so multi-pane layouts route precisely. */
  paneId: string
}

/** Input accepted by composer delivery helpers: a resolved target or a raw draft/session key. */
export type ComposerDestination = string | ComposerTarget

/** Store snapshot used to determine whether a side panel has an active editable composer. */
export interface ComposerTargetSnapshot {
  main: MainView
  layout: Layout
  selectedProjectPath: string | null
  projects: readonly Project[]
  pendingByPane: Readonly<Record<string, string>>
  sessionsById: Record<string, SessionSummary>
  threadSession?: Pick<SessionView, 'status'> | null
  hostAway?: boolean
}

/** Stands for the pane of the composer that a tab's window hands its mentions to. */
const SESSION_PANE = 'session'

function findComposerPaneId(
  panel: string,
  main: MainView,
  layout: Layout,
  selectedProjectPath: string | null,
  projects: readonly Project[],
  pendingByPane: Readonly<Record<string, string>>,
): string | null {
  if (ownTab()) return SESSION_PANE
  if (!sessionsShown(main) || isTaskPanel(panel)) return null
  const focused = focusedPane(layout)
  const candidates = [focused, ...allPanes(layout).filter((p) => p.id !== focused.id)]
  if (isNewSessionPanel(panel)) {
    const pane = candidates.find((candidate) => {
      if (candidate.view.kind !== 'new') return false
      if (candidate.id in pendingByPane) return false
      return panelOf(candidate.view, selectedProjectPath, projects) === panel
    })
    return pane?.id ?? null
  }
  const sessionId = panelSession(panel)
  if (!sessionId) return null
  const pane = candidates.find(
    (candidate) => candidate.view.kind === 'session' && candidate.view.sessionId === sessionId,
  )
  return pane?.id ?? null
}

function isSessionComposerEditable(input: {
  summary: SessionSummary | undefined
  archivedSession: boolean
  projects: readonly Project[]
  threadStatus: SessionView['status'] | null
  hostAway: boolean
}): boolean {
  const { summary, archivedSession, projects, threadStatus, hostAway } = input
  if (!summary || hostAway || summary.origin === 'subagent' || archivedSession) return false
  if (!summary.scratch) {
    const owner = findProjectForSession(projects, summary)
    if (owner && isProjectArchived(owner)) return false
  }
  if (summary.worktree?.state === 'gone' && isWorktreeUnreadable(summary.worktree)) return false
  return threadStatus !== null && threadStatus !== 'starting'
}

/**
 * Resolves the editable composer target owned by `panel`, or null when the panel belongs to a
 * non-session page, a pending creation screen, or a read-only/unavailable session.
 */
export function resolveComposerTarget(
  panel: string,
  snapshot: ComposerTargetSnapshot,
): ComposerTarget | null {
  const paneId = findComposerPaneId(
    panel,
    snapshot.main,
    snapshot.layout,
    snapshot.selectedProjectPath,
    snapshot.projects,
    snapshot.pendingByPane,
  )
  if (!paneId) return null
  if (isNewSessionPanel(panel)) {
    const pane = findPane(snapshot.layout, paneId)
    const parentId = pane?.view.kind === 'new' ? (pane.view.parentId ?? null) : null
    const parentScratch = parentId ? !!snapshot.sessionsById[parentId]?.scratch : false
    const noProject =
      pane?.view.kind === 'new'
        ? pane.view.noProject || parentScratch
        : isNewSessionNoProjectPanel(panel)
    const scratchFolder = pane?.view.kind === 'new' ? pane.view.scratchFolder : undefined
    const hostId = newSessionPanelHost(panel)
    return snapshot.hostAway
      ? null
      : {
          draft: newSessionDraftId({
            projectPath: newSessionPanelPath(panel),
            noProject,
            scratchFolder,
            hostId,
            parentId,
          }),
          paneId,
        }
  }
  const sessionId = panelSession(panel)
  if (!sessionId) return null
  const editable = isSessionComposerEditable({
    summary: snapshot.sessionsById[sessionId],
    archivedSession: sessionArchived(snapshot.sessionsById, sessionId),
    projects: snapshot.projects,
    threadStatus: snapshot.threadSession?.status ?? null,
    hostAway: snapshot.hostAway === true,
  })
  return editable ? { draft: sessionId, paneId } : null
}

/** Reads the current editable composer target for `panel` from the live renderer stores. */
export function currentComposerTarget(panel: string): ComposerTarget | null {
  const view = useViewStore.getState()
  const projects = useProjectsStore.getState().projects
  const pendingByPane = usePendingSession.getState().byPane
  const sessionsById = useSessionsStore.getState().byId
  const isNew = isNewSessionPanel(panel)
  const sessionId = isNew || isTaskPanel(panel) ? null : panelSession(panel)
  const summary = sessionId ? sessionsById[sessionId] : undefined
  const threadSession = ownTab()
    ? summary
    : sessionId
      ? (useThreadsStore.getState().replicas[sessionId]?.state?.session ?? null)
      : null
  const hostId = isNew ? newSessionPanelHost(panel) : summary ? hostOfSession(summary) : null
  const otherHost =
    hostId === null
      ? null
      : (otherHosts(useHostsStore.getState()).find((h) => h.id === hostId) ?? null)
  return resolveComposerTarget(panel, {
    main: view.main,
    layout: view.layout,
    selectedProjectPath: view.projectPath,
    projects,
    pendingByPane,
    sessionsById,
    threadSession,
    hostAway: !!(otherHost && isAway(otherHost.connection)),
  })
}

/** Subscribes to the editable composer target for `panel`, returning null when none can receive mentions. */
export function useComposerTarget(panel: string): ComposerTarget | null {
  const isNew = isNewSessionPanel(panel)
  const isTask = isTaskPanel(panel)
  const sessionId = isNew || isTask ? null : panelSession(panel)
  const projects = useProjectsStore((s) => s.projects)
  const pendingByPane = usePendingSession((s) => s.byPane)
  const paneId = useViewStore((s) =>
    findComposerPaneId(panel, s.main, s.layout, s.projectPath, projects, pendingByPane),
  )
  const newPaneParentId = useViewStore((s) => {
    if (!isNew || !paneId) return null
    const view = findPane(s.layout, paneId)?.view
    return view?.kind === 'new' ? (view.parentId ?? null) : null
  })
  const newPaneNoProject = useViewStore((s) => {
    if (!isNew || !paneId) return false
    const view = findPane(s.layout, paneId)?.view
    return view?.kind === 'new' ? view.noProject : false
  })
  const newPaneScratchFolder = useViewStore((s) => {
    if (!isNew || !paneId) return undefined
    const view = findPane(s.layout, paneId)?.view
    return view?.kind === 'new' ? view.scratchFolder : undefined
  })
  const parentScratch = useSessionsStore((s) =>
    newPaneParentId ? !!s.byId[newPaneParentId]?.scratch : false,
  )
  const summary = useSessionsStore((s) => (sessionId ? s.byId[sessionId] : undefined))
  const archivedSession = useSessionsStore((s) =>
    sessionId ? sessionArchived(s.byId, sessionId) : false,
  )
  const loadedStatus = useThreadsStore((s) =>
    sessionId ? (s.replicas[sessionId]?.state?.session?.status ?? null) : null,
  )
  const threadStatus = ownTab() ? (summary?.status ?? null) : loadedStatus
  const newPath = isNew ? newSessionPanelPath(panel) : null
  const hostId = isNew ? newSessionPanelHost(panel) : summary ? hostOfSession(summary) : null
  const otherHost = useOtherHost(hostId)
  const hostAway = !!(otherHost && isAway(otherHost.connection))

  return useMemo(() => {
    if (isTask || !paneId) return null
    if (isNew) {
      return hostAway
        ? null
        : {
            draft: newSessionDraftId({
              projectPath: newPath,
              noProject: newPaneNoProject || parentScratch,
              scratchFolder: newPaneScratchFolder,
              hostId,
              parentId: newPaneParentId,
            }),
            paneId,
          }
    }
    if (!sessionId) return null
    const editable = isSessionComposerEditable({
      summary,
      archivedSession,
      projects,
      threadStatus,
      hostAway,
    })
    return editable ? { draft: sessionId, paneId } : null
  }, [
    isTask,
    paneId,
    isNew,
    newPath,
    newPaneNoProject,
    newPaneScratchFolder,
    parentScratch,
    hostId,
    newPaneParentId,
    hostAway,
    sessionId,
    summary,
    archivedSession,
    projects,
    threadStatus,
  ])
}

/** The new file's lines a selection covers, or null when it holds only removed lines. */
export function selectedLines(range: SelectedLineRange | null): [number, number] | null {
  if (!range) return null
  // Removed lines are numbered in the old file, which the agent no longer sees.
  if (range.side === 'deletions' || range.endSide === 'deletions') return null
  return range.start <= range.end ? [range.start, range.end] : [range.end, range.start]
}

/** Line range and side for any diff gutter selection (additions, deletions, or mixed). */
export function selectedAnyLines(
  range: SelectedLineRange | null,
): { lines: [number, number]; side: DiffAskSide } | null {
  if (!range) return null
  const startSide = range.side ?? 'additions'
  const endSide = range.endSide ?? startSide
  const side: DiffAskSide = startSide !== endSide ? 'mixed' : startSide
  const lo = Math.min(range.start, range.end)
  const hi = Math.max(range.start, range.end)
  return { lines: [lo, hi], side }
}

/** `@name#L4-5`, or `@name#L4` for one line: the form agents read as lines of a mentioned file. */
export function mentionText(
  path: string,
  [start, end]: [number, number],
  fullPath = false,
): string {
  return formatDiffMentionText(path, [start, end], { fullPath })
}

function isAttachmentsDisabledEditor(view: EditorView): boolean {
  return Boolean(view.dom.closest('[data-composer]')?.hasAttribute('data-attachments-disabled'))
}

/** Why lines were not mentioned: no editable composer in the target pane, or its attachments are full. */
export type MentionMiss = 'no-composer' | 'full'

function draftOf(target: ComposerDestination): string {
  return typeof target === 'string' ? target : target.draft
}

function editorInPane(paneId: string): EditorView | null {
  const escaped = CSS.escape(paneId)
  const editor =
    queryShown(`[data-split-pane="${escaped}"] [data-composer] .cm-editor`) ??
    queryShown(`[data-split-pane="${escaped}"] .cm-editor`)
  const view = editor ? EditorView.findFromDOM(editor) : null
  return view && !view.state.readOnly ? view : null
}

/** The editable composer editor of the target pane or session, or null when none is mounted. */
function composerOf(target: ComposerDestination): EditorView | null {
  const { layout, main } = useViewStore.getState()
  if (typeof target !== 'string') {
    const pane = findPane(layout, target.paneId)
    if (!pane) return null
    const matches = isNewSessionDraft(target.draft)
      ? pane.view.kind === 'new'
      : pane.view.kind === 'session' && pane.view.sessionId === target.draft
    return matches ? editorInPane(pane.id) : null
  }
  const focused = focusedPane(layout)
  const candidates = [focused, ...allPanes(layout).filter((p) => p.id !== focused.id)]
  for (const candidate of candidates) {
    const matches = isNewSessionDraft(target)
      ? candidate.view.kind === 'new'
      : candidate.view.kind === 'session' && candidate.view.sessionId === target
    if (!matches) continue
    const view = editorInPane(candidate.id)
    if (view) return view
  }
  return main.kind === 'bot' ? editorOfDraft(target) : null
}

/** The composer of a Bot's page, which shows alone and lies in no pane. */
function editorOfDraft(draft: string): EditorView | null {
  const editor = queryShown(`[data-composer-session="${CSS.escape(draft)}"] .cm-editor`)
  const view = editor ? EditorView.findFromDOM(editor) : null
  return view && !view.state.readOnly ? view : null
}

/** Types `text` at the caret, after a space when a word ends there, and focuses the composer. */
function typeMention(view: EditorView, text: string): void {
  const { from } = view.state.selection.main
  const before = from > 0 ? view.state.sliceDoc(from - 1, from) : ''
  view.dispatch(view.state.replaceSelection(`${before && !/\s/.test(before) ? ' ' : ''}${text} `), {
    userEvent: 'input.type',
    scrollIntoView: true,
  })
  view.focus()
}

/** From a tab's window, to its session's composer in whichever window has that. */
function handOver(content: ComposerContent): MentionMiss | null {
  return composeInSession(content) ? null : 'no-composer'
}

/**
 * Puts `quote` in the composer of `target` as a block of its own at the caret, with the caret on a
 * line after it, which an empty line keeps out of a Markdown quote; null once it is there.
 */
export function quoteInComposer(target: ComposerDestination, quote: string): MentionMiss | null {
  if (ownTab()) return handOver({ kind: 'quote', text: quote })
  const view = composerOf(target)
  if (!view) return 'no-composer'
  const { from, to } = view.state.selection.main
  const before = view.state.sliceDoc(0, from)
  const gap = !before.trim() || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n'
  const insert = view.state.toText(`${gap}${quote}\n\n`)
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + insert.length },
    userEvent: 'input',
    scrollIntoView: true,
  })
  view.focus()
  return null
}

/**
 * Mentions files and folders of the project in the composer of `target`, each attached as a chosen
 * mention attaches it; null once they are there.
 */
export function mentionPaths(
  target: ComposerDestination,
  projectPath: string,
  entries: readonly { path: string; folder: boolean; displayPath?: string }[],
): MentionMiss | null {
  if (ownTab()) {
    const files = entries.map(({ path, folder, displayPath }) => ({
      path,
      folder,
      ...(displayPath !== undefined && { name: displayPath }),
    }))
    return handOver({ kind: 'files', projectPath, files })
  }
  const view = composerOf(target)
  if (!view) return 'no-composer'
  const textOnly = isAttachmentsDisabledEditor(view)
  const draft = draftOf(target)
  const names: string[] = []
  for (const { path, folder, displayPath } of entries) {
    if (!textOnly && attachMention(draft, projectPath, path, folder, displayPath) > 0) break
    const token = displayPath ?? (textOnly ? path : nameOf(path))
    names.push(`@${token}${folder ? '/' : ''}`)
  }
  if (names.length > 0) typeMention(view, names.join(' '))
  return names.length < entries.length ? 'full' : null
}

/** Puts the line mention in the panel's (or focused pane's) composer; null once it is there. */
export function mentionLines(
  projectPath: string,
  path: string,
  lines: readonly [number, number],
  panel?: string,
  options?: {
    commitRef?: string | null
    side?: DiffAskSide
    /** False when the file is absent in the working tree or from a commit, skipping attachment. */
    attachFile?: boolean
  },
): MentionMiss | null {
  const commitRef = options?.commitRef ?? null
  const side = options?.side ?? 'additions'
  const shouldAttach = options?.attachFile !== false && commitRef === null && side !== 'deletions'
  if (ownTab()) {
    return handOver({
      kind: 'files',
      projectPath,
      files: shouldAttach ? [{ path, folder: false }] : [],
      text: formatDiffMentionText(path, lines, { fullPath: !shouldAttach, commitRef, side }),
    })
  }
  let target: ComposerTarget | null = null
  if (panel !== undefined) {
    target = currentComposerTarget(panel)
  } else {
    const { main, layout } = useViewStore.getState()
    if (sessionsShown(main)) {
      const pane = focusedPane(layout)
      if (pane.view.kind === 'session') {
        target = { draft: pane.view.sessionId, paneId: pane.id }
      } else if (pane.view.kind === 'new') {
        if (!(pane.id in usePendingSession.getState().byPane)) {
          target = {
            draft: pane.view.parentId
              ? newSessionDraftId({ parentId: pane.view.parentId })
              : newSessionDraftId({ projectPath }),
            paneId: pane.id,
          }
        }
      }
    }
  }
  if (!target) return 'no-composer'
  const view = composerOf(target)
  if (!view) return 'no-composer'
  const textOnly = !shouldAttach || isAttachmentsDisabledEditor(view)
  if (!textOnly && attachMention(target.draft, projectPath, path, false) > 0) return 'full'
  typeMention(
    view,
    formatDiffMentionText(path, lines, {
      fullPath: textOnly,
      commitRef,
      side,
    }),
  )
  return null
}
