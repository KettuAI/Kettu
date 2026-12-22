import { describe, expect, it } from 'vitest'
import enSidebar from './locales/en/sidebar.json'
import zhSidebar from './locales/zh-CN/sidebar.json'
import {
  hostImportsToNoProject,
  hostChangesProjectFolder,
  isProjectMenuItemDisabled,
  noProjectMenuGroups,
  projectCopyPathText,
  projectMenuGroups,
  projectOpenWithItems,
  projectPrimaryHostPath,
  stripHostPathPrefix,
  type ProjectMenuContext,
  type ProjectMenuItem,
  type ProjectOpenWithItem,
} from './project-menu'

const REMOTE_HOST_ID = '0123456789abcdef0123456789abcdef'

function makeContext(overrides: Partial<ProjectMenuContext> = {}): ProjectMenuContext {
  return {
    revealable: true,
    terminal: true,
    canPin: true,
    canGroup: true,
    finishedCount: 2,
    canArchive: true,
    gone: false,
    away: false,
    ...overrides,
  }
}

describe('project menu layout (#8628)', () => {
  it('holds twelve rows in five groups, with no sort and one Project settings item', () => {
    expect(projectMenuGroups(makeContext())).toEqual([
      ['newSession', 'newRoutine'],
      ['pin', 'group'],
      ['openWith', 'importSessions'],
      ['archiveFinished', 'showArchived'],
      ['settings', 'changeFolder', 'archive', 'remove'],
    ])
  })

  it('drops items the host or project cannot do and leaves no empty group', () => {
    expect(
      projectMenuGroups(
        makeContext({ canPin: false, canGroup: false, finishedCount: 0, canArchive: false }),
      ),
    ).toEqual([
      ['newSession', 'newRoutine'],
      ['openWith', 'importSessions'],
      ['showArchived'],
      ['settings', 'changeFolder', 'remove'],
    ])
  })

  it('leaves sorting out of the No project menu', () => {
    expect(
      noProjectMenuGroups({
        local: true,
        canPin: true,
        canImport: true,
        finishedCount: 3,
        away: false,
      }),
    ).toEqual([['newSession', 'pin'], ['importSessions'], ['archiveFinished', 'showArchived']])
  })
})

describe('No project import gate (#8907)', () => {
  it('hides the import from hosts before 0.1.95, the first release that takes it', () => {
    expect(hostImportsToNoProject('0.1.94')).toBe(false)
    expect(hostImportsToNoProject('0.1.95')).toBe(true)
    expect(hostImportsToNoProject('0.0.0')).toBe(true)
    expect(hostImportsToNoProject(null)).toBe(true)
  })
})

describe('project menu copyPath item (#6125)', () => {
  it('places copyPath after showInFileManager in Open with, editors last', () => {
    expect(projectOpenWithItems(makeContext())).toEqual([
      'openInTerminal',
      'showInFileManager',
      'copyPath',
      'openInEditor',
    ])
  })

  it('keeps copyPath in Open with on remote hosts and Web when revealable or terminal is false', () => {
    expect(projectOpenWithItems(makeContext({ revealable: false, terminal: true }))).toEqual([
      'openInTerminal',
      'copyPath',
    ])
    expect(projectOpenWithItems(makeContext({ revealable: false, terminal: false }))).toEqual([
      'copyPath',
    ])
  })

  it('never disables copyPath or Open with even while the folder is missing or the remote host is offline', () => {
    for (const ctx of [
      { gone: false, away: false },
      { gone: true, away: false },
      { gone: false, away: true },
      { gone: true, away: true },
    ]) {
      expect(isProjectMenuItemDisabled('copyPath', ctx)).toBe(false)
      expect(isProjectMenuItemDisabled('openWith', ctx)).toBe(false)
    }

    // Folder-dependent actions still disable when missing or away; metadata actions disable when away.
    const folderItems: (ProjectMenuItem | ProjectOpenWithItem)[] = [
      'newSession',
      'newRoutine',
      'importSessions',
      'openInTerminal',
      'showInFileManager',
      'openInEditor',
    ]
    for (const item of folderItems) {
      expect(isProjectMenuItemDisabled(item, { gone: true, away: false })).toBe(true)
      expect(isProjectMenuItemDisabled(item, { gone: false, away: true })).toBe(true)
    }
    expect(isProjectMenuItemDisabled('settings', { gone: true, away: false })).toBe(false)
    expect(isProjectMenuItemDisabled('changeFolder', { gone: true, away: false })).toBe(false)
    expect(isProjectMenuItemDisabled('changeFolder', { gone: false, away: true })).toBe(true)
    expect(hostChangesProjectFolder('0.1.96')).toBe(false)
    expect(hostChangesProjectFolder('0.1.97')).toBe(true)
    expect(
      isProjectMenuItemDisabled('changeFolder', {
        gone: true,
        away: false,
        canChangeFolder: false,
      }),
    ).toBe(true)
    expect(isProjectMenuItemDisabled('settings', { gone: false, away: true })).toBe(true)
  })

  it('places newRoutine directly after newSession in the first group (#6326)', () => {
    const groups = projectMenuGroups(makeContext())
    expect(groups[0]).toEqual(['newSession', 'newRoutine'])
    expect(isProjectMenuItemDisabled('newRoutine', { gone: false, away: false })).toBe(false)
    expect(enSidebar.project.menu.newRoutine).toBe('New Routine…')
    expect(zhSidebar.project.menu.newRoutine).toBe('新建定时任务…')
  })
})

describe('project path copy formatting (#6125)', () => {
  it('strips internal kettu-host:<id>: prefixes without altering local or malformed paths', () => {
    expect(stripHostPathPrefix('/Users/dev/kettu')).toBe('/Users/dev/kettu')
    expect(stripHostPathPrefix(`kettu-host:${REMOTE_HOST_ID}:/srv/workspace/kettu`)).toBe(
      '/srv/workspace/kettu',
    )
    expect(stripHostPathPrefix(`kettu-host:${REMOTE_HOST_ID}:C:\\Users\\dev\\kettu`)).toBe(
      'C:\\Users\\dev\\kettu',
    )
    expect(stripHostPathPrefix('kettu-host:not-a-valid-host-id:/srv/repo')).toBe(
      'kettu-host:not-a-valid-host-id:/srv/repo',
    )
  })

  it('copies the host-native path for single-folder projects and every folder one per line for multi-folder projects', () => {
    expect(projectCopyPathText({ path: '/Users/dev/app' })).toBe('/Users/dev/app')
    expect(projectCopyPathText({ path: '/Users/dev/app', folders: [] })).toBe('/Users/dev/app')
    expect(
      projectCopyPathText({
        path: `kettu-host:${REMOTE_HOST_ID}:/home/ubuntu/app`,
      }),
    ).toBe('/home/ubuntu/app')

    expect(
      projectCopyPathText({
        path: '/Users/dev/app',
        folders: ['/Users/dev/app', '/Users/dev/shared', '/Users/dev/docs'],
      }),
    ).toBe('/Users/dev/app\n/Users/dev/shared\n/Users/dev/docs')

    expect(
      projectCopyPathText({
        path: `kettu-host:${REMOTE_HOST_ID}:/srv/app`,
        folders: [
          `kettu-host:${REMOTE_HOST_ID}:/srv/app`,
          `kettu-host:${REMOTE_HOST_ID}:/srv/packages/core`,
        ],
      }),
    ).toBe('/srv/app\n/srv/packages/core')
  })

  it('formats the primary host-native path for the multi-repo hover card copy button', () => {
    expect(projectPrimaryHostPath({ path: '/Users/dev/monorepo' })).toBe('/Users/dev/monorepo')
    expect(
      projectPrimaryHostPath({
        path: `kettu-host:${REMOTE_HOST_ID}:/srv/monorepo`,
      }),
    ).toBe('/srv/monorepo')
  })

  it('defines matching copyPath menu and copiedPath toast strings in en and zh-CN sidebar locales', () => {
    expect(enSidebar.project.menu.copyPath).toBe('Copy path')
    expect(zhSidebar.project.menu.copyPath).toBe('复制路径')
    expect(enSidebar.project.copiedPath).toBe('Path copied')
    expect(zhSidebar.project.copiedPath).toBe('已复制路径')
  })
})
