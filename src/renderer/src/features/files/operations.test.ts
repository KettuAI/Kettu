import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { onHost } from '@renderer/lib/host-paths'

const HOST_A = 'a'.repeat(32)
const HOST_B = 'b'.repeat(32)

const { hostMock, toastMock } = vi.hoisted(() => ({
  hostMock: vi.fn(),
  toastMock: vi.fn(),
}))

const storage = new Map<string, string>()

function stubEnvironment(client: 'desktop' | 'web'): void {
  vi.stubGlobal('window', {
    kettu: {
      platform: 'darwin',
      client,
      systemLocale: 'en',
      app: { setUnsaved: vi.fn() },
    },
  })
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  })
}

async function loadModules(client: 'desktop' | 'web' = 'desktop') {
  vi.resetModules()
  stubEnvironment(client)

  vi.doMock('@renderer/components/ui/toast', () => ({
    toast: toastMock,
  }))
  vi.doMock('@renderer/app/events', () => ({
    emitAppEvent: vi.fn(),
  }))
  vi.doMock('@renderer/lib/i18n', () => ({
    i18n: { t: (key: string) => key },
  }))
  vi.doMock('@renderer/lib/host', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@renderer/lib/host')>()
    return {
      ...actual,
      host: hostMock,
    }
  })

  const hostLib = await import('@renderer/lib/host')
  const filesStore = await import('@renderer/stores/files')
  const webHostStore = await import('@renderer/stores/web-host')
  const operations = await import('./operations')

  filesStore.useFilesStore.setState({ clipboard: null })
  webHostStore.useWebHostStore.setState({ host: null })
  return { operations, filesStore, hostLib, webHostStore }
}

describe('FileClipboard host isolation', () => {
  beforeEach(() => {
    storage.clear()
    hostMock.mockReset()
    hostMock.mockImplementation(async (method: string) => {
      if (method === 'files.list') {
        return { paths: [], folders: [], ignored: [], ignoredFolders: [], truncated: false }
      }
      return undefined
    })
    toastMock.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('allows same-host copy and cut/paste on the local desktop host', async () => {
    const { operations, filesStore } = await loadModules('desktop')
    const localProject = '/Users/frank/AA_Frank'
    const otherLocalProject = '/Users/frank/Other'

    hostMock.mockImplementation(async (method: string) => {
      if (method === 'files.copy') return ['dst/report.md']
      if (method === 'files.list') {
        return { paths: [], folders: [], ignored: [], ignoredFolders: [], truncated: false }
      }
      return undefined
    })

    operations.putOnClipboard(localProject, ['src/report.md', 'src', 'src/nested/a.ts'], false)
    expect(operations.clipboardHostId(localProject)).toBeNull()
    expect(filesStore.useFilesStore.getState().clipboard).toEqual({
      hostId: null,
      projectPath: localProject,
      paths: ['src'],
      cut: false,
    })
    expect(operations.canPaste(localProject)).toBe(true)
    expect(operations.canPaste(otherLocalProject)).toBe(false)

    const copied = await operations.pasteInto(localProject, 'dst')
    expect(copied).toEqual(['dst/report.md'])
    expect(hostMock).toHaveBeenCalledWith('files.copy', {
      projectPath: localProject,
      paths: ['src'],
      folder: 'dst',
    })
    // Copy keeps the clipboard available for subsequent pastes.
    expect(filesStore.useFilesStore.getState().clipboard).not.toBeNull()

    hostMock.mockClear()
    operations.putOnClipboard(localProject, ['notes.md'], true)
    expect(filesStore.useFilesStore.getState().clipboard).toEqual({
      hostId: null,
      projectPath: localProject,
      paths: ['notes.md'],
      cut: true,
    })

    const moved = await operations.pasteInto(localProject, 'archive')
    expect(moved).toEqual(['archive/notes.md'])
    expect(hostMock).toHaveBeenCalledWith('files.rename', {
      projectPath: localProject,
      from: 'notes.md',
      to: 'archive/notes.md',
    })
    // Cut clears the clipboard after moving.
    expect(filesStore.useFilesStore.getState().clipboard).toBeNull()
  })

  it('carries remote hostId and allows same-host copy and cut/paste on a remote host', async () => {
    const { operations, filesStore } = await loadModules('desktop')
    const remoteA = onHost(HOST_A, '/Users/frank/AA_Frank')

    hostMock.mockImplementation(async (method: string) => {
      if (method === 'files.copy') return ['sub/spec.md']
      if (method === 'files.list') {
        return { paths: [], folders: [], ignored: [], ignoredFolders: [], truncated: false }
      }
      return undefined
    })

    operations.putOnClipboard(remoteA, ['spec.md'], false)
    expect(operations.clipboardHostId(remoteA)).toBe(HOST_A)
    expect(filesStore.useFilesStore.getState().clipboard).toEqual({
      hostId: HOST_A,
      projectPath: remoteA,
      paths: ['spec.md'],
      cut: false,
    })
    expect(operations.canPaste(remoteA)).toBe(true)

    const copied = await operations.pasteInto(remoteA, 'sub')
    expect(copied).toEqual(['sub/spec.md'])
    expect(hostMock).toHaveBeenCalledWith('files.copy', {
      projectPath: remoteA,
      paths: ['spec.md'],
      folder: 'sub',
    })
  })

  it('blocks cross-host paste when remote and local or two remote hosts share the same project path', async () => {
    const { operations, filesStore } = await loadModules('desktop')
    const nativePath = '/Users/frank/AA_Frank'
    const remoteA = onHost(HOST_A, nativePath)
    const remoteB = onHost(HOST_B, nativePath)

    // 1. Cut on remote Host A -> paste into local project with identical native path is blocked
    // and leaves the remote cut entry intact.
    operations.putOnClipboard(remoteA, ['secret.env'], true)
    expect(operations.canPaste(nativePath)).toBe(false)
    expect(operations.canPaste(remoteB)).toBe(false)
    expect(await operations.pasteInto(nativePath, '')).toEqual([])
    expect(await operations.pasteInto(remoteB, '')).toEqual([])
    expect(hostMock).not.toHaveBeenCalled()
    expect(filesStore.useFilesStore.getState().clipboard).toEqual({
      hostId: HOST_A,
      projectPath: remoteA,
      paths: ['secret.env'],
      cut: true,
    })

    // 2. Copy on local host -> paste into remote Host A with identical native path is blocked.
    operations.putOnClipboard(nativePath, ['local.txt'], false)
    expect(operations.canPaste(remoteA)).toBe(false)
    expect(await operations.pasteInto(remoteA, 'dst')).toEqual([])
    expect(hostMock).not.toHaveBeenCalled()

    // 3. Even if a remote clipboard entry holds an unqualified native path, mismatched hostId
    // still blocks pasting onto the local host or another remote host.
    filesStore.useFilesStore.setState({
      clipboard: {
        hostId: HOST_A,
        projectPath: nativePath,
        paths: ['report.md'],
        cut: false,
      },
    })
    expect(operations.canPaste(nativePath)).toBe(false)
    expect(operations.canPaste(nativePath, null)).toBe(false)
    expect(operations.canPaste(nativePath, HOST_B)).toBe(false)
    expect(await operations.pasteInto(nativePath, 'dst')).toEqual([])
    expect(await operations.pasteInto(nativePath, 'dst', HOST_B)).toEqual([])
    expect(hostMock).not.toHaveBeenCalled()
  })

  it('rejects inconsistent hostId metadata or contradictory explicit hostId arguments', async () => {
    const { operations, filesStore } = await loadModules('desktop')
    const nativePath = '/Users/frank/AA_Frank'
    const remoteA = onHost(HOST_A, nativePath)

    // Contradictory explicit hostId when copying a qualified path is ignored.
    operations.putOnClipboard(remoteA, ['a.ts'], false, HOST_B)
    expect(filesStore.useFilesStore.getState().clipboard).toBeNull()
    operations.putOnClipboard(remoteA, ['a.ts'], false, null)
    expect(filesStore.useFilesStore.getState().clipboard).toBeNull()
    operations.putOnClipboard(nativePath, ['a.ts'], false, '')
    expect(filesStore.useFilesStore.getState().clipboard).toBeNull()

    // Corrupted clipboard whose hostId disagrees with its qualified projectPath never matches.
    filesStore.useFilesStore.setState({
      clipboard: {
        hostId: null,
        projectPath: remoteA,
        paths: ['a.ts'],
        cut: false,
      },
    })
    expect(operations.canPaste(remoteA)).toBe(false)
    expect(operations.canPaste(nativePath)).toBe(false)
    expect(await operations.pasteInto(remoteA, '')).toEqual([])
    expect(await operations.pasteInto(nativePath, '')).toEqual([])

    // Blank string hostId never silently coerces to local host (null).
    filesStore.useFilesStore.setState({
      clipboard: {
        hostId: '',
        projectPath: nativePath,
        paths: ['a.ts'],
        cut: false,
      },
    })
    expect(operations.canPaste(nativePath)).toBe(false)
    expect(await operations.pasteInto(nativePath, '')).toEqual([])
    expect(hostMock).not.toHaveBeenCalled()

    // Valid remote entry rejected when caller passes contradictory explicit hostId.
    operations.putOnClipboard(remoteA, ['a.ts'], false)
    expect(operations.canPaste(remoteA, HOST_B)).toBe(false)
    expect(operations.canPaste(remoteA, null)).toBe(false)
    expect(await operations.pasteInto(remoteA, '', null)).toEqual([])
    expect(hostMock).not.toHaveBeenCalled()
  })

  it('resolves learned remote Bot workspaces and blocks local collisions after the host is forgotten', async () => {
    const { operations, filesStore, hostLib } = await loadModules('desktop')
    const workspace = '/Users/ops/.local/share/kettu/bots/bot-1/workspace'
    const qualifiedWorkspace = onHost(HOST_B, workspace)

    hostLib.learnBotWorkspaceHost('bot-1', workspace, HOST_B)
    try {
      operations.putOnClipboard(workspace, ['draft.md'], false)
      expect(filesStore.useFilesStore.getState().clipboard).toEqual({
        hostId: HOST_B,
        projectPath: workspace,
        paths: ['draft.md'],
        cut: false,
      })
      expect(operations.canPaste(workspace)).toBe(true)
      expect(operations.canPaste(qualifiedWorkspace)).toBe(true)
      expect(operations.canPaste(workspace, null)).toBe(false)

      // Once HOST_B is forgotten, the raw path resolves locally (null) and cannot paste HOST_B's entry.
      hostLib.forgetHostSessions(HOST_B)
      expect(operations.canPaste(workspace)).toBe(false)
      expect(await operations.pasteInto(workspace, 'out')).toEqual([])
      expect(hostMock).not.toHaveBeenCalled()
    } finally {
      hostLib.forgetHostSessions(HOST_B)
    }
  })

  it('scopes clipboard entries by active web host id in the web client', async () => {
    const { operations, filesStore, webHostStore } = await loadModules('web')
    const projectPath = '/Users/frank/AA_Frank'

    webHostStore.useWebHostStore.setState({
      host: {
        id: 'web-host-alpha',
        name: 'Mac mini',
        platform: 'darwin',
        version: '0.1.43',
        address: null,
        connection: { state: 'online', relay: 'https://relay.example.test', terminal: true },
        lastOnlineAt: 1,
        device: { id: 'dev-1', name: 'Browser' },
      },
    })
    hostMock.mockImplementation(async (method: string) => {
      if (method === 'files.copy') return ['sub/a.ts']
      if (method === 'files.list') {
        return { paths: [], folders: [], ignored: [], ignoredFolders: [], truncated: false }
      }
      return undefined
    })

    operations.putOnClipboard(projectPath, ['a.ts'], false)
    expect(operations.clipboardHostId(projectPath)).toBe('web-host-alpha')
    expect(filesStore.useFilesStore.getState().clipboard).toEqual({
      hostId: 'web-host-alpha',
      projectPath,
      paths: ['a.ts'],
      cut: false,
    })
    expect(operations.canPaste(projectPath)).toBe(true)
    expect(await operations.pasteInto(projectPath, 'sub')).toEqual(['sub/a.ts'])

    // Switching the web client to a different host with the exact same projectPath blocks paste.
    hostMock.mockClear()
    webHostStore.useWebHostStore.setState({
      host: {
        id: 'web-host-beta',
        name: 'Mac Studio',
        platform: 'darwin',
        version: '0.1.43',
        address: null,
        connection: { state: 'online', relay: 'https://relay.example.test', terminal: true },
        lastOnlineAt: 2,
        device: { id: 'dev-1', name: 'Browser' },
      },
    })
    expect(operations.canPaste(projectPath)).toBe(false)
    expect(await operations.pasteInto(projectPath, 'sub')).toEqual([])
    expect(hostMock).not.toHaveBeenCalled()
  })

  it('clears clipboard on deleteEntries only for the matching host and clears by host via clearHostFileClipboard', async () => {
    const { operations, filesStore } = await loadModules('desktop')
    const nativePath = '/Users/frank/AA_Frank'
    const remoteA = onHost(HOST_A, nativePath)

    // Clipboard holds HOST_A entry with unqualified path; deleting on local must NOT clear it.
    filesStore.useFilesStore.setState({
      clipboard: {
        hostId: HOST_A,
        projectPath: nativePath,
        paths: ['a.ts'],
        cut: true,
      },
    })
    expect(await operations.deleteEntries(nativePath, ['a.ts'], false)).toBe('done')
    expect(filesStore.useFilesStore.getState().clipboard).not.toBeNull()

    // Deleting on HOST_A does clear it.
    expect(await operations.deleteEntries(remoteA, ['a.ts'], false)).toBe('done')
    expect(filesStore.useFilesStore.getState().clipboard).toBeNull()

    // clearHostFileClipboard removes only entries for the specified host.
    operations.putOnClipboard(remoteA, ['keep.ts'], false)
    filesStore.clearHostFileClipboard(HOST_B)
    filesStore.clearHostFileClipboard(null)
    expect(filesStore.useFilesStore.getState().clipboard?.hostId).toBe(HOST_A)

    filesStore.clearHostFileClipboard(HOST_A)
    expect(filesStore.useFilesStore.getState().clipboard).toBeNull()
  })
})
