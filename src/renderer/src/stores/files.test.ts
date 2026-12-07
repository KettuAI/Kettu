import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileList, FolderList } from '@shared/files'
import type { GitStatus } from '@shared/git'

const { hostMock, setUnsavedMock } = vi.hoisted(() => ({
  hostMock: vi.fn(),
  setUnsavedMock: vi.fn(),
}))

vi.hoisted(() => {
  const storage = new Map<string, string>()
  vi.stubGlobal('window', {
    kettu: {
      platform: 'darwin',
      client: 'desktop',
      systemLocale: 'en',
      app: { setUnsaved: setUnsavedMock },
    },
  })
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  })
})

vi.mock('@renderer/lib/host', () => ({
  host: hostMock,
  hostAt: hostMock,
  errorCode: (error: unknown) =>
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code: unknown }).code)
      : null,
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

import { agentFileRef, classifyProjectRef, parseFileRef } from '@renderer/features/files/file-refs'
import {
  ensureFiles,
  filesChanged,
  loadFiles,
  notePanel,
  openFile,
  readIgnoredFolder,
  refreshWatchedFiles,
  revealFolder,
  rewatchFiles,
  useFilesStore,
  watchFiles,
} from './files'
import { receiveGitStatus, useGitStore } from './git'
import { useSessionsStore } from './sessions'
import { botPanel, openBot, useViewStore } from './view'

function listOf(
  paths: string[],
  extra: Partial<Pick<FileList, 'folders' | 'ignored' | 'ignoredFolders' | 'truncated'>> = {},
): FileList {
  return {
    paths,
    folders: extra.folders ?? [],
    ignored: extra.ignored ?? [],
    ignoredFolders: extra.ignoredFolders ?? [],
    truncated: extra.truncated ?? false,
  }
}

function gitStatusFor(projectPath: string, untracked: number): GitStatus {
  return {
    projectPath,
    repo: {
      root: projectPath,
      gitDir: `${projectPath}/.git`,
    },
    head: {
      branch: 'main',
      oid: 'abc123',
      detached: false,
    },
    upstream: null,
    base: null,
    changes: {
      staged: 0,
      unstaged: 0,
      untracked,
      conflicted: 0,
      insertions: 0,
      deletions: 0,
    },
    operation: null,
    commits: [],
    remote: null,
    defaultBranch: 'main',
    push: null,
    lastFetchedAt: null,
    updatedAt: Date.now(),
    stale: false,
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

const cleanups: (() => void)[] = []

describe('files store multi-directory refresh and cache invalidation', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    hostMock.mockReset()
    setUnsavedMock.mockReset()
    useFilesStore.setState({
      byProject: {},
      open: {},
      folderReads: {},
      revealedFolder: {},
      diffs: {},
      pending: null,
    })
    useGitStore.setState({ status: {} })
  })

  afterEach(async () => {
    for (const stop of cleanups.splice(0)) stop()
    await vi.advanceTimersByTimeAsync(2000)
    vi.useRealTimers()
  })

  afterAll(() => {
    vi.unstubAllGlobals()
  })

  it('refreshes cached files when watchFiles starts a new host watch (e.g. after ensureFiles)', async () => {
    let disk: Record<string, FileList> = {
      '/workspace': listOf(['repo-a/index.ts']),
    }
    hostMock.mockImplementation(async (method: string, params: { projectPath?: string }) => {
      if (method === 'files.list') return disk[params.projectPath!] ?? listOf([])
      return undefined
    })

    // Session view pre-populates the file cache before the agent runs.
    ensureFiles('/workspace')
    await flushMicrotasks()
    expect(useFilesStore.getState().byProject['/workspace']?.paths).toEqual(['repo-a/index.ts'])

    // Agent generates a new file while the Files pane is closed and no git.status fired for /workspace.
    disk = {
      '/workspace': listOf(['repo-a/index.ts', 'repo-b/generated.ts']),
    }

    // Opening the sidebar Files tab starts a fresh host watch and must pick up the new file.
    const stop = watchFiles('/workspace')
    cleanups.push(stop)
    await flushMicrotasks()

    expect(useFilesStore.getState().byProject['/workspace']?.paths).toEqual([
      'repo-a/index.ts',
      'repo-b/generated.ts',
    ])
  })

  it('reloads secondary multi-directory root and open ignored folders when re-watched after unwatch', async () => {
    const lists: Record<string, FileList> = {
      '/work/primary': listOf(['src/app.ts']),
      '/work/secondary': listOf(['lib/old.ts'], { ignoredFolders: ['out'] }),
    }
    const folders: Record<string, FolderList> = {
      '/work/secondary\0out': { files: ['out/old.js'], folders: [], truncated: false },
    }
    hostMock.mockImplementation(
      async (method: string, params: { projectPath?: string; path?: string }) => {
        if (method === 'files.list') return lists[params.projectPath!] ?? listOf([])
        if (method === 'files.listFolder') {
          return (
            folders[`${params.projectPath}\0${params.path}`] ?? {
              files: [],
              folders: [],
              truncated: false,
            }
          )
        }
        return undefined
      },
    )

    // Initial open of both roots in a multi-folder project, plus expanding an ignored folder.
    const stopPrimary = watchFiles('/work/primary')
    const stopSecondary = watchFiles('/work/secondary')
    await flushMicrotasks()
    await readIgnoredFolder('/work/secondary', 'out')
    expect(useFilesStore.getState().byProject['/work/secondary']?.paths).toEqual(['lib/old.ts'])
    expect(useFilesStore.getState().folderReads['/work/secondary']?.['out']).toMatchObject({
      status: 'read',
      files: ['out/old.js'],
    })

    // User closes the Files tab for >1s so files.unwatch tears down the host watcher.
    stopPrimary()
    stopSecondary()
    await vi.advanceTimersByTimeAsync(1500)
    expect(hostMock).toHaveBeenCalledWith('files.unwatch', { projectPath: '/work/secondary' })

    // Agent creates files in the secondary root while unwatched.
    lists['/work/secondary'] = listOf(['lib/agent-new.ts', 'lib/old.ts'], {
      ignoredFolders: ['out'],
    })
    folders['/work/secondary\0out'] = {
      files: ['out/agent-built.js', 'out/old.js'],
      folders: [],
      truncated: false,
    }

    // Re-opening the Files tab must re-list the secondary root and re-read open ignored folders.
    cleanups.push(watchFiles('/work/primary'))
    cleanups.push(watchFiles('/work/secondary'))
    await flushMicrotasks()

    expect(useFilesStore.getState().byProject['/work/secondary']?.paths).toEqual([
      'lib/agent-new.ts',
      'lib/old.ts',
    ])
    expect(useFilesStore.getState().folderReads['/work/secondary']?.['out']).toMatchObject({
      status: 'read',
      files: ['out/agent-built.js', 'out/old.js'],
    })
  })

  it('queues a follow-up reload when files.changed arrives while files.list is already in flight', async () => {
    let resolveFirst!: (value: FileList) => void
    let callCount = 0
    hostMock.mockImplementation((method: string) => {
      if (method === 'files.list') {
        callCount++
        if (callCount === 1) {
          return new Promise<FileList>((resolve) => {
            resolveFirst = resolve
          })
        }
        return Promise.resolve(listOf(['a.ts', 'b-created-mid-scan.ts']))
      }
      return Promise.resolve(undefined)
    })

    cleanups.push(watchFiles('/work/big-multi'))
    await flushMicrotasks()
    expect(callCount).toBe(1)

    // While the first list is still in flight, the agent creates another file and the watcher fires.
    filesChanged('/work/big-multi')
    await vi.advanceTimersByTimeAsync(100)

    // First scan returns the stale pre-creation snapshot.
    resolveFirst(listOf(['a.ts']))
    await flushMicrotasks()

    // The queued follow-up scan must have run and updated the store with the new file.
    expect(callCount).toBe(2)
    expect(useFilesStore.getState().byProject['/work/big-multi']?.paths).toEqual([
      'a.ts',
      'b-created-mid-scan.ts',
    ])
  })

  it('invalidates and refreshes an ancestor multi-repo project when a nested repository git status changes', async () => {
    let files = listOf(['repo-a/old.ts', 'repo-b/keep.ts'])
    hostMock.mockImplementation(async (method: string, params: { projectPath?: string }) => {
      if (method === 'files.list' && params.projectPath === '/workspace') return files
      if (method === 'files.list' && params.projectPath === '/workspace-other') {
        return listOf(['other.ts'])
      }
      return undefined
    })

    cleanups.push(watchFiles('/workspace'))
    cleanups.push(watchFiles('/workspace-other'))
    await flushMicrotasks()

    // Clear call history after initial load.
    hostMock.mockClear()

    // Agent generates a file inside nested repo /workspace/repo-a; git status updates for that sub-repo.
    files = listOf(['repo-a/new.ts', 'repo-a/old.ts', 'repo-b/keep.ts'])
    receiveGitStatus(gitStatusFor('/workspace/repo-a', 1))
    await vi.advanceTimersByTimeAsync(400)
    await flushMicrotasks()

    expect(useFilesStore.getState().byProject['/workspace']?.paths).toEqual([
      'repo-a/new.ts',
      'repo-a/old.ts',
      'repo-b/keep.ts',
    ])
    // Sibling path with shared string prefix must not be spuriously refreshed.
    expect(hostMock).not.toHaveBeenCalledWith('files.list', { projectPath: '/workspace-other' })
  })

  it('refreshes all watched roots on refreshWatchedFiles and rewatchFiles', async () => {
    const lists: Record<string, FileList> = {
      '/work/one': listOf(['one.ts']),
      '/work/two': listOf(['two.ts']),
    }
    hostMock.mockImplementation(async (method: string, params: { projectPath?: string }) => {
      if (method === 'files.list') return lists[params.projectPath!] ?? listOf([])
      return undefined
    })

    cleanups.push(watchFiles('/work/one'))
    cleanups.push(watchFiles('/work/two'))
    await flushMicrotasks()

    lists['/work/two'] = listOf(['two-new.ts', 'two.ts'])
    refreshWatchedFiles()
    await flushMicrotasks()
    expect(useFilesStore.getState().byProject['/work/two']?.paths).toEqual(['two-new.ts', 'two.ts'])

    lists['/work/one'] = listOf(['one-after-reconnect.ts', 'one.ts'])
    rewatchFiles(null)
    await flushMicrotasks()
    expect(useFilesStore.getState().byProject['/work/one']?.paths).toEqual([
      'one-after-reconnect.ts',
      'one.ts',
    ])
  })

  it('does not redundantly re-list when watchFiles resumes within the unwatch grace period', async () => {
    hostMock.mockImplementation(async (method: string) =>
      method === 'files.list' ? listOf(['a.ts']) : undefined,
    )

    const stop = watchFiles('/work/quick')
    await flushMicrotasks()
    expect(hostMock).toHaveBeenCalledWith('files.list', { projectPath: '/work/quick' })

    hostMock.mockClear()
    stop()
    await vi.advanceTimersByTimeAsync(200)
    cleanups.push(watchFiles('/work/quick'))
    await flushMicrotasks()

    expect(hostMock).not.toHaveBeenCalledWith('files.list', { projectPath: '/work/quick' })
  })

  it('deduplicates concurrent plain loadFiles calls without queueing a redundant second request', async () => {
    let resolveList!: (value: FileList) => void
    let calls = 0
    hostMock.mockImplementation((method: string) => {
      if (method === 'files.list') {
        calls++
        return new Promise<FileList>((resolve) => {
          resolveList = resolve
        })
      }
      return Promise.resolve(undefined)
    })

    const p1 = loadFiles('/work/dedup')
    const p2 = loadFiles('/work/dedup')
    expect(calls).toBe(1)
    resolveList(listOf(['a.ts']))
    await Promise.all([p1, p2])
    await flushMicrotasks()
    expect(calls).toBe(1)
  })

  it('opens files in a remote Bot side panel via openFile both with and without a main session', async () => {
    const remoteHost = 'b'.repeat(32)
    const workspace = `kettu-host:${remoteHost}:/root/.local/share/kettu/bots/bot-remote-1/workspace`
    hostMock.mockImplementation(
      async (method: string, params: { projectPath?: string; path?: string }) => {
        if (method === 'files.read') {
          return {
            kind: 'text',
            path: params.path ?? '',
            size: 5,
            text: 'hello',
            version: 'v1',
            editable: true,
          }
        }
        return undefined
      },
    )

    // 1. Remote Bot before its first main session: SidePanelArea notes bot:<botId> -> workspace.
    const preMainPanel = botPanel('bot-remote-1')
    openBot('bot-remote-1')
    useViewStore.setState({ botPagePanel: { botId: 'bot-remote-1', panel: preMainPanel } })
    notePanel(preMainPanel, workspace)

    openFile(workspace, 'notes.md', null, { preview: true })
    await flushMicrotasks()
    expect(hostMock).toHaveBeenCalledWith('files.read', {
      projectPath: workspace,
      path: 'notes.md',
    })
    expect(useFilesStore.getState().open[workspace]?.map((f) => f.path)).toEqual(['notes.md'])

    // Unrelated project must not hijack the Bot's side panel.
    hostMock.mockClear()
    openFile('/local/other-project', 'secret.txt', null, { preview: true })
    await flushMicrotasks()
    expect(hostMock).not.toHaveBeenCalled()

    // 2. Remote Bot with a main session and closed side panel (clicking a file link in chat).
    const mainSessionId = 'sess-remote-bot-main'
    useSessionsStore.setState({
      byId: {
        [mainSessionId]: {
          id: mainSessionId,
          agentId: 'codex',
          projectPath: workspace,
          title: 'Remote Bot',
          status: 'ready',
          createdAt: 1,
          updatedAt: 1,
          parentId: null,
          origin: 'bot_main',
          bot: { botId: 'bot-remote-1', role: 'main' },
          permissionCount: 0,
          archivedAt: null,
          pinnedAt: null,
        } as never,
      },
    })
    useViewStore.setState({ botPagePanel: { botId: 'bot-remote-1', panel: mainSessionId } })

    openFile(workspace, 'report.md', 12, { preview: true })
    await flushMicrotasks()
    expect(hostMock).toHaveBeenCalledWith('files.read', {
      projectPath: workspace,
      path: 'report.md',
    })
    expect(
      useViewStore.getState().sideDocs[mainSessionId]?.some((tab) => tab.id === 'report.md'),
    ).toBe(true)
  })

  it('derives knownFolders and classifies folder vs file references accurately', async () => {
    hostMock.mockImplementation(async (method: string) => {
      if (method === 'files.list') {
        return listOf(['internal/acert/service.go', 'cmd/carad/main.go'], {
          folders: ['empty/nested'],
          ignored: ['logs/app.log'],
          ignoredFolders: ['dist'],
        })
      }
      if (method === 'files.listFolder') {
        return {
          files: ['dist/bundle.js'],
          folders: ['dist/assets'],
          truncated: false,
        } satisfies FolderList
      }
      return undefined
    })

    const project = '/work/repo'
    await loadFiles(project)
    await readIgnoredFolder(project, 'dist')

    const files = useFilesStore.getState().byProject[project]
    const reads = useFilesStore.getState().folderReads[project]
    expect(files?.knownFolders.has('internal')).toBe(true)
    expect(files?.knownFolders.has('internal/acert')).toBe(true)
    expect(files?.knownFolders.has('empty')).toBe(true)
    expect(files?.knownFolders.has('empty/nested')).toBe(true)
    expect(files?.knownFolders.has('logs')).toBe(true)
    expect(files?.knownFolders.has('dist')).toBe(true)

    // 绝对路径 Markdown 链接指向项目内目录应分类为 folder，而非 file。
    const absFolderRef = parseFileRef('file:///work/repo/internal/acert', project, true)
    expect(absFolderRef).toMatchObject({
      path: 'internal/acert',
      absolute: true,
      trailingSlash: false,
    })
    expect(classifyProjectRef(absFolderRef!, files, reads, true)).toBe('folder')

    // 带尾斜杠的 Markdown 链接显式指向目录；行内代码仍拒绝尾斜杠与目录。
    const slashFolderRef = parseFileRef('file:///work/repo/internal/acert/', project, true)
    expect(slashFolderRef).toMatchObject({ path: 'internal/acert', trailingSlash: true })
    expect(classifyProjectRef(slashFolderRef!, files, reads, true)).toBe('folder')
    expect(parseFileRef('cmd/carad/', project, false)).toBeNull()
    const inlineDirRef = parseFileRef('internal/acert', project, false)
    expect(classifyProjectRef(inlineDirRef!, files, reads, false)).toBeNull()

    // 相对路径目录链接与已展开忽略目录内的子目录/子文件均能正确区分。
    const relFolderRef = parseFileRef('internal/acert', project, true)
    expect(classifyProjectRef(relFolderRef!, files, reads, true)).toBe('folder')
    expect(
      classifyProjectRef(parseFileRef('dist/assets', project, true)!, files, reads, true),
    ).toBe('folder')
    expect(
      classifyProjectRef(parseFileRef('dist/bundle.js', project, true)!, files, reads, true),
    ).toBe('file')
    expect(
      classifyProjectRef(
        parseFileRef('file:///work/repo/internal/acert/service.go', project, true)!,
        files,
        reads,
        true,
      ),
    ).toBe('file')

    // Agent 私有目录下的尾斜杠路径也标记为 folder。
    expect(agentFileRef('file:///agent/brain/notes/', '/agent/brain')).toEqual({
      path: '/agent/brain/notes',
      line: null,
      folder: true,
    })
  })

  it('reveals a folder in Files pane and falls back when openFile hits a directory error', async () => {
    const project = '/work/folder-reveal'
    const panel = botPanel('bot-folder-1')
    openBot('bot-folder-1')
    useViewStore.setState({ botPagePanel: { botId: 'bot-folder-1', panel } })
    notePanel(panel, project)

    revealFolder(project, 'internal/acert/')
    expect(useViewStore.getState().sidePane[panel]).toBe('files')
    expect(useFilesStore.getState().open[project]).toBeUndefined()
    const firstReveal = useFilesStore.getState().revealedFolder[panel]
    expect(firstReveal).toMatchObject({ root: project, path: 'internal/acert' })

    // 未提前识别为目录而误调 openFile 时，遇到后端 is_directory 错误应关闭报错标签并转为目录定位。
    hostMock.mockImplementation(async (method: string) => {
      if (method === 'files.read') {
        const error = new Error('internal/harness 不是文件') as Error & {
          code: string
          data: { reason: string }
        }
        error.code = 'invalid_params'
        error.data = { reason: 'is_directory' }
        throw error
      }
      return undefined
    })

    openFile(project, 'internal/harness', null, { preview: true })
    await flushMicrotasks()

    expect(useFilesStore.getState().open[project]).toBeUndefined()
    expect(
      useViewStore.getState().sideDocs[panel]?.some((tab) => tab.id === 'internal/harness'),
    ).toBeFalsy()
    expect(useViewStore.getState().sidePane[panel]).toBe('files')
    const secondReveal = useFilesStore.getState().revealedFolder[panel]
    expect(secondReveal).toMatchObject({ root: project, path: 'internal/harness' })
    expect(secondReveal!.seq).toBeGreaterThan(firstReveal!.seq)
  })
})
