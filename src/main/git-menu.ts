// macOS application menu bar "Git" menu state controller, template builder, and IPC handler.
// The renderer pushes structured availability and counts whenever they change; main never
// evaluates Git repository state or blocks on synchronous reads.

import {
  app,
  BrowserWindow,
  Menu,
  type IpcMainEvent,
  type MenuItemConstructorOptions,
} from 'electron'
import {
  DISABLED_GIT_MENU_STATE,
  parseGitMenuState,
  sameGitMenuLabels,
  sameGitMenuState,
  type GitMenuAction,
  type GitMenuSends,
  type GitMenuState,
} from '@shared/git-menu'
import {
  resolveShortcut,
  toElectronAccelerator,
  type CustomizableShortcutId,
  type CustomShortcutOverrides,
} from '@shared/shortcuts'
import { t } from './i18n'
import { createLogger } from './log'
import { currentWindow, isHiddenOnClose } from './window'

const log = createLogger('ipc')

export const GIT_MENU_ITEM_ID: Readonly<Record<GitMenuAction, string>> = {
  commit: 'git.commit',
  commitAndPush: 'git.commitAndPush',
  fetch: 'git.fetch',
  pull: 'git.pull',
  push: 'git.push',
  switchBranch: 'git.switchBranch',
  newBranch: 'git.newBranch',
  nextChange: 'git.nextChange',
  previousChange: 'git.previousChange',
  init: 'git.init',
}

function pushMenuLabel(state: GitMenuState): string {
  if (state.pushKind === 'publishRepo') return t('menu.gitPublishRepo')
  if (state.pushKind === 'publishBranch') return t('menu.gitPublishBranch')
  return state.pushCount > 0
    ? t('menu.gitPushCount', { count: state.pushCount })
    : t('menu.gitPush')
}

function displayOnlyAccelerator(
  id: CustomizableShortcutId,
  overrides?: CustomShortcutOverrides,
): Pick<MenuItemConstructorOptions, 'accelerator' | 'registerAccelerator'> {
  return {
    accelerator: toElectronAccelerator(resolveShortcut(id, overrides), 'darwin'),
    registerAccelerator: false,
  }
}

/** Builds the macOS Git top-level menu item for `Menu.buildFromTemplate`. */
export function buildGitMenuItem(
  state: GitMenuState,
  shortcutOverrides: CustomShortcutOverrides | undefined,
  onAction: (action: GitMenuAction) => void,
): MenuItemConstructorOptions {
  // Display-only accelerators must never fire from AppKit key equivalents outside their focus
  // scope (composer Enter/Cmd+Enter, waiting cards, and terminals stay untouched); the renderer
  // handles keyboard invocation when the Git pane or diff tab has focus.
  const menuClickOnly =
    (action: GitMenuAction): NonNullable<MenuItemConstructorOptions['click']> =>
    (_item, _window, event) => {
      if (event?.triggeredByAccelerator) return
      onAction(action)
    }

  return {
    label: t('menu.git'),
    submenu: [
      {
        id: GIT_MENU_ITEM_ID.commit,
        label: t('menu.gitCommit'),
        enabled: state.commit,
        ...displayOnlyAccelerator('gitCommit', shortcutOverrides),
        click: menuClickOnly('commit'),
      },
      {
        id: GIT_MENU_ITEM_ID.commitAndPush,
        label: t('menu.gitCommitAndPush'),
        enabled: state.commitAndPush,
        ...displayOnlyAccelerator('gitCommitAndPush', shortcutOverrides),
        click: menuClickOnly('commitAndPush'),
      },
      { type: 'separator' },
      {
        id: GIT_MENU_ITEM_ID.fetch,
        label: t('menu.gitFetch'),
        enabled: state.fetch,
        click: () => onAction('fetch'),
      },
      {
        id: GIT_MENU_ITEM_ID.pull,
        label:
          state.pullCount > 0
            ? t('menu.gitPullCount', { count: state.pullCount })
            : t('menu.gitPull'),
        enabled: state.pull,
        click: () => onAction('pull'),
      },
      {
        id: GIT_MENU_ITEM_ID.push,
        label: pushMenuLabel(state),
        enabled: state.push,
        click: () => onAction('push'),
      },
      { type: 'separator' },
      {
        id: GIT_MENU_ITEM_ID.switchBranch,
        label: t('menu.gitSwitchBranch'),
        enabled: state.switchBranch,
        click: () => onAction('switchBranch'),
      },
      {
        id: GIT_MENU_ITEM_ID.newBranch,
        label: t('menu.gitNewBranch'),
        enabled: state.newBranch,
        click: () => onAction('newBranch'),
      },
      { type: 'separator' },
      {
        id: GIT_MENU_ITEM_ID.nextChange,
        label: t('menu.gitNextChange'),
        enabled: state.nextChange,
        ...displayOnlyAccelerator('gitNextChange', shortcutOverrides),
        click: menuClickOnly('nextChange'),
      },
      {
        id: GIT_MENU_ITEM_ID.previousChange,
        label: t('menu.gitPreviousChange'),
        enabled: state.previousChange,
        ...displayOnlyAccelerator('gitPreviousChange', shortcutOverrides),
        click: menuClickOnly('previousChange'),
      },
      { type: 'separator' },
      {
        id: GIT_MENU_ITEM_ID.init,
        label: t('menu.gitInit'),
        enabled: state.init,
        click: () => onAction('init'),
      },
    ],
  }
}

export type GitMenuSyncResult = 'noop' | 'in-place' | 'rebuilt'

export interface GitMenuControllerDeps {
  /** ID of the currently active visible main window, or null when none is in front. */
  activeWindowId(): number | null
  /** Updates menu item `enabled` flags in place; returns false when the menu is not installed. */
  applyEnabled(state: GitMenuState): boolean
  /** Rebuilds the application menu so dynamic labels (push/pull counts, publish) update. */
  rebuild(): void
}

/**
 * Tracks each main window's pushed Git menu state and applies only minimal updates to the native
 * macOS menu bar as the front window, active session, branch, or running operations change.
 */
export class GitMenuController {
  private readonly byWindow = new Map<number, GitMenuState>()
  private applied: GitMenuState = DISABLED_GIT_MENU_STATE

  constructor(private readonly deps: GitMenuControllerDeps) {}

  activeState(): GitMenuState {
    const id = this.deps.activeWindowId()
    if (id === null) return DISABLED_GIT_MENU_STATE
    return this.byWindow.get(id) ?? DISABLED_GIT_MENU_STATE
  }

  noteRebuilt(state: GitMenuState): void {
    this.applied = state
  }

  setWindowState(windowId: number, state: GitMenuState): GitMenuSyncResult {
    const previous = this.byWindow.get(windowId)
    if (previous && sameGitMenuState(previous, state)) {
      return this.sync()
    }
    this.byWindow.set(windowId, state)
    return this.sync()
  }

  removeWindow(windowId: number): GitMenuSyncResult {
    if (!this.byWindow.delete(windowId)) return 'noop'
    return this.sync()
  }

  sync(): GitMenuSyncResult {
    const next = this.activeState()
    if (sameGitMenuState(this.applied, next)) return 'noop'
    if (sameGitMenuLabels(this.applied, next) && this.deps.applyEnabled(next)) {
      this.applied = next
      return 'in-place'
    }
    this.applied = next
    this.deps.rebuild()
    return 'rebuilt'
  }
}

function applyEnabledInPlace(state: GitMenuState): boolean {
  const menu = Menu.getApplicationMenu()
  if (!menu) return false
  const pairs: readonly [GitMenuAction, boolean][] = [
    ['commit', state.commit],
    ['commitAndPush', state.commitAndPush],
    ['fetch', state.fetch],
    ['pull', state.pull],
    ['push', state.push],
    ['switchBranch', state.switchBranch],
    ['newBranch', state.newBranch],
    ['nextChange', state.nextChange],
    ['previousChange', state.previousChange],
    ['init', state.init],
  ]
  for (const [action, enabled] of pairs) {
    const item = menu.getMenuItemById(GIT_MENU_ITEM_ID[action])
    if (!item) return false
    item.enabled = enabled
  }
  return true
}

let rebuildHandler: (() => void) | null = null
let windowEventsAttached = false
const trackedWindows = new Set<number>()

const controller = new GitMenuController({
  activeWindowId: () => {
    const win = currentWindow()
    if (!win || win.isDestroyed() || isHiddenOnClose(win) || !win.isVisible()) return null
    return win.id
  },
  applyEnabled: (state) => {
    if (process.platform !== 'darwin') return true
    return applyEnabledInPlace(state)
  },
  rebuild: () => {
    if (process.platform !== 'darwin') return
    rebuildHandler?.()
  },
})

/** Returns the active window's Git menu state and records it as the freshly built menu snapshot. */
export function takeGitMenuStateForInstall(rebuild: () => void): GitMenuState {
  rebuildHandler = rebuild
  if (process.platform === 'darwin' && !windowEventsAttached) {
    windowEventsAttached = true
    const onWindowChange = (): void => {
      controller.sync()
    }
    app.on('browser-window-focus', onWindowChange)
    app.on('window-all-closed', onWindowChange)
  }
  const state = controller.activeState()
  controller.noteRebuilt(state)
  return state
}

function trackWindow(window: BrowserWindow): void {
  const id = window.id
  if (trackedWindows.has(id)) return
  trackedWindows.add(id)
  const resync = (): void => {
    controller.sync()
  }
  window.on('hide', resync)
  window.on('show', resync)
  window.once('closed', () => {
    trackedWindows.delete(id)
    window.off('hide', resync)
    window.off('show', resync)
    controller.removeWindow(id)
  })
}

type SafeGitMenuOn = (
  channel: keyof GitMenuSends,
  handler: (event: IpcMainEvent, ...args: unknown[]) => void,
) => void

/** Registers the renderer-to-main `app:set-git-menu` push channel with strict input validation. */
export function registerGitMenuIpc(on: SafeGitMenuOn): void {
  on('app:set-git-menu', (event, raw) => {
    const state = parseGitMenuState(raw)
    if (!state) {
      log.warn('Rejected "app:set-git-menu" with malformed state')
      return
    }
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!window || window.isDestroyed()) return
    trackWindow(window)
    controller.setWindowState(window.id, state)
  })
}
