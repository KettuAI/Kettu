import type { MenuItemConstructorOptions } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DISABLED_GIT_MENU_STATE,
  GIT_MENU_ACTIONS,
  type GitMenuAction,
  type GitMenuState,
} from '@shared/git-menu'

vi.mock('electron', () => ({
  app: {
    on: vi.fn(),
  },
  BrowserWindow: {
    fromWebContents: vi.fn(() => null),
  },
  Menu: {
    getApplicationMenu: vi.fn(() => null),
  },
}))

vi.mock('./log', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}))

vi.mock('./window', () => ({
  currentWindow: vi.fn(() => null),
  isHiddenOnClose: vi.fn(() => false),
}))

import { setLocale } from './i18n'
import { buildGitMenuItem, GIT_MENU_ITEM_ID, GitMenuController } from './git-menu'

const REPO_STATE: GitMenuState = {
  commit: true,
  commitAndPush: true,
  fetch: true,
  pull: false,
  pullCount: 0,
  push: true,
  pushKind: 'push',
  pushCount: 2,
  switchBranch: true,
  newBranch: true,
  nextChange: true,
  previousChange: true,
  init: false,
}

function submenuItems(item: MenuItemConstructorOptions): readonly MenuItemConstructorOptions[] {
  return (item.submenu as MenuItemConstructorOptions[]) ?? []
}

function findItem(
  item: MenuItemConstructorOptions,
  action: GitMenuAction,
): MenuItemConstructorOptions {
  const found = submenuItems(item).find((entry) => entry.id === GIT_MENU_ITEM_ID[action])
  if (!found) throw new Error(`Missing menu item for ${action}`)
  return found
}

afterEach(() => {
  setLocale('en')
})

describe('buildGitMenuItem', () => {
  it('builds the macOS Git menu with expected English labels, order, and display-only accelerators', () => {
    setLocale('en')
    const triggered: GitMenuAction[] = []
    const menu = buildGitMenuItem(REPO_STATE, undefined, (action) => triggered.push(action))

    expect(menu.label).toBe('Git')
    const items = submenuItems(menu)
    expect(items.map((entry) => (entry.type === 'separator' ? '---' : entry.id))).toEqual([
      'git.commit',
      'git.commitAndPush',
      '---',
      'git.fetch',
      'git.pull',
      'git.push',
      '---',
      'git.switchBranch',
      'git.newBranch',
      '---',
      'git.nextChange',
      'git.previousChange',
      '---',
      'git.init',
    ])

    expect(findItem(menu, 'commit')).toMatchObject({
      label: 'Commit…',
      enabled: true,
      accelerator: 'Cmd+Enter',
      registerAccelerator: false,
    })
    expect(findItem(menu, 'commitAndPush')).toMatchObject({
      label: 'Commit and Push…',
      enabled: true,
      accelerator: 'Shift+Cmd+Enter',
      registerAccelerator: false,
    })
    expect(findItem(menu, 'fetch')).toMatchObject({ label: 'Fetch', enabled: true })
    expect(findItem(menu, 'pull')).toMatchObject({ label: 'Pull', enabled: false })
    expect(findItem(menu, 'push')).toMatchObject({ label: 'Push 2 Commits', enabled: true })
    expect(findItem(menu, 'switchBranch')).toMatchObject({
      label: 'Switch Branch…',
      enabled: true,
    })
    expect(findItem(menu, 'newBranch')).toMatchObject({ label: 'New Branch…', enabled: true })
    expect(findItem(menu, 'nextChange')).toMatchObject({
      label: 'Next Change',
      enabled: true,
      accelerator: 'F7',
      registerAccelerator: false,
    })
    expect(findItem(menu, 'previousChange')).toMatchObject({
      label: 'Previous Change',
      enabled: true,
      accelerator: 'Shift+F7',
      registerAccelerator: false,
    })
    expect(findItem(menu, 'init')).toMatchObject({ label: 'Initialize Git', enabled: false })

    for (const action of GIT_MENU_ACTIONS) {
      findItem(menu, action).click?.(
        undefined as never,
        undefined as never,
        { triggeredByAccelerator: false } as never,
      )
    }
    expect(triggered).toEqual([...GIT_MENU_ACTIONS])

    // Display-only accelerators must ignore AppKit accelerator triggers so composer / terminal keys
    // are never stolen when an unhandled key falls through to the macOS menu bar.
    triggered.length = 0
    for (const action of ['commit', 'commitAndPush', 'nextChange', 'previousChange'] as const) {
      findItem(menu, action).click?.(
        undefined as never,
        undefined as never,
        { triggeredByAccelerator: true } as never,
      )
    }
    expect(triggered).toEqual([])
  })

  it('uses Chinese copy, dynamic counts, publish labels, and custom display-only accelerators', () => {
    setLocale('zh-CN')
    const menu = buildGitMenuItem(
      {
        ...REPO_STATE,
        pull: true,
        pullCount: 3,
        pushKind: 'publishBranch',
        pushCount: 0,
      },
      {
        gitCommit: 'Mod+Alt+C',
        gitCommitAndPush: 'Mod+Alt+P',
        gitNextChange: 'F8',
        gitPreviousChange: 'Shift+F8',
      },
      () => {},
    )

    expect(menu.label).toBe('Git')
    expect(findItem(menu, 'commit')).toMatchObject({
      label: '提交…',
      accelerator: 'Alt+Cmd+C',
      registerAccelerator: false,
    })
    expect(findItem(menu, 'commitAndPush')).toMatchObject({
      label: '提交并推送…',
      accelerator: 'Alt+Cmd+P',
      registerAccelerator: false,
    })
    expect(findItem(menu, 'fetch').label).toBe('抓取')
    expect(findItem(menu, 'pull').label).toBe('拉取 3 个提交')
    expect(findItem(menu, 'push').label).toBe('发布分支')
    expect(findItem(menu, 'switchBranch').label).toBe('切换分支…')
    expect(findItem(menu, 'newBranch').label).toBe('新建分支…')
    expect(findItem(menu, 'nextChange')).toMatchObject({
      label: '下一处改动',
      accelerator: 'F8',
      registerAccelerator: false,
    })
    expect(findItem(menu, 'previousChange')).toMatchObject({
      label: '上一处改动',
      accelerator: 'Shift+F8',
      registerAccelerator: false,
    })
    expect(findItem(menu, 'init').label).toBe('初始化 Git')

    const publishRepoMenu = buildGitMenuItem(
      { ...REPO_STATE, pushKind: 'publishRepo', pushCount: 0 },
      undefined,
      () => {},
    )
    expect(findItem(publishRepoMenu, 'push').label).toBe('发布仓库…')
  })

  it('keeps only Initialize Git enabled when the active folder has no repository', () => {
    setLocale('en')
    const menu = buildGitMenuItem({ ...DISABLED_GIT_MENU_STATE, init: true }, undefined, () => {})
    for (const action of GIT_MENU_ACTIONS) {
      expect(findItem(menu, action).enabled).toBe(action === 'init')
    }
  })
})

describe('GitMenuController', () => {
  it('updates enabled flags in place when labels match and rebuilds only when labels change', () => {
    let activeWindowId: number | null = 1
    const applyEnabled = vi.fn(() => true)
    const rebuild = vi.fn()
    const controller = new GitMenuController({
      activeWindowId: () => activeWindowId,
      applyEnabled,
      rebuild,
    })

    // Initial state with count changes triggers a rebuild so dynamic labels appear.
    expect(controller.setWindowState(1, REPO_STATE)).toBe('rebuilt')
    expect(rebuild).toHaveBeenCalledTimes(1)
    expect(applyEnabled).not.toHaveBeenCalled()

    // Identical push is a no-op.
    expect(controller.setWindowState(1, { ...REPO_STATE })).toBe('noop')
    expect(rebuild).toHaveBeenCalledTimes(1)
    expect(applyEnabled).not.toHaveBeenCalled()

    // Disabling items while push runs updates enabled flags in place without rebuilding.
    const whilePushing: GitMenuState = {
      ...REPO_STATE,
      commit: false,
      commitAndPush: false,
      fetch: false,
      push: false,
      switchBranch: false,
      newBranch: false,
    }
    expect(controller.setWindowState(1, whilePushing)).toBe('in-place')
    expect(applyEnabled).toHaveBeenCalledTimes(1)
    expect(applyEnabled).toHaveBeenLastCalledWith(whilePushing)
    expect(rebuild).toHaveBeenCalledTimes(1)

    // Push completes and count drops from 2 to 0 -> rebuilds to switch "Push 2 Commits" to "Push".
    const afterPush: GitMenuState = {
      ...REPO_STATE,
      push: false,
      pushCount: 0,
    }
    expect(controller.setWindowState(1, afterPush)).toBe('rebuilt')
    expect(rebuild).toHaveBeenCalledTimes(2)

    // Background window push does not disturb the front window.
    const nonRepo: GitMenuState = { ...DISABLED_GIT_MENU_STATE, init: true }
    expect(controller.setWindowState(2, nonRepo)).toBe('noop')
    expect(controller.activeState()).toEqual(afterPush)

    // Focusing window 2 applies its non-repo state in place (same plain labels).
    activeWindowId = 2
    expect(controller.sync()).toBe('in-place')
    expect(controller.activeState()).toEqual(nonRepo)

    // Closing the active window resets every item to disabled.
    expect(controller.removeWindow(2)).toBe('in-place')
    expect(controller.activeState()).toEqual(DISABLED_GIT_MENU_STATE)
  })
})
