// Routing for files, folders, diffs, and Git actions opened from a Bot chat where SidePanelArea
// is not mounted (#4660): workspace files open in the Bot Files inline preview, external local
// files open in the system default app, and changes open in a matching work session or a clean
// read-only diff dialog.

import {
  findBotWorkSessionForRepo,
  normalizeBotWorkspaceRelPath,
  resolveBotFileOpenTarget,
  resolveBotFolderRevealTarget,
  type BotFileOpenInput,
  type BotFileOpenResolution,
  type BotFolderRevealResolution,
  type MatchedBotWorkSession,
} from '@shared/bot-open-targets'
import { toast } from '@renderer/components/ui/toast'
import { openFileInDefaultApp, showFileInManager } from '@renderer/features/files/shell-open'
import { localWslDistroForPath } from '@renderer/features/files/wsl-local'
import { errorMessage } from '@renderer/lib/host'
import { onHost } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { sessionFolder } from '@renderer/lib/session-folder'
import {
  openBotDiffPreview,
  openBotSpaceFile,
  openBotSpaceFolder,
} from '@renderer/stores/bot-panel'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  botPanel,
  openSession,
  shownPanel,
  useViewStore,
  type DocTab,
  type MainView,
} from '@renderer/stores/view'
import { useSpaceStore } from './bot-space-store'

export {
  findBotWorkSessionForRepo,
  normalizeBotWorkspaceRelPath,
  resolveBotFileOpenTarget,
  resolveBotFolderRevealTarget,
  type BotFileOpenInput,
  type BotFileOpenResolution,
  type BotFolderRevealResolution,
  type MatchedBotWorkSession,
}

/** Returns the Bot id currently displayed by `main`, or null when viewing another page. */
export function activeBotPageId(main: MainView): string | null {
  if (main.kind === 'bot') return main.botId
  if (main.kind === 'bot-edit' && main.botId !== null) return main.botId
  return null
}

/** Resolves the best-known workspace path (host-qualified for remote Bots) for `botId`. */
export function resolveBotWorkspacePath(
  botId: string,
  panelProjects?: ReadonlyMap<string, string>,
): string | null {
  const view = useViewStore.getState()
  const panel = shownPanel(view)
  const sessions = useSessionsStore.getState().byId
  if (panel) {
    const noted = panelProjects?.get(panel)
    if (noted) return noted
    const summary = sessions[panel]
    if (summary?.origin === 'bot_main' && summary.bot?.botId === botId) {
      return sessionFolder(summary)
    }
  }
  const preMain = panelProjects?.get(botPanel(botId))
  if (preMain) return preMain
  const space = useSpaceStore.getState().lists[botId]
  if (space?.displayPath) {
    const hostId = useBotsStore.getState().homes?.[botId] ?? null
    return onHost(hostId, space.displayPath)
  }
  for (const summary of Object.values(sessions)) {
    if (summary.origin === 'bot_main' && summary.bot?.botId === botId) {
      return sessionFolder(summary)
    }
  }
  return null
}

function isWebClient(): boolean {
  return typeof window !== 'undefined' && window.kettu?.client === 'web'
}

function copyPathWithToast(hostFile: string): void {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return
  void navigator.clipboard.writeText(hostFile).then(
    () => toast(i18n.t('files:tree.copiedPath', { count: 1 })),
    (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }),
  )
}

function openExternalLocalFile(localPath: string): void {
  const shell = typeof window !== 'undefined' ? window.kettu?.shell : undefined
  if (!shell?.openFile) return
  void shell
    .openFile(localPath)
    .catch((failure: unknown) => toast(errorMessage(failure), undefined, { tone: 'warning' }))
}

/** Handles `openFile(...)` when invoked while viewing a Bot page. */
export function openFileOnBotPage(
  botId: string,
  projectPath: string,
  path: string,
  line: number | null,
  options: { root?: string; granted?: boolean; sessionId?: string; agent?: unknown },
  panelProjects?: ReadonlyMap<string, string>,
): BotFileOpenResolution {
  const workspacePath = resolveBotWorkspacePath(botId, panelProjects)
  const wslDistro = localWslDistroForPath(options.root ?? projectPath)
  const resolution = resolveBotFileOpenTarget({
    botId,
    workspacePath,
    projectPath,
    path,
    root: options.root,
    grantedRoot: options.granted === true,
    agent: Boolean(options.agent),
    web: isWebClient(),
    wslDistro,
  })
  if (resolution.kind === 'bot-space') {
    openBotSpaceFile(resolution.botId, resolution.path, line)
  } else if (resolution.kind === 'bot-granted') {
    openBotSpaceFile(resolution.botId, resolution.path, line, {
      root: resolution.root,
      ...(options.sessionId && { sessionId: options.sessionId }),
    })
  } else if (resolution.kind === 'default-app') {
    if (options.agent) {
      openExternalLocalFile(resolution.localPath)
    } else {
      openFileInDefaultApp(resolution.localPath, {
        projectPath: options.root ?? projectPath,
        relativePath: path,
        ...(options.sessionId && { sessionId: options.sessionId }),
      })
    }
  } else {
    toast(
      i18n.t('bots:openTarget.remoteFileUnsupported', { path: resolution.hostFile }),
      {
        label: i18n.t('files:tree.copyPath'),
        onClick: () => copyPathWithToast(resolution.hostFile),
      },
      { tone: 'info' },
    )
  }
  return resolution
}

/** Handles `revealFolder(...)` when invoked while viewing a Bot page. */
export function revealFolderOnBotPage(
  botId: string,
  projectPath: string,
  path: string,
  options: { root?: string; sessionId?: string },
  panelProjects?: ReadonlyMap<string, string>,
): BotFolderRevealResolution {
  const workspacePath = resolveBotWorkspacePath(botId, panelProjects)
  const wslDistro = localWslDistroForPath(options.root ?? projectPath)
  const resolution = resolveBotFolderRevealTarget({
    botId,
    workspacePath,
    projectPath,
    path,
    root: options.root,
    web: isWebClient(),
    wslDistro,
  })
  if (resolution.kind === 'bot-space-folder') {
    openBotSpaceFolder(resolution.botId, resolution.path)
  } else if (resolution.kind === 'file-manager') {
    showFileInManager(resolution.localPath, {
      projectPath: options.root ?? projectPath,
      relativePath: path,
      ...(options.sessionId && { sessionId: options.sessionId }),
    })
  } else {
    toast(
      i18n.t('bots:openTarget.remoteFolderUnsupported', { path: resolution.hostFile }),
      {
        label: i18n.t('files:tree.copyPath'),
        onClick: () => copyPathWithToast(resolution.hostFile),
      },
      { tone: 'info' },
    )
  }
  return resolution
}

export type BotDiffOpenResolution =
  | { kind: 'work-session'; sessionId: string; projectPath: string }
  | { kind: 'diff-sheet'; botId: string }

/**
 * Handles `openDiff(...)` when invoked while viewing a Bot page:
 * - Routes to a matching unarchived Bot work session's full read-only view when available.
 * - Otherwise opens a clean read-only diff sheet inside `BotWorkbench`.
 */
export function openDiffOnBotPage(
  botId: string,
  projectPath: string,
  tab: Extract<DocTab, { kind: 'diff' }>,
): BotDiffOpenResolution {
  const targetRepo = tab.repoPath ?? projectPath
  const matched = findBotWorkSessionForRepo(
    botId,
    targetRepo,
    useBotsStore.getState().requestsById,
    useSessionsStore.getState().byId,
  )
  if (matched) {
    openSession(matched.sessionId, matched.projectPath)
    return { kind: 'work-session', sessionId: matched.sessionId, projectPath: matched.projectPath }
  }
  openBotDiffPreview(botId, projectPath, tab)
  return { kind: 'diff-sheet', botId }
}
