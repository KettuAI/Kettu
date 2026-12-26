import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import * as toastModule from '@renderer/components/ui/toast'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { BotProfileColumn } from '@renderer/features/bots/bot-panel'
import { useFileDrop } from '@renderer/features/session/attachments/use-file-drop'
import { Composer } from '@renderer/features/session/composer/composer'
import { clearDraft } from '@renderer/features/session/composer/drafts'
import { applyLanguage } from '@renderer/lib/i18n'
import { draftAttachments, setDraftAttachments } from '@renderer/stores/attachments'
import { useBotPanelStore } from '@renderer/stores/bot-panel'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { seedStores, settle } from './fixtures'

const AGENT = 'codex' as AgentId
const PROJECT = '/Users/me/code/app'
const SESSION = 'web-folder-drop'
const BOT_ID = 'release-bot'

document.addEventListener('selectionchange', (event) => event.stopImmediatePropagation())
MotionGlobalConfig.skipAnimations = true

interface DroppedSpec {
  file: File
  directory: boolean
}

function makeDropData(specs: readonly DroppedSpec[]): {
  dataTransfer: DataTransfer
  expireEntries: () => void
} {
  let alive = true
  const items = specs.map(({ file, directory }) => ({
    kind: 'file',
    type: file.type,
    getAsFile: () => file,
    webkitGetAsEntry: () => (alive ? { isDirectory: directory, name: file.name } : null),
  }))
  const dataTransfer = {
    types: ['Files'],
    files: specs.map((spec) => spec.file),
    items,
    dropEffect: 'none',
    getData: () => '',
  } as unknown as DataTransfer
  return {
    dataTransfer,
    expireEntries: () => {
      alive = false
    },
  }
}

function DropComposer({ hostId = null }: { hostId?: string | null }) {
  const { handlers } = useFileDrop(SESSION, false)
  return (
    <TooltipProvider>
      <div data-testid="drop-zone" {...handlers}>
        <Composer sessionId={SESSION} agentName="Codex" trayAgentId={AGENT} trayHostId={hostId} />
      </div>
    </TooltipProvider>
  )
}

let addedRequests: Array<{ method: string; params: unknown }> = []

beforeEach(() => {
  applyLanguage('en')
  addedRequests = []
  const api = window.kettu as unknown as Record<string, unknown>
  const noop = () => () => {}
  const request = vi.fn(async (method: string, params: unknown) => {
    addedRequests.push({ method, params })
    if (method === 'attachments.add') {
      const source = (
        params as { source?: { name?: string; grantId?: string; bytes?: ArrayBuffer } }
      ).source
      const isFolder = source?.grantId === 'grant-folder'
      const attachment = {
        id: `att-${addedRequests.length}`,
        type: isFolder ? 'folder' : 'file',
        name: isFolder ? 'MyFolder' : (source?.name ?? 'file'),
        uri: isFolder ? 'file:///tmp/MyFolder' : `file:///tmp/${source?.name ?? 'file'}`,
        mimeType: isFolder ? 'inode/directory' : 'text/plain',
        size: isFolder ? 0 : (source?.bytes?.byteLength ?? 0),
        sent: null,
        thumb: null,
        blob: null,
      }
      return attachment
    }
    if (method === 'attachments.remove') return null
    return new Promise(() => {})
  })
  const served = (req: unknown) =>
    new Proxy({} as Record<PropertyKey, unknown>, {
      get: (_target, name) => (name === 'request' ? req : noop),
    })
  api.client = 'web'
  api.agents = served(request)
  api.hosts = served(request)
  api.attachments = {
    pick: async () => [],
    fromFiles: async (files: File[]) => files.map(() => null),
    fromClipboard: () => null,
  }

  seedStores()
  const baseSession = Object.values(useSessionsStore.getState().byId)[0]!
  useSessionsStore.setState({
    byId: {
      [SESSION]: {
        ...baseSession,
        id: SESSION,
        title: 'Folder drop check',
        projectPath: PROJECT,
        status: 'ready',
        attention: 'none',
        permissionCount: 0,
        origin: 'user',
        parentId: null,
        archivedAt: null,
      } as SessionSummary,
    },
  })
  useThreadsStore.setState({
    replicas: {
      [SESSION]: {
        status: 'ready',
        older: null,
        loadingOlder: false,
        olderFailure: null,
        gap: null,
        state: {
          order: [],
          byId: {},
          session: {
            id: SESSION,
            agentId: AGENT,
            projectPath: PROJECT,
            status: 'ready',
            origin: 'user',
            parentId: null,
            title: SESSION,
            commands: [],
            config: [],
            queue: [],
          },
        },
      } as never,
    },
  })
  clearDraft(SESSION)
  setDraftAttachments(SESSION, [])
})

afterEach(() => {
  vi.restoreAllMocks()
  const api = window.kettu as unknown as Record<string, unknown>
  api.client = 'desktop'
  cleanup()
  document.body.replaceChildren()
  clearDraft(SESSION)
  setDraftAttachments(SESSION, [])
})

describe('web folder drop rejection (#11989)', () => {
  it('rejects a dropped folder on web without creating an empty attachment and reads entry synchronously', async () => {
    const view = render(<DropComposer />)
    await settle()

    const folderFile = new File([], 'MyFolder', { type: '' })
    const { dataTransfer, expireEntries } = makeDropData([{ file: folderFile, directory: true }])
    act(() => {
      fireEvent.drop(view.getByTestId('drop-zone'), { dataTransfer })
      expireEntries()
    })
    await settle()

    expect(draftAttachments(SESSION)).toEqual([])
    expect(addedRequests.filter((r) => r.method === 'attachments.add')).toEqual([])
    await waitFor(() => {
      expect(view.container.textContent).toMatch(/folder/i)
    })
  })

  it('rejects dropped folders on web while still attaching regular files from the same drop', async () => {
    const view = render(<DropComposer />)
    await settle()

    const folderFile = new File([], 'DocsFolder', { type: '' })
    const regularFile = new File(['hello world'], 'notes.txt', { type: 'text/plain' })
    const { dataTransfer, expireEntries } = makeDropData([
      { file: folderFile, directory: true },
      { file: regularFile, directory: false },
    ])
    act(() => {
      fireEvent.drop(view.getByTestId('drop-zone'), { dataTransfer })
      expireEntries()
    })
    await settle()

    await waitFor(() => {
      const items = draftAttachments(SESSION)
      expect(items).toHaveLength(1)
      expect(items[0]?.name).toBe('notes.txt')
      expect(items[0]?.status).toBe('ready')
    })
    expect(addedRequests.filter((r) => r.method === 'attachments.add')).toHaveLength(1)
    expect(view.container.textContent).toMatch(/folder/i)
  })

  it('keeps the main-process grant path for dropped folders on desktop', async () => {
    const api = window.kettu as unknown as Record<string, unknown>
    api.client = 'desktop'
    api.attachments = {
      pick: async () => [],
      fromFiles: async () => [
        { grantId: 'grant-folder', name: 'MyFolder', kind: 'folder', size: null },
      ],
      fromClipboard: () => null,
    }
    const view = render(<DropComposer />)
    await settle()

    const folderFile = new File([], 'MyFolder', { type: '' })
    const { dataTransfer, expireEntries } = makeDropData([{ file: folderFile, directory: true }])
    act(() => {
      fireEvent.drop(view.getByTestId('drop-zone'), { dataTransfer })
      expireEntries()
    })
    await settle()

    await waitFor(() => {
      const items = draftAttachments(SESSION)
      expect(items).toHaveLength(1)
      expect(items[0]?.kind).toBe('folder')
      expect(items[0]?.status).toBe('ready')
    })
  })

  it('rejects dropped folders in Bot Space while still uploading dropped files', async () => {
    const toastSpy = vi.spyOn(toastModule, 'toast')
    const uploaded: string[] = []
    useBotPanelStore.setState({ view: { [BOT_ID]: 'space' } })
    useBotsStore.setState({
      listSpace: async (botId) => ({
        botId,
        displayPath: '/bots/release',
        totalBytes: 0,
        notes: [],
        inbox: [],
        temp: [],
      }),
      addToSpace: async (_botId, file) => {
        uploaded.push(file.name)
        return {
          path: `inbox/${file.name}`,
          name: file.name,
          kind: 'file',
          size: file.size,
          updatedAt: Date.now(),
        }
      },
    })
    const bot = useBotsStore.getState().byId[BOT_ID]!
    const view = render(
      <TooltipProvider>
        <BotProfileColumn
          bot={bot}
          hostName="This computer"
          offlineHost={null}
          floating={false}
          iconsOnly={false}
          onClose={() => {}}
        />
      </TooltipProvider>,
    )
    await settle()

    // Use a non-empty folder File (as macOS/Linux browsers often expose) plus a regular file.
    const folderFile = new File(['dir-meta'], 'DroppedDir', { type: '' })
    const regularFile = new File(['payload'], 'spec.txt', { type: 'text/plain' })
    const { dataTransfer, expireEntries } = makeDropData([
      { file: folderFile, directory: true },
      { file: regularFile, directory: false },
    ])
    const aside = view.container.querySelector('aside')!
    act(() => {
      fireEvent.drop(aside, { dataTransfer })
      expireEntries()
    })
    await settle()

    await waitFor(() => {
      expect(uploaded).toEqual(['spec.txt'])
    })
    expect(toastSpy).toHaveBeenCalledWith(
      expect.stringMatching(/folder/i),
      undefined,
      expect.objectContaining({ tone: 'warning' }),
    )
  })
})
