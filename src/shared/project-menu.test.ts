import { describe, expect, it } from 'vitest'
import enSidebar from './locales/en/sidebar.json'
import zhSidebar from './locales/zh-CN/sidebar.json'
import {
  isProjectMenuItemDisabled,
  projectCopyPathText,
  projectMenuGroups,
  projectPrimaryHostPath,
  stripHostPathPrefix,
  type ProjectMenuContext,
  type ProjectMenuItem,
} from './project-menu'

const REMOTE_HOST_ID = '0123456789abcdef0123456789abcdef'

function makeContext(overrides: Partial<ProjectMenuContext> = {}): ProjectMenuContext {
  return {
    revealable: true,
    terminal: true,
    git: true,
    worktreeSettings: true,
    canPin: true,
    canGroup: true,
    canSort: true,
    finishedCount: 2,
    canArchive: true,
    gone: false,
    away: false,
    ...overrides,
  }
}

describe('project menu copyPath item (#6125)', () => {
  it('places copyPath directly after showInFileManager in the folder-actions group', () => {
    const groups = projectMenuGroups(makeContext())
    const folderGroup = groups.find((group) => group.includes('importSessions'))
    expect(folderGroup).toEqual([
      'importSessions',
      'openInTerminal',
      'showInFileManager',
      'copyPath',
    ])
  })

  it('keeps copyPath in the same group on remote hosts and Web when revealable or terminal is false', () => {
    const remoteGroups = projectMenuGroups(makeContext({ revealable: false, terminal: true }))
    expect(remoteGroups.find((group) => group.includes('importSessions'))).toEqual([
      'importSessions',
      'openInTerminal',
      'copyPath',
    ])

    const webNoTerminal = projectMenuGroups(makeContext({ revealable: false, terminal: false }))
    expect(webNoTerminal.find((group) => group.includes('importSessions'))).toEqual([
      'importSessions',
      'copyPath',
    ])
  })

  it('never disables copyPath even while the folder is missing or the remote host is offline', () => {
    for (const ctx of [
      { gone: false, away: false },
      { gone: true, away: false },
      { gone: false, away: true },
      { gone: true, away: true },
    ]) {
      expect(isProjectMenuItemDisabled('copyPath', ctx)).toBe(false)
    }

    // Folder-dependent actions still disable when missing or away; metadata actions disable when away.
    const folderItems: ProjectMenuItem[] = [
      'newSession',
      'newRoutine',
      'importSessions',
      'openInTerminal',
      'showInFileManager',
      'worktreeSettings',
    ]
    for (const item of folderItems) {
      expect(isProjectMenuItemDisabled(item, { gone: true, away: false })).toBe(true)
      expect(isProjectMenuItemDisabled(item, { gone: false, away: true })).toBe(true)
    }
    expect(isProjectMenuItemDisabled('edit', { gone: true, away: false })).toBe(false)
    expect(isProjectMenuItemDisabled('edit', { gone: false, away: true })).toBe(true)
  })

  it('places newRoutine directly after newSession in the first group (#6326)', () => {
    const groups = projectMenuGroups(makeContext())
    expect(groups[0]).toEqual(['newSession', 'newRoutine', 'edit', 'pin', 'group'])
    expect(isProjectMenuItemDisabled('newRoutine', { gone: false, away: false })).toBe(false)
    expect(enSidebar.project.menu.newRoutine).toBe('New routine')
    expect(zhSidebar.project.menu.newRoutine).toBe('新建定时任务')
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
