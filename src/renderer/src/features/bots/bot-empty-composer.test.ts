// Interaction and unit tests for the Bot initial empty composer (#3221):
// clipboard image paste, file picker via '+' menu, drag-and-drop overlay/upload,
// voice prop/label parity with regular composers, and first-turn attachment delivery.

import { createElement, forwardRef, useImperativeHandle, useRef, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BOT_LIMITS, type BotView } from '@shared/bots'
import type { Attachment, UserContent } from '@shared/thread'
import type { ComposerAddSection, ComposerLabels } from '@renderer/components/affect/chat-composer'

const {
  hostMock,
  pickMock,
  fromFilesMock,
  fromClipboardMock,
  toastMock,
  openBotEditorMock,
  openBotManageMock,
  agentPickerMock,
  prepareImageMock,
  localStorageMap,
  platformState,
} = vi.hoisted(() => {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() {
      return storage.size
    },
  })
  return {
    hostMock: vi.fn<(method: string, params: unknown) => Promise<unknown>>(),
    pickMock: vi.fn(),
    fromFilesMock: vi.fn(),
    fromClipboardMock: vi.fn(),
    toastMock: vi.fn(),
    openBotEditorMock: vi.fn(),
    openBotManageMock: vi.fn(),
    agentPickerMock: vi.fn(),
    prepareImageMock: vi.fn(),
    localStorageMap: storage,
    platformState: { isWeb: false },
  }
})

let mockSendKey: 'enter' | 'mod-enter' = 'enter'
let mockSendMain =
  vi.fn<
    (
      botId: string,
      text: string,
      options?: { content?: UserContent[] },
    ) => Promise<{ sessionId: string; bot: BotView }>
  >()

let capturedEditorKeyDown: ((event: KeyboardEvent) => boolean) | null = null
let capturedEditorPaste: ((event: ClipboardEvent) => boolean) | null = null
let capturedEditorChange: ((next: string) => void) | null = null
let capturedEditorSetText: ((next: string) => void) | null = null
let capturedEditorDisabled = false

let capturedComposerProps: {
  addSections?: ComposerAddSection[]
  onAttach?: (id: string) => void
  addDisabled?: string
  addRequest?: number
  voice?: boolean
  labels?: Partial<ComposerLabels>
} | null = null

let capturedDropOverlay: { shown: boolean; starting: boolean; agentName: string } | null = null
let capturedSendDisabled = false
let capturedSendClick: (() => void) | undefined

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? `${key}:${JSON.stringify(vars)}` : key,
    i18n: { language: 'en' },
  }),
}))

vi.mock('@renderer/lib/i18n', () => ({
  currentLocale: () => 'en',
  i18n: {
    getFixedT: () => (key: string) => key,
    t: (key: string, vars?: Record<string, unknown>) => {
      if (key === 'composer:attachments.imageName') return `Image ${String(vars?.number ?? 1)}`
      if (key === 'composer:attachments.pastedTextName') {
        return `Pasted text ${String(vars?.number ?? 1)}`
      }
      return key
    },
  },
}))

vi.mock('@renderer/lib/platform', () => ({
  platform: 'darwin',
  isMac: true,
  isWindows: false,
  get isWeb() {
    return platformState.isWeb
  },
  isHosted: false,
  isRelayPage: false,
  webMode: null,
  webVersion: null,
  windowFrame: 'mac',
  hasBand: false,
  menuCollisionPadding: { top: 40, right: 5, bottom: 5, left: 5 },
  hostPlatform: () => 'darwin',
  modLabel: 'Cmd',
  shortcutKeys: (s: string) => s.split('+'),
  formatShortcut: (s: string) => s,
  isMod: (event: { metaKey?: boolean; ctrlKey?: boolean }) => Boolean(event.metaKey),
  fileManagerName: () => 'Finder',
}))

vi.mock('@renderer/lib/host', () => ({
  host: (method: string, params: unknown) => hostMock(method, params),
  hostAt: (_hostId: string | null, method: string, params: unknown) => hostMock(method, params),
  attachmentHost: () => null,
  artifactHost: () => null,
  learnAttachmentHost: () => {},
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: (...args: unknown[]) => toastMock(...args),
}))

vi.mock('@renderer/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  TooltipTrigger: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  TooltipContent: ({ children }: { children?: ReactNode }) =>
    createElement('span', { 'data-tooltip': '' }, children),
}))

vi.mock('@renderer/stores/settings', () => ({
  useSettingsStore: (
    selector: (s: { settings: { general: { sendKey: 'enter' | 'mod-enter' } } }) => unknown,
  ) => selector({ settings: { general: { sendKey: mockSendKey } } }),
}))

vi.mock('@renderer/stores/agents', () => ({
  useAgentsStore: (selector: (s: { byId: Record<string, unknown> }) => unknown) =>
    selector({ byId: {} }),
  agentsOn: () => ({ byId: {} }),
  agentName: (id: string) => id,
}))

vi.mock('@renderer/stores/bots', () => ({
  useBotsStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      byId: {},
      requestsById: {},
      channels: [],
      targets: [],
      targetsHome: null,
      homes: {},
      avatars: {},
      sendMain: mockSendMain,
    }),
  sortedBots: () => [],
  countBotHistoricalSessions: () => 0,
  isBotBoundToChannel: () => false,
}))

vi.mock('@renderer/stores/view', () => {
  const state = {
    sidebarCollapsed: false,
    main: { kind: 'bot', botId: 'bot-1' },
    sidePane: {},
    sideOpen: false,
    settings: { open: false },
  }
  const useViewStore = Object.assign((selector: (s: typeof state) => unknown) => selector(state), {
    getState: () => state,
    subscribe: () => () => {},
  })
  return {
    useViewStore,
    shownSidePane: () => null,
    openBotEditor: (...args: unknown[]) => openBotEditorMock(...args),
    openBotManage: (...args: unknown[]) => openBotManageMock(...args),
    openNewSession: vi.fn(),
    openArtifact: vi.fn(),
    openArtifactTab: vi.fn(),
  }
})

vi.mock('@renderer/features/session/session-view', () => ({
  SessionView: () => null,
}))

vi.mock('@renderer/features/shell/narrow', () => ({
  useNarrowWindow: () => false,
  usePhoneWindow: () => false,
  isPhoneWindow: () => false,
}))

vi.mock('@renderer/features/split/pane-context', () => ({
  usePane: () => ({ paneId: 'pane-1', focused: true, cornered: false }),
}))

vi.mock('@renderer/features/session/composer/image-work', () => ({
  prepareImage: (file: File) => prepareImageMock(file),
}))

vi.mock('@renderer/features/session/composer/editor', () => ({
  ComposerEditor: forwardRef(function MockComposerEditor(
    props: {
      initialText?: string
      disabled?: boolean
      placeholder?: string
      onChange: (text: string) => void
      onKeyDown: (event: KeyboardEvent) => boolean
      onPaste: (event: ClipboardEvent) => boolean
    },
    ref,
  ) {
    const textRef = useRef(props.initialText ?? '')
    capturedEditorKeyDown = props.onKeyDown
    capturedEditorPaste = props.onPaste
    capturedEditorChange = (next: string) => {
      textRef.current = next
      props.onChange(next)
    }
    capturedEditorSetText = (next: string) => {
      textRef.current = next
    }
    capturedEditorDisabled = Boolean(props.disabled)
    useImperativeHandle(ref, () => ({
      focus: () => {},
      text: () => textRef.current,
      setText: (next: string) => {
        textRef.current = next
      },
      selection: () => ({ from: textRef.current.length, to: textRef.current.length }),
      atBoundary: () => true,
      insert: (chunk: string) => {
        textRef.current += chunk
        props.onChange(textRef.current)
      },
      keepAsText: () => {},
      chipElement: () => null,
      rectOf: () => null,
      scrollElement: () => null,
      measure: () => ({ height: 48, least: 48 }),
    }))
    return createElement('input', {
      'data-mock-editor': '',
      value: textRef.current,
      disabled: props.disabled,
      readOnly: true,
    })
  }),
}))

vi.mock('@renderer/components/affect/chat-composer', () => ({
  ChatComposer: (props: {
    field?: ReactNode
    modelSlot?: ReactNode
    send?: ReactNode
    foot?: ReactNode
    addSections?: ComposerAddSection[]
    onAttach?: (id: string) => void
    addDisabled?: string
    addRequest?: number
    voice?: boolean
    labels?: Partial<ComposerLabels>
  }) => {
    capturedComposerProps = {
      addSections: props.addSections,
      onAttach: props.onAttach,
      addDisabled: props.addDisabled,
      addRequest: props.addRequest,
      voice: props.voice,
      labels: props.labels,
    }
    return createElement(
      'div',
      { 'data-chat-composer': '' },
      props.field,
      createElement('div', { 'data-model-slot': '' }, props.modelSlot),
      createElement('div', { 'data-send-slot': '' }, props.send),
      props.foot,
    )
  },
}))

vi.mock('@renderer/features/session/composer/send-button', () => ({
  SendButton: ({
    disabled,
    label,
    onClick,
  }: {
    disabled?: boolean
    label: string
    onClick?: () => void
  }) => {
    capturedSendDisabled = Boolean(disabled)
    capturedSendClick = onClick
    return createElement(
      'button',
      { type: 'button', 'data-send-button': '', disabled: Boolean(disabled), onClick },
      label,
    )
  },
}))

vi.mock('@renderer/features/session/attachments/drop-overlay', () => ({
  DropOverlay: (props: { shown: boolean; starting: boolean; agentName: string }) => {
    capturedDropOverlay = props
    return createElement('div', {
      'data-drop-overlay': '',
      'data-shown': String(props.shown),
    })
  },
}))

vi.mock('@renderer/features/session/composer/affect-styles', () => ({
  TrayStyles: () => null,
}))

vi.mock('@renderer/features/session/composer/resize-grip', () => ({
  ResizeGrip: () => null,
}))

vi.mock('@renderer/features/session/composer/prompt-chips', () => ({
  usePromptChips: () => ({
    chipContext: {},
    hidden: new Set(),
    overlays: null,
    keyDown: () => false,
  }),
}))

vi.mock('@renderer/features/session/composer/use-mention-list', () => ({
  useMentionList: () => ({ files: null, rows: [], noProject: true, used: false }),
}))

vi.mock('@renderer/features/session/composer/use-plugin-mentions', () => ({
  usePluginMentions: () => ({ groups: [], rows: [], starts: [], visible: false }),
}))

vi.mock('@renderer/features/session/composer/use-github-ref-picker', () => ({
  useGitHubRefPicker: () => ({ rows: [], loading: false, searching: false, error: null }),
}))

vi.mock('@renderer/features/session/composer/use-slash-commands', () => ({
  useSlashCommands: () => [],
}))

vi.mock('@renderer/features/session/composer/artifact-picker', () => ({
  ArtifactPickerPopover: () => null,
  AttachedArtifactChips: () => null,
}))

vi.mock('@renderer/features/session/composer/browser-annotation-chips', () => ({
  BrowserAnnotationChips: () => null,
}))

vi.mock('@renderer/features/session/composer/delegate-picker', () => ({
  DelegateAgentPickerPopover: () => null,
  DelegateRecipientChip: () => null,
}))

vi.mock('@renderer/features/session/attachments/text-dialog', () => ({
  TextDialog: () => null,
}))

vi.mock('@renderer/features/session/composer/attachment-tray', () => ({
  AttachmentTray: ({ draft }: { draft: string }) => {
    const items = useAttachmentsStore(selectDraft(draft))
    return createElement(
      'div',
      { 'data-attachment-tray': '' },
      items.map((item) =>
        createElement(
          'div',
          { key: item.key, 'data-attachment-item': item.name, 'data-status': item.status },
          createElement(
            'button',
            {
              type: 'button',
              'data-remove-attachment': item.key,
              onClick: () => removeAttachment(draft, item.key),
            },
            `remove:${item.name}`,
          ),
        ),
      ),
    )
  },
}))

vi.mock('@renderer/features/session/composer/host-chip', () => ({
  HostChip: () => null,
}))

vi.mock('./bot-avatar', () => ({
  BotAvatar: () => createElement('div', { 'data-bot-avatar': '' }),
}))

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentMark: () => createElement('span', { 'data-agent-mark': '' }),
}))

vi.mock('./agent-model-picker', () => ({
  AgentModelPicker: (props: unknown) => {
    agentPickerMock(props)
    return createElement('span', { 'data-agent-picker': '' })
  },
}))

import {
  draftAttachments,
  selectDraft,
  setDraftAttachments,
  useAttachmentsStore,
} from '@renderer/stores/attachments'
import { removeAttachment } from '@renderer/features/session/composer/attachments'
import { botDraftId, clearDraft } from '@renderer/features/session/composer/drafts'
import { buildBotFirstPromptContent } from './bot-first-prompt'
import { BotEmptyComposer } from './bot-workbench'

// Minimal DOM harness so React 19 createRoot interaction tests run directly in Vitest's node environment.
class FakeNodeBase {
  static ELEMENT_NODE = 1
  static TEXT_NODE = 3
  static COMMENT_NODE = 8
  static DOCUMENT_NODE = 9
}

class FakeElementBase extends FakeNodeBase {}
class FakeDocumentBase extends FakeNodeBase {}

class FakeDomNode extends FakeElementBase {
  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  nodeValue?: string
  childNodes: FakeDomNode[] = []
  parentNode: FakeDomNode | null = null
  ownerDocument: FakeDocument | null
  style: Record<string, unknown> = {
    setProperty(name: string, value: string) {
      this[name] = value
    },
    removeProperty(name: string) {
      delete this[name]
    },
  }
  dataset: Record<string, string> = {}
  attributes = new Map<string, string>()
  listeners = new Map<string, Set<(event: unknown) => void>>()
  value = ''
  disabled = false

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument | null) {
    super()
    this.nodeType = nodeType
    this.nodeName = nodeName
    if (nodeType === FakeNodeBase.ELEMENT_NODE) {
      this.tagName = nodeName.toUpperCase()
      this.namespaceURI = 'http://www.w3.org/1999/xhtml'
    }
    this.ownerDocument = ownerDocument
  }

  get textContent(): string {
    if (this.nodeType === FakeNodeBase.TEXT_NODE) return this.nodeValue ?? ''
    return this.childNodes.map((child) => child.textContent).join('')
  }

  set textContent(value: string) {
    this.childNodes = []
    if (value) this.appendChild(this.ownerDocument!.createTextNode(value))
  }

  appendChild(child: FakeDomNode): FakeDomNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  insertBefore(child: FakeDomNode, before: FakeDomNode | null): FakeDomNode {
    if (!before) return this.appendChild(child)
    if (child.parentNode) child.parentNode.removeChild(child)
    const idx = this.childNodes.indexOf(before)
    child.parentNode = this
    if (idx === -1) this.childNodes.push(child)
    else this.childNodes.splice(idx, 0, child)
    return child
  }

  removeChild(child: FakeDomNode): FakeDomNode {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) this.childNodes.splice(idx, 1)
    child.parentNode = null
    return child
  }

  setAttribute(name: string, value: string): void {
    const str = String(value)
    this.attributes.set(name, str)
    if (name === 'disabled') this.disabled = true
    if (name === 'value') this.value = str
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      this.dataset[key] = str
    }
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
    if (name === 'disabled') this.disabled = false
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  dispatchEvent(event: Record<string, unknown>): boolean {
    const type = String(event.type)
    const evt = {
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      target: this as FakeDomNode,
      currentTarget: this as FakeDomNode | FakeDocument,
      preventDefault() {
        this.defaultPrevented = true
      },
      stopPropagation() {},
      ...event,
    }
    let current: FakeDomNode | FakeDocument | null = evt.target
    while (current) {
      evt.currentTarget = current
      const listeners = current.listeners.get(type)
      if (listeners) {
        for (const listener of [...listeners]) listener(evt)
      }
      current =
        current instanceof FakeDomNode ? (current.parentNode ?? current.ownerDocument) : null
    }
    return !evt.defaultPrevented
  }
}

class FakeDocument extends FakeDocumentBase {
  nodeType = FakeNodeBase.DOCUMENT_NODE
  nodeName = '#document'
  documentElement: FakeDomNode
  head: FakeDomNode
  body: FakeDomNode
  defaultView: Record<string, unknown> | null = null
  activeElement: FakeDomNode | null = null
  listeners = new Map<string, Set<(event: unknown) => void>>()

  constructor() {
    super()
    this.documentElement = new FakeDomNode(FakeNodeBase.ELEMENT_NODE, 'html', this)
    this.head = new FakeDomNode(FakeNodeBase.ELEMENT_NODE, 'head', this)
    this.body = new FakeDomNode(FakeNodeBase.ELEMENT_NODE, 'body', this)
    this.documentElement.appendChild(this.head)
    this.documentElement.appendChild(this.body)
    this.activeElement = this.body
  }

  createElement(tag: string): FakeDomNode {
    return new FakeDomNode(FakeNodeBase.ELEMENT_NODE, tag, this)
  }

  createElementNS(_ns: string, tag: string): FakeDomNode {
    return new FakeDomNode(FakeNodeBase.ELEMENT_NODE, tag, this)
  }

  createTextNode(text: string): FakeDomNode {
    const node = new FakeDomNode(FakeNodeBase.TEXT_NODE, '#text', this)
    node.nodeValue = text
    return node
  }

  createComment(text: string): FakeDomNode {
    const node = new FakeDomNode(FakeNodeBase.COMMENT_NODE, '#comment', this)
    node.nodeValue = text
    return node
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }
}

function findNodes(root: FakeDomNode, predicate: (node: FakeDomNode) => boolean): FakeDomNode[] {
  const out: FakeDomNode[] = []
  const visit = (node: FakeDomNode) => {
    if (predicate(node)) out.push(node)
    for (const child of node.childNodes) visit(child)
  }
  visit(root)
  return out
}

function makeBot(overrides: Partial<BotView> = {}): BotView {
  return {
    id: 'bot-empty-1',
    name: 'Triage Bot',
    handle: 'triage',
    description: 'Triages bugs and screenshots',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'claude-code',
    model: null,
    effort: null,
    grants: [],
    authorizedHosts: [{ hostId: null, projectMode: 'all_projects', projects: [] }],
    unassignedTargetPolicy: 'ask',
    targetMode: 'local',
    targets: [],
    scope: { level: 'edit', web: true },
    limits: { ...DEFAULT_BOT_LIMITS },
    paused: false,
    mainSessionId: null,
    createdAt: 1,
    updatedAt: 1,
    roleMarkdown: '',
    status: 'idle',
    unread: false,
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 0,
    lastActivityAt: null,
    ...overrides,
  }
}

function makeAttachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: 'att-1',
    type: 'image',
    name: 'Image 1',
    uri: null,
    mimeType: 'image/png',
    size: 1024,
    sent: null,
    thumb: 'data:image/png;base64,AAAA',
    blob: null,
    ...overrides,
  }
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve()
  }
}

describe('buildBotFirstPromptContent (#3221)', () => {
  it('builds structured UserContent blocks for text, attachment-only, and overlong text messages', () => {
    const img = makeAttachment({ id: 'att-img', name: 'Image 1' })
    const log = makeAttachment({ id: 'att-log', type: 'file', name: 'build.log', thumb: null })

    // Attachment-only message leaves summary text empty while carrying the attachment ref.
    expect(
      buildBotFirstPromptContent({
        prompt: '   ',
        held: [
          {
            key: 'k1',
            name: img.name,
            kind: 'image',
            status: 'ready',
            attachment: img,
            thumb: img.thumb,
            size: img.size,
            pixels: { width: 100, height: 100 },
            scaled: null,
            error: null,
          },
        ],
        artifacts: [],
        mentions: [],
      }),
    ).toEqual({
      text: '',
      content: [{ type: 'ref', ref: { kind: 'attachment', attachment: img } }],
    })

    // Overlong prompt clamps RPC summary text to 4096 chars while preserving full text and attachments in content.
    const longPrompt = 'A'.repeat(5000)
    const built = buildBotFirstPromptContent({
      prompt: longPrompt,
      held: [
        {
          key: 'k2',
          name: log.name,
          kind: 'file',
          status: 'ready',
          attachment: log,
          thumb: null,
          size: log.size,
          pixels: null,
          scaled: null,
          error: null,
        },
      ],
      artifacts: [],
      mentions: [],
    })
    expect(built.text).toHaveLength(4096)
    expect(built.content).toEqual([
      { type: 'text', text: longPrompt },
      { type: 'ref', ref: { kind: 'attachment', attachment: log } },
    ])
  })
})

describe('BotEmptyComposer attachments, paste, drag-drop, and voice parity (#3221)', () => {
  let doc: FakeDocument
  let container: FakeDomNode
  let root: Root | null = null
  const bot = makeBot()
  const draft = botDraftId(bot.id)

  beforeEach(() => {
    localStorageMap.clear()
    clearDraft(draft)
    setDraftAttachments(draft, [])
    platformState.isWeb = false
    mockSendKey = 'enter'
    capturedEditorKeyDown = null
    capturedEditorPaste = null
    capturedEditorChange = null
    capturedEditorSetText = null
    capturedEditorDisabled = false
    capturedComposerProps = null
    capturedDropOverlay = null
    capturedSendDisabled = false
    capturedSendClick = undefined

    hostMock.mockReset()
    pickMock.mockReset()
    fromFilesMock.mockReset()
    fromClipboardMock.mockReset()
    toastMock.mockReset()
    openBotEditorMock.mockReset()
    openBotManageMock.mockReset()
    agentPickerMock.mockReset()
    prepareImageMock.mockReset()

    prepareImageMock.mockResolvedValue({
      bytes: new Uint8Array([137, 80, 78, 71]).buffer,
      mimeType: 'image/png',
      thumb: 'data:image/png;base64,iVBOR',
      width: 640,
      height: 480,
      scaled: null,
    })

    mockSendMain = vi.fn(async (botId: string) => ({
      sessionId: 'main-1',
      bot: makeBot({ id: botId, mainSessionId: 'main-1' }),
    }))

    doc = new FakeDocument()
    container = doc.createElement('div')
    doc.body.appendChild(container)
    const fakeWindow = {
      document: doc,
      navigator: { userAgent: 'vitest' },
      innerHeight: 800,
      Node: FakeNodeBase,
      Element: FakeElementBase,
      HTMLElement: FakeElementBase,
      SVGElement: FakeElementBase,
      Document: FakeDocumentBase,
      HTMLIFrameElement: FakeElementBase,
      ShadowRoot: FakeNodeBase,
      kettu: {
        get client() {
          return platformState.isWeb ? 'web' : 'desktop'
        },
        attachments: {
          pick: (...args: unknown[]) => pickMock(...args),
          fromFiles: (...args: unknown[]) => fromFilesMock(...args),
          fromClipboard: (...args: unknown[]) => fromClipboardMock(...args),
        },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    doc.defaultView = fakeWindow
    vi.stubGlobal('window', fakeWindow)
    vi.stubGlobal('document', doc)
    vi.stubGlobal('Node', FakeNodeBase)
    vi.stubGlobal('Element', FakeElementBase)
    vi.stubGlobal('HTMLElement', FakeElementBase)
    vi.stubGlobal('SVGElement', FakeElementBase)
    vi.stubGlobal('Document', FakeDocumentBase)
    vi.stubGlobal('HTMLIFrameElement', FakeElementBase)
    vi.stubGlobal('ShadowRoot', FakeNodeBase)
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })
    vi.stubGlobal('cancelAnimationFrame', () => {})
  })

  afterEach(() => {
    if (root) {
      flushSync(() => {
        root?.unmount()
      })
      root = null
    }
    clearDraft(draft)
    setDraftAttachments(draft, [])
  })

  function mount(overrideBot: BotView = bot) {
    root = createRoot(container as unknown as Element)
    flushSync(() => {
      root!.render(createElement(BotEmptyComposer, { bot: overrideBot }))
    })
  }

  it('pastes clipboard images, displays and removes attachment chips, and sends image-only first turn', async () => {
    const uploadedImage = makeAttachment({ id: 'att-paste-1', name: 'Image 1' })
    fromClipboardMock.mockReturnValue(null)
    hostMock.mockImplementation(async (method) => {
      if (method === 'attachments.add') return uploadedImage
      if (method === 'attachments.remove') return undefined
      return undefined
    })

    mount()
    expect(capturedSendDisabled).toBe(true)

    const png = new File([new Uint8Array([1, 2, 3])], 'clipboard.png', { type: 'image/png' })
    const prevented = vi.fn()
    const pasteEvent = {
      clipboardData: {
        files: [png],
        getData: () => '',
      },
      preventDefault: prevented,
    } as unknown as ClipboardEvent

    let handled = false
    flushSync(() => {
      handled = capturedEditorPaste!(pasteEvent)
    })
    expect(handled).toBe(true)
    expect(prevented).toHaveBeenCalledTimes(1)

    await flushMicrotasks()
    flushSync(() => {})

    expect(hostMock).toHaveBeenCalledWith(
      'attachments.add',
      expect.objectContaining({
        source: expect.objectContaining({ mimeType: 'image/png', name: 'Image 1' }),
      }),
    )
    expect(draftAttachments(draft)).toHaveLength(1)
    expect(draftAttachments(draft)[0]?.status).toBe('ready')
    expect(capturedSendDisabled).toBe(false)

    // Removing the pasted image cleans the draft and removes the host attachment record.
    const removeButtons = findNodes(
      container,
      (node) => node.getAttribute('data-remove-attachment') !== null,
    )
    expect(removeButtons).toHaveLength(1)
    flushSync(() => {
      removeButtons[0]!.dispatchEvent({ type: 'click' })
    })
    expect(draftAttachments(draft)).toHaveLength(0)
    expect(hostMock).toHaveBeenCalledWith('attachments.remove', { id: 'att-paste-1' })
    expect(capturedSendDisabled).toBe(true)

    // Paste again and submit without typing any text.
    flushSync(() => {
      capturedEditorPaste!(pasteEvent)
    })
    await flushMicrotasks()
    flushSync(() => {})
    expect(capturedSendDisabled).toBe(false)

    flushSync(() => {
      capturedSendClick?.()
    })
    await flushMicrotasks()

    expect(mockSendMain).toHaveBeenCalledWith(bot.id, '', {
      content: [{ type: 'ref', ref: { kind: 'attachment', attachment: uploadedImage } }],
    })
    expect(draftAttachments(draft)).toHaveLength(0)
  })

  it('exposes the standard file/folder/artifact entries in the + menu and picks files', async () => {
    const fileAttachment = makeAttachment({
      id: 'att-picked-1',
      type: 'file',
      name: 'error.log',
      uri: 'file:///tmp/error.log',
      mimeType: 'text/plain',
      size: 256,
      thumb: null,
    })
    pickMock.mockResolvedValue([{ grantId: 'grant-1', name: 'error.log', kind: 'file', size: 256 }])
    hostMock.mockImplementation(async (method) => {
      if (method === 'attachments.add') return fileAttachment
      return undefined
    })

    mount()
    const rowIds = (capturedComposerProps?.addSections ?? []).flatMap((section) =>
      section.rows.map((row) => row.id),
    )
    expect(rowIds).toContain('files')
    expect(rowIds).toContain('folder')
    expect(rowIds).toContain('artifact')
    expect(rowIds).toContain('mention')
    expect(rowIds).not.toContain('dispatch')

    // Pick files from the + menu.
    flushSync(() => {
      capturedComposerProps?.onAttach?.('files')
    })
    await flushMicrotasks()
    flushSync(() => {})

    expect(pickMock).toHaveBeenCalledWith('files', null)
    expect(hostMock).toHaveBeenCalledWith('attachments.add', {
      source: { grantId: 'grant-1' },
      thumb: null,
    })
    expect(draftAttachments(draft)[0]?.attachment).toEqual(fileAttachment)
  })

  it('shows DropOverlay on drag-enter, attaches dropped files, and sends text + attachments together', async () => {
    const droppedAttachment = makeAttachment({
      id: 'att-drop-1',
      type: 'file',
      name: 'notes.md',
      uri: 'file:///tmp/notes.md',
      mimeType: 'text/markdown',
      size: 128,
      thumb: null,
    })
    fromFilesMock.mockResolvedValue([
      { grantId: 'grant-drop-1', name: 'notes.md', kind: 'file', size: 128 },
    ])
    hostMock.mockImplementation(async (method) => {
      if (method === 'attachments.add') return droppedAttachment
      return undefined
    })

    mount()
    const dropRoot = findNodes(
      container,
      (node) => node.getAttribute('data-bot-empty-drop-zone') !== null,
    )[0]
    expect(dropRoot).toBeDefined()
    expect(capturedDropOverlay?.shown).toBe(false)

    // Dragging files over the empty state shows DropOverlay (dragenter runs at continuous priority in React 19).
    dropRoot!.dispatchEvent({
      type: 'dragenter',
      dataTransfer: { types: ['Files'], files: [] },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(capturedDropOverlay?.shown).toBe(true)

    const droppedFile = new File(['# Notes'], 'notes.md', { type: 'text/markdown' })
    flushSync(() => {
      dropRoot!.dispatchEvent({
        type: 'drop',
        dataTransfer: { types: ['Files'], files: [droppedFile] },
      })
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(capturedDropOverlay?.shown).toBe(false)

    await flushMicrotasks()
    flushSync(() => {})
    expect(draftAttachments(draft)[0]?.attachment).toEqual(droppedAttachment)

    // Type a message and press Enter to submit text + dropped file together.
    flushSync(() => {
      capturedEditorChange?.('Summarize this file')
    })
    const enterPrevented = vi.fn()
    flushSync(() => {
      capturedEditorKeyDown?.({
        key: 'Enter',
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        isComposing: false,
        keyCode: 13,
        preventDefault: enterPrevented,
      } as unknown as KeyboardEvent)
    })
    await flushMicrotasks()

    expect(enterPrevented).toHaveBeenCalledTimes(1)
    expect(mockSendMain).toHaveBeenCalledWith(bot.id, 'Summarize this file', {
      content: [
        { type: 'text', text: 'Summarize this file' },
        { type: 'ref', ref: { kind: 'attachment', attachment: droppedAttachment } },
      ],
    })
  })

  it('waits for adding attachments on Enter and restores draft + attachments if sendMain fails', async () => {
    let resolveAdd!: (attachment: Attachment) => void
    const pendingAdd = new Promise<Attachment>((resolve) => {
      resolveAdd = resolve
    })
    fromClipboardMock.mockReturnValue(null)
    hostMock.mockImplementation(async (method) => {
      if (method === 'attachments.add') return pendingAdd
      return undefined
    })
    mockSendMain.mockRejectedValueOnce(new Error('Host offline'))

    mount()
    const png = new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' })
    flushSync(() => {
      capturedEditorChange?.('Check this crash')
      capturedEditorPaste!({
        clipboardData: { files: [png], getData: () => '' },
        preventDefault: () => {},
      } as unknown as ClipboardEvent)
    })
    await flushMicrotasks()
    flushSync(() => {})

    // Attachment is still adding; pressing Enter arms auto-send rather than dropping the attachment.
    expect(draftAttachments(draft)[0]?.status).toBe('adding')
    flushSync(() => {
      capturedEditorKeyDown?.({
        key: 'Enter',
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        isComposing: false,
        keyCode: 13,
        preventDefault: () => {},
      } as unknown as KeyboardEvent)
    })
    expect(mockSendMain).not.toHaveBeenCalled()

    // Once upload finishes, armed Enter sends and failure restores text + attachment.
    const readyAttachment = makeAttachment({ id: 'att-armed-1', name: 'Image 1' })
    resolveAdd(readyAttachment)
    await flushMicrotasks(12)
    flushSync(() => {})

    expect(mockSendMain).toHaveBeenCalledTimes(1)
    expect(toastMock).toHaveBeenCalledWith('Host offline', undefined, { tone: 'warning' })
    expect(draftAttachments(draft)).toHaveLength(1)
    expect(draftAttachments(draft)[0]?.attachment).toEqual(readyAttachment)
  })

  it('keeps voice parity with regular Composer/NewSessionView and respects paused state', () => {
    mount(makeBot({ paused: true }))

    // Desktop & Web Composer and NewSessionView both set voice={false} (affectUI voice is demo-only)
    // while wiring full localized voice/recording labels for ChatComposer parity.
    expect(capturedComposerProps?.voice).toBe(false)
    expect(capturedComposerProps?.labels?.voiceInput).toBe('controls.voiceInput')
    expect(capturedComposerProps?.labels?.discardRecording).toBe('controls.discardRecording')
    expect(capturedComposerProps?.labels?.useRecording).toBe('controls.useRecording')

    expect(capturedEditorDisabled).toBe(true)
    const rows = (capturedComposerProps?.addSections ?? []).flatMap((section) => section.rows)
    expect(rows.find((row) => row.id === 'files')?.disabled).toBe(true)
    expect(capturedEditorSetText).not.toBeNull()
  })

  it('hides desktop-only folder option on Web, uploads dropped files as bytes, and fills starter prompts', async () => {
    platformState.isWeb = true
    const webAttachment = makeAttachment({
      id: 'att-web-1',
      type: 'file',
      name: 'report.txt',
      mimeType: 'text/plain',
      size: 11,
      thumb: null,
    })
    fromFilesMock.mockResolvedValue([null])
    hostMock.mockImplementation(async (method) => {
      if (method === 'attachments.add') return webAttachment
      return undefined
    })

    mount()
    const rowIds = (capturedComposerProps?.addSections ?? []).flatMap((section) =>
      section.rows.map((row) => row.id),
    )
    expect(rowIds).toContain('files')
    expect(rowIds).not.toContain('folder')

    const dropRoot = findNodes(
      container,
      (node) => node.getAttribute('data-bot-empty-drop-zone') !== null,
    )[0]!
    const webFile = new File(['hello world'], 'report.txt', { type: 'text/plain' })
    flushSync(() => {
      dropRoot.dispatchEvent({
        type: 'drop',
        dataTransfer: { types: ['Files'], files: [webFile] },
      })
    })
    await flushMicrotasks(12)
    flushSync(() => {})

    expect(hostMock).toHaveBeenCalledWith(
      'attachments.add',
      expect.objectContaining({
        source: expect.objectContaining({ mimeType: 'text/plain', name: 'report.txt' }),
      }),
    )
    expect(draftAttachments(draft)[0]?.attachment).toEqual(webAttachment)

    // Clicking a starter chip inserts text into the composer and enables sending alongside attachments.
    const starterButton = findNodes(
      container,
      (node) => node.tagName === 'BUTTON' && node.textContent.includes('workbench.starter1'),
    )[0]
    expect(starterButton).toBeDefined()
    flushSync(() => {
      starterButton!.dispatchEvent({ type: 'click' })
    })
    flushSync(() => {
      capturedSendClick?.()
    })
    await flushMicrotasks()

    expect(mockSendMain).toHaveBeenCalledWith(bot.id, 'workbench.starter1', {
      content: [
        { type: 'text', text: 'workbench.starter1' },
        { type: 'ref', ref: { kind: 'attachment', attachment: webAttachment } },
      ],
    })
  })

  it('shows compact grant metadata, omits empty fallback boilerplate, routes the grants link and picks the model in place', () => {
    mount(
      makeBot({
        description: '   ',
        model: 'opus-4.5',
        grants: [
          { kind: 'project', hostId: null, path: '/repo/a', level: 'read' },
          { kind: 'project', hostId: null, path: '/repo/b', level: 'commands' },
        ],
      }),
    )

    expect(container.textContent).not.toContain('workbench.emptyBody')
    expect(container.textContent).toContain('workbench.authorizedProjectCount:{"count":2}')
    expect(container.textContent).toContain(
      'workbench.maxGrantLevel:{"level":"grants.levels.commands"}',
    )

    const grantsBtn = findNodes(
      container,
      (node) => node.tagName === 'BUTTON' && node.getAttribute('class') === 'kbw-hero__meta-link',
    )[0]
    expect(grantsBtn).toBeDefined()
    flushSync(() => {
      grantsBtn!.dispatchEvent({ type: 'click' })
    })
    expect(openBotManageMock).toHaveBeenCalledWith(bot.id, 'resources')

    expect(agentPickerMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        value: { agentId: 'claude-code', model: 'opus-4.5', effort: null },
      }),
    )
    expect(openBotManageMock).not.toHaveBeenCalledWith(bot.id, 'advanced')
  })

  it('shows immediate TurnDots and first-message starting feedback while sendMain is pending and restores composer on error (#3736)', async () => {
    let rejectSend!: (error: Error) => void
    mockSendMain.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectSend = reject
        }),
    )

    mount()
    flushSync(() => {
      capturedEditorChange?.('Audit the release checklist')
    })
    flushSync(() => {
      capturedSendClick?.()
    })

    // Immediately switches out of the empty welcome screen into the pending first-message view
    // with Kettu's 3x3 TurnDots and a disabled starting composer (blocking duplicate sends).
    const startingView = findNodes(
      container,
      (node) => node.getAttribute('data-bot-starting-main') !== null,
    )
    expect(startingView).toHaveLength(1)
    expect(container.textContent).toContain('Audit the release checklist')
    const turnDots = findNodes(container, (node) => node.getAttribute('data-turn-dots') !== null)
    expect(turnDots.length).toBeGreaterThanOrEqual(2)
    expect(
      findNodes(container, (node) => node.getAttribute('data-chat-composer') !== null),
    ).toEqual([])
    expect(mockSendMain).toHaveBeenCalledTimes(1)

    // If sendMain fails, the pending view clears cleanly back to the editable composer with toast + draft restored.
    rejectSend(new Error('Agent timed out'))
    await flushMicrotasks(8)
    flushSync(() => {})

    expect(
      findNodes(container, (node) => node.getAttribute('data-bot-starting-main') !== null),
    ).toEqual([])
    expect(
      findNodes(container, (node) => node.getAttribute('data-chat-composer') !== null),
    ).toHaveLength(1)
    expect(toastMock).toHaveBeenCalledWith('Agent timed out', undefined, { tone: 'warning' })
  })
})
