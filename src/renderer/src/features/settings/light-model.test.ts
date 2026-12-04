import { act, createElement, type ChangeEvent, type KeyboardEvent, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import type { AgentOptions, AgentStatus, LightAgent } from '@shared/agent-host'
import enSession from '@shared/locales/en/session.json'
import enSettings from '@shared/locales/en/settings.json'
import zhSession from '@shared/locales/zh-CN/session.json'
import zhSettings from '@shared/locales/zh-CN/settings.json'
import { DEFAULT_SETTINGS, type SettingsFile, type SettingsPatch } from '@shared/settings'
import { CATALOG } from '@shared/settings-catalog'
import type { AgentId } from '@shared/thread'

vi.hoisted(() => {
  if (typeof globalThis.window === 'undefined') {
    Object.assign(globalThis, {
      window: {
        kettu: { platform: 'darwin' },
        addEventListener() {},
        removeEventListener() {},
      },
    })
  }
})

const radioGroupHandlers: Array<(value: string) => void> = []

vi.mock('@renderer/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-dropdown-menu': '' }, children),
  DropdownMenuTrigger: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) =>
    createElement('button', { type: 'button', ...rest }, children),
  DropdownMenuContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-dropdown-content': '' }, children),
  DropdownMenuGroup: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-dropdown-group': '' }, children),
  DropdownMenuLabel: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-dropdown-label': '' }, children),
  DropdownMenuItem: ({ children, disabled }: { children?: ReactNode; disabled?: boolean }) =>
    createElement(
      'div',
      { 'data-dropdown-item': '', 'data-disabled': String(!!disabled) },
      children,
    ),
  DropdownMenuRadioGroup: ({
    children,
    value,
    onValueChange,
  }: {
    children?: ReactNode
    value?: string
    onValueChange?: (value: string) => void
  }) => {
    const index = radioGroupHandlers.length
    if (onValueChange) radioGroupHandlers.push(onValueChange)
    return createElement(
      'div',
      {
        'data-dropdown-radio-group': value ?? '',
        'data-radio-handler-index': onValueChange ? String(index) : '',
      },
      children,
    )
  },
  DropdownMenuRadioItem: ({ children, value }: { children?: ReactNode; value?: string }) =>
    createElement('div', { 'data-dropdown-radio-item': value ?? '' }, children),
  DropdownMenuSeparator: () => createElement('hr', { 'data-dropdown-separator': '' }),
  DropdownMenuSub: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-dropdown-sub': '' }, children),
  DropdownMenuSubTrigger: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-dropdown-sub-trigger': '' }, children),
  DropdownMenuSubContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-dropdown-sub-content': '' }, children),
}))

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentMark: ({ agent }: { agent: string }) => createElement('span', { 'data-agent-mark': agent }),
}))

import { i18n } from '@renderer/lib/i18n'
import { useAgentOptionsStore } from '@renderer/stores/agent-options'
import { createAgentsStore } from '@renderer/stores/agents'
import { HostScopeContext, LOCAL_SCOPE, type HostScope } from '@renderer/stores/host-scope'
import type { SettingsStore } from '@renderer/stores/settings'
import { matches, type RowDef } from './model'
import {
  LightModelChoice,
  SessionTitleConstraintsField,
  ThinkingTranslationModelChoice,
} from './sections'

interface FakeNode {
  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  nodeValue?: string
  childNodes: FakeNode[]
  parentNode: FakeNode | null
  ownerDocument: FakeDocument | null
  style: Record<string, string>
  dataset: Record<string, string>
  attributes: Map<string, string>
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  getAttribute(name: string): string | null
  hasAttribute(name: string): boolean
  appendChild(child: FakeNode): FakeNode
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode
  removeChild(child: FakeNode): FakeNode
  addEventListener(): void
  removeEventListener(): void
  readonly firstChild: FakeNode | null
  readonly lastChild: FakeNode | null
  textContent: string
  [key: string]: unknown
}

interface FakeDocument {
  nodeType: number
  nodeName: string
  documentElement: FakeNode
  head: FakeNode
  body: FakeNode
  defaultView: FakeWindow
  createElement(tag: string): FakeNode
  createElementNS(ns: string, tag: string): FakeNode
  createTextNode(text: string): FakeNode
  createComment(text: string): FakeNode
  querySelector(): FakeNode | null
  querySelectorAll(): FakeNode[]
  addEventListener(): void
  removeEventListener(): void
}

interface FakeWindow {
  document: FakeDocument
  navigator: { userAgent: string }
  HTMLElement: typeof FakeElementBase
  SVGElement: typeof FakeElementBase
  Element: typeof FakeElementBase
  Node: typeof FakeNodeBase
  Document: typeof FakeDocumentBase
  HTMLIFrameElement: typeof FakeElementBase
  matchMedia(query: string): { matches: boolean }
  setTimeout: typeof globalThis.setTimeout
  clearTimeout: typeof globalThis.clearTimeout
  addEventListener(): void
  removeEventListener(): void
}

class FakeNodeBase {
  static ELEMENT_NODE = 1
  static TEXT_NODE = 3
  static COMMENT_NODE = 8
  static DOCUMENT_NODE = 9
}

class FakeElementBase extends FakeNodeBase {}
class FakeDocumentBase extends FakeNodeBase {}

class FakeDomNode extends FakeElementBase implements FakeNode {
  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  nodeValue?: string
  childNodes: FakeNode[] = []
  parentNode: FakeNode | null = null
  ownerDocument: FakeDocument | null
  style: Record<string, string> = {}
  dataset: Record<string, string> = {}
  attributes = new Map<string, string>();
  [key: string]: unknown

  constructor(name: string, nodeType: number, owner: FakeDocument | null) {
    super()
    this.nodeType = nodeType
    this.nodeName = nodeType === 1 ? name.toUpperCase() : name
    this.tagName = nodeType === 1 ? name.toUpperCase() : undefined
    this.namespaceURI = nodeType === 1 ? 'http://www.w3.org/1999/xhtml' : undefined
    this.nodeValue = nodeType === 3 || nodeType === 8 ? '' : undefined
    this.ownerDocument = owner
  }

  setAttribute(attr: string, value: string): void {
    this.attributes.set(attr, String(value))
  }

  removeAttribute(attr: string): void {
    this.attributes.delete(attr)
  }

  getAttribute(attr: string): string | null {
    return this.attributes.get(attr) ?? null
  }

  getAttributeNames(): string[] {
    return [...this.attributes.keys()]
  }

  hasAttribute(attr: string): boolean {
    return this.attributes.has(attr)
  }

  appendChild(child: FakeNode): FakeNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    const idx = ref ? this.childNodes.indexOf(ref) : -1
    if (idx < 0) this.childNodes.push(child)
    else this.childNodes.splice(idx, 0, child)
    return child
  }

  removeChild(child: FakeNode): FakeNode {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) this.childNodes.splice(idx, 1)
    child.parentNode = null
    return child
  }

  addEventListener(): void {}
  removeEventListener(): void {}

  getRootNode(): FakeDocument | FakeNode {
    return this.ownerDocument ?? this
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? ''
    if (this.tagName === 'STYLE') return ''
    return this.childNodes.map((child) => child.textContent).join('')
  }

  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes = []
    if (value !== '' && this.ownerDocument) {
      const text = this.ownerDocument.createTextNode(String(value))
      text.parentNode = this
      this.childNodes.push(text)
    }
  }
}

function createFakeDom(): { window: FakeWindow; document: FakeDocument } {
  const makeNode = (name: string, nodeType: number, owner: FakeDocument | null): FakeNode =>
    new FakeDomNode(name, nodeType, owner)
  const doc: FakeDocument = {
    nodeType: 9,
    nodeName: '#document',
    documentElement: null as unknown as FakeNode,
    head: null as unknown as FakeNode,
    body: null as unknown as FakeNode,
    defaultView: null as unknown as FakeWindow,
    createElement(tag: string) {
      return makeNode(tag, 1, doc)
    },
    createElementNS(ns: string, tag: string) {
      const node = makeNode(tag, 1, doc)
      node.namespaceURI = ns
      return node
    },
    createTextNode(text: string) {
      const node = makeNode('#text', 3, doc)
      node.nodeValue = String(text)
      return node
    },
    createComment(text: string) {
      const node = makeNode('#comment', 8, doc)
      node.nodeValue = String(text)
      return node
    },
    querySelector() {
      return null
    },
    querySelectorAll() {
      return []
    },
    addEventListener() {},
    removeEventListener() {},
  }
  const html = makeNode('html', 1, doc)
  const head = makeNode('head', 1, doc)
  const body = makeNode('body', 1, doc)
  html.appendChild(head)
  html.appendChild(body)
  doc.documentElement = html
  doc.head = head
  doc.body = body
  const win: FakeWindow = {
    document: doc,
    navigator: { userAgent: 'node' },
    HTMLElement: FakeElementBase,
    SVGElement: FakeElementBase,
    Element: FakeElementBase,
    Node: FakeNodeBase,
    Document: FakeDocumentBase,
    HTMLIFrameElement: FakeElementBase,
    matchMedia: () => ({ matches: false }),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener() {},
    removeEventListener() {},
  }
  doc.defaultView = win
  return { window: win, document: doc }
}

function findAll(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const matches: FakeNode[] = []
  const walk = (node: FakeNode): void => {
    if (predicate(node)) matches.push(node)
    for (const child of node.childNodes) walk(child)
  }
  walk(root)
  return matches
}

function findByAttr(root: FakeNode, attr: string): FakeNode | undefined {
  return findAll(root, (node) => node.hasAttribute(attr))[0]
}

function reactPropsOf(node: FakeNode): Record<string, unknown> {
  const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'))
  return (key ? (node[key] as Record<string, unknown>) : {}) ?? {}
}

async function flushEffects(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function makeAgent(id: AgentId, name: string, overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id,
    name,
    harnessId: id as AgentStatus['harnessId'],
    harnessName: name,
    isDefault: true,
    registered: true,
    hidden: false,
    apiKey: null,
    state: 'ready',
    version: null,
    package: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: false,
    account: null,
    limits: [],
    detail: null,
    installUrl: null,
    progress: [],
    launchCommand: id,
    binaryOverride: null,
    binaryCommand: null,
    update: null,
    updateCheckedAt: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: null,
    configDir: null,
    kettuServer: { runs: true, active: true },
    capabilities: {
      loadSession: false,
      listSessions: false,
      resumeSession: false,
      closeSession: false,
      deleteSession: false,
      forkSession: false,
      forkAtMessage: false,
      steering: false,
      reports: false,
      context: false,
      liveContext: false,
      account: false,
      mcpHttp: null,
      prompt: null,
    },
    ...overrides,
  }
}

function makeScope(
  statuses: AgentStatus[],
  lightAgents: () => Promise<{ agents: LightAgent[] }>,
  settingsOverrides?: {
    general?: Partial<SettingsFile['general']>
  },
): HostScope & { updateSpy: ReturnType<typeof vi.fn<(patch: SettingsPatch) => Promise<void>>> } {
  const request = vi.fn((method: string) => {
    if (method === 'agents.lightAgents') return lightAgents()
    return Promise.reject(new Error(`Unexpected host request: ${method}`))
  }) as unknown as HostScope['request']
  const useScopedAgentsStore = createAgentsStore(request)
  useScopedAgentsStore.getState().setAll(statuses)
  const settings: SettingsFile = structuredClone(DEFAULT_SETTINGS)
  if (settingsOverrides?.general) {
    Object.assign(settings.general, settingsOverrides.general)
  }
  const updateSpy = vi.fn<(patch: SettingsPatch) => Promise<void>>(async () => {})
  const useScopedSettingsStore = create<SettingsStore>()(() => ({
    settings,
    loaded: true,
    update: updateSpy,
  }))
  return {
    ...LOCAL_SCOPE,
    request,
    useAgentsStore: useScopedAgentsStore,
    useSettingsStore: useScopedSettingsStore,
    updateSpy,
  }
}

describe('general.lightModel search keywords and bilingual copy (#3470)', () => {
  const lightModelRow: RowDef = {
    id: 'light-model',
    setting: 'general.light-model',
    render: () => null,
  }

  afterEach(async () => {
    await i18n.changeLanguage('en')
  })

  it('finds general.lightModel for English thought translation queries', async () => {
    await i18n.changeLanguage('en')
    for (const query of [
      'thought translation',
      'thinking translation',
      'translate',
      'thought',
      'thinking',
      'reasoning',
    ]) {
      expect(matches(lightModelRow, query), `en query "${query}"`).toBe(true)
    }
    expect(enSettings.general.lightModel.description).toContain('thinking translations')
    expect(enSession.thoughtTranslation.translatedBy).toContain('{{agent}}')
  })

  it('finds general.lightModel for Simplified Chinese thought translation queries', async () => {
    await i18n.changeLanguage('zh-CN')
    for (const query of ['思考翻译', '思考 翻译', '翻译', '思考', '推理', '译文', 'translate']) {
      expect(matches(lightModelRow, query), `zh-CN query "${query}"`).toBe(true)
    }
    expect(zhSettings.general.lightModel.description).toContain('思考翻译')
    expect(zhSession.thoughtTranslation.translatedBy).toContain('{{agent}}')
  })
})

describe('LightModelChoice hidden-agents note (#3468)', () => {
  const savedWindow = globalThis.window
  const savedDocument = globalThis.document
  const savedGlobals = {
    HTMLElement: globalThis.HTMLElement,
    HTMLButtonElement: globalThis.HTMLButtonElement,
    SVGElement: globalThis.SVGElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    Document: globalThis.Document,
  }
  let container: FakeNode
  let root: Root | null = null

  beforeEach(async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    await i18n.changeLanguage('en')
    const dom = createFakeDom()
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.document,
      HTMLElement: FakeElementBase,
      HTMLButtonElement: FakeElementBase,
      SVGElement: FakeElementBase,
      Element: FakeElementBase,
      Node: FakeNodeBase,
      Document: FakeDocumentBase,
    })
    container = dom.document.createElement('div')
    dom.document.body.appendChild(container)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount()
      })
      root = null
    }
    await i18n.changeLanguage('en')
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT
    Object.assign(globalThis, {
      window: savedWindow,
      document: savedDocument,
      ...savedGlobals,
    })
  })

  it('explains why filtered enabled agents are hidden in English and Simplified Chinese', async () => {
    const scope = makeScope(
      [
        makeAgent('claude-code', 'Claude Code'),
        makeAgent('antigravity', 'Google Antigravity'),
        makeAgent('omp', 'OMP'),
        // Disabled, uninstalled, unregistered, hidden and fake agents should not be listed as hidden.
        makeAgent('codex', 'Codex', { disabled: true }),
        makeAgent('gemini', 'Gemini CLI', { state: 'not-installed' }),
        makeAgent('cursor', 'Cursor', { registered: false }),
        makeAgent('opencode', 'OpenCode', { hidden: true }),
        makeAgent('fake-agent', 'Fake agent'),
      ],
      () => Promise.resolve({ agents: [{ agentId: 'claude-code', name: 'Claude Code' }] }),
    )

    await act(async () => {
      root!.render(
        createElement(
          HostScopeContext.Provider,
          { value: scope },
          createElement(LightModelChoice, { label: 'Model for lightweight tasks' }),
        ),
      )
    })
    await flushEffects()

    const enNote = findByAttr(container, 'data-light-model-hidden-note')
    expect(enNote).toBeDefined()
    expect(enNote!.textContent).toContain(enSettings.general.lightModel.hiddenAgentsNote)
    expect(enNote!.textContent).toContain('Not shown: Google Antigravity, OMP')
    expect(enNote!.textContent).not.toContain('Codex')
    expect(enNote!.textContent).not.toContain('Gemini CLI')
    expect(enNote!.textContent).not.toContain('Cursor')
    expect(enNote!.textContent).not.toContain('OpenCode')
    expect(enNote!.textContent).not.toContain('Fake agent')

    await act(async () => {
      await i18n.changeLanguage('zh-CN')
      root!.render(
        createElement(
          HostScopeContext.Provider,
          { value: scope },
          createElement(LightModelChoice, { label: '轻量任务的模型' }),
        ),
      )
    })

    const zhNote = findByAttr(container, 'data-light-model-hidden-note')
    expect(zhNote).toBeDefined()
    expect(zhNote!.textContent).toContain(zhSettings.general.lightModel.hiddenAgentsNote)
    expect(zhNote!.textContent).toContain('未显示：Google Antigravity、OMP')
  })

  it('keeps the pinned group visible with the explanation when every enabled agent is filtered out', async () => {
    const scope = makeScope([makeAgent('antigravity', 'Google Antigravity')], () =>
      Promise.resolve({ agents: [] }),
    )

    await act(async () => {
      root!.render(
        createElement(
          HostScopeContext.Provider,
          { value: scope },
          createElement(LightModelChoice, { label: 'Model for lightweight tasks' }),
        ),
      )
    })
    await flushEffects()

    expect(findByAttr(container, 'data-dropdown-label')?.textContent).toBe(
      enSettings.general.lightModel.pinned,
    )
    const note = findByAttr(container, 'data-light-model-hidden-note')
    expect(note).toBeDefined()
    expect(note!.textContent).toContain('Not shown: Google Antigravity')
  })

  it('omits the hidden-agents note when all enabled agents are eligible or loading fails', async () => {
    const allEligible = makeScope(
      [makeAgent('claude-code', 'Claude Code'), makeAgent('codex', 'Codex')],
      () =>
        Promise.resolve({
          agents: [
            { agentId: 'claude-code', name: 'Claude Code' },
            { agentId: 'codex', name: 'Codex' },
          ],
        }),
    )

    await act(async () => {
      root!.render(
        createElement(
          HostScopeContext.Provider,
          { value: allEligible },
          createElement(LightModelChoice, { label: 'Model for lightweight tasks' }),
        ),
      )
    })
    await flushEffects()
    expect(findByAttr(container, 'data-light-model-hidden-note')).toBeUndefined()

    const failed = makeScope([makeAgent('antigravity', 'Google Antigravity')], () =>
      Promise.reject(new Error('host offline')),
    )

    await act(async () => {
      root!.render(
        createElement(
          HostScopeContext.Provider,
          { value: failed },
          createElement(LightModelChoice, { label: 'Model for lightweight tasks' }),
        ),
      )
    })
    await flushEffects()
    expect(findByAttr(container, 'data-light-model-hidden-note')).toBeUndefined()
  })
})

describe('general.thinkingTranslationModel catalog, search keywords, and selector (#3485)', () => {
  const thinkingModelRow: RowDef = {
    id: 'thinking-translation-model',
    setting: 'general.thinking-translation-model',
    render: () => null,
  }
  const savedWindow = globalThis.window
  const savedDocument = globalThis.document
  const savedGlobals = {
    HTMLElement: globalThis.HTMLElement,
    HTMLButtonElement: globalThis.HTMLButtonElement,
    SVGElement: globalThis.SVGElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    Document: globalThis.Document,
  }
  let container: FakeNode
  let root: Root | null = null

  beforeEach(async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    await i18n.changeLanguage('en')
    useAgentOptionsStore.setState({ byId: {}, hosts: {}, firstReads: {} })
    const dom = createFakeDom()
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.document,
      HTMLElement: FakeElementBase,
      HTMLButtonElement: FakeElementBase,
      SVGElement: FakeElementBase,
      Element: FakeElementBase,
      Node: FakeNodeBase,
      Document: FakeDocumentBase,
    })
    container = dom.document.createElement('div')
    dom.document.body.appendChild(container)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount()
      })
      root = null
    }
    useAgentOptionsStore.setState({ byId: {}, hosts: {}, firstReads: {} })
    await i18n.changeLanguage('en')
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT
    Object.assign(globalThis, {
      window: savedWindow,
      document: savedDocument,
      ...savedGlobals,
    })
  })

  it('registers in settings-catalog and matches English and Simplified Chinese search queries', async () => {
    expect(CATALOG['general.thinking-translation-model']).toEqual({
      section: 'agents',
      row: 'thinking-translation-model',
      group: 'agents.groups.sessions',
      name: 'general.thinkingTranslationModel.name',
      description: 'general.thinkingTranslationModel.description',
      keywords: 'general.thinkingTranslationModel.keywords',
      part: 'host',
      kind: 'info',
    })

    await i18n.changeLanguage('en')
    for (const query of ['thinking translation model', 'thought', 'reasoning', 'dedicated']) {
      expect(matches(thinkingModelRow, query), `en query "${query}"`).toBe(true)
    }

    await i18n.changeLanguage('zh-CN')
    for (const query of ['思考翻译模型', '思考 翻译', '推理', '专用模型', '译文']) {
      expect(matches(thinkingModelRow, query), `zh-CN query "${query}"`).toBe(true)
    }
  })

  it('defaults to Follow lightweight model, allows picking a dedicated model or reverting, and explains hidden agents', async () => {
    const codexOptions: AgentOptions = {
      agentId: 'codex',
      config: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'gpt-5.5',
          choices: [
            { value: 'gpt-5.5', name: 'GPT-5.5' },
            { value: 'gpt-5.5-mini', name: 'GPT-5.5 mini' },
          ],
        },
      ],
      levels: {},
      remembered: {},
      observedAt: 1,
    }
    useAgentOptionsStore.setState({ byId: { codex: codexOptions } })

    const scope = makeScope(
      [makeAgent('codex', 'Codex'), makeAgent('antigravity', 'Google Antigravity')],
      () => Promise.resolve({ agents: [{ agentId: 'codex', name: 'Codex' }] }),
    )

    await act(async () => {
      root!.render(
        createElement(
          HostScopeContext.Provider,
          { value: scope },
          createElement(ThinkingTranslationModelChoice, { label: 'Thinking translation model' }),
        ),
      )
    })
    await flushEffects()

    const trigger = findAll(container, (node) => node.tagName === 'BUTTON')[0]!
    expect(trigger.textContent).toContain(enSettings.general.thinkingTranslationModel.follow)
    expect(trigger.hasAttribute('disabled')).toBe(false)
    expect(findByAttr(container, 'data-light-model-hidden-note')?.textContent).toContain(
      'Not shown: Google Antigravity',
    )

    // Pick a dedicated model through the submenu radio group.
    const groups = findAll(container, (node) => node.hasAttribute('data-dropdown-radio-group'))
    const submenuGroup = groups[1]!
    const submenuHandler =
      radioGroupHandlers[Number(submenuGroup.getAttribute('data-radio-handler-index'))]
    await act(async () => {
      submenuHandler?.('codex\0gpt-5.5-mini')
    })
    expect(scope.updateSpy).toHaveBeenCalledWith({
      general: {
        thinkingTranslationModel: { mode: 'pinned', agentId: 'codex', model: 'gpt-5.5-mini' },
      },
    })

    // Render pinned value and verify switching back to follow.
    const pinnedScope = makeScope(
      [makeAgent('codex', 'Codex')],
      () => Promise.resolve({ agents: [{ agentId: 'codex', name: 'Codex' }] }),
      {
        general: {
          thinkingTranslationModel: { mode: 'pinned', agentId: 'codex', model: 'gpt-5.5-mini' },
        },
      },
    )
    await act(async () => {
      root!.render(
        createElement(
          HostScopeContext.Provider,
          { value: pinnedScope },
          createElement(ThinkingTranslationModelChoice, { label: 'Thinking translation model' }),
        ),
      )
    })
    await flushEffects()

    const pinnedTrigger = findAll(container, (node) => node.tagName === 'BUTTON')[0]!
    expect(pinnedTrigger.textContent).toContain('Codex · GPT-5.5 mini')

    const followGroup = findAll(container, (node) =>
      node.hasAttribute('data-dropdown-radio-group'),
    )[0]!
    const followHandler =
      radioGroupHandlers[Number(followGroup.getAttribute('data-radio-handler-index'))]
    await act(async () => {
      followHandler?.('follow')
    })
    expect(pinnedScope.updateSpy).toHaveBeenCalledWith({
      general: { thinkingTranslationModel: { mode: 'follow' } },
    })
  })

  it('surfaces fallback warnings when an overridden agent or model is unavailable and honors disabled state', async () => {
    const missingAgentScope = makeScope(
      [makeAgent('claude-code', 'Claude Code')],
      () => Promise.resolve({ agents: [{ agentId: 'claude-code', name: 'Claude Code' }] }),
      {
        general: {
          thinkingTranslationModel: { mode: 'pinned', agentId: 'codex', model: 'gpt-5.5-mini' },
        },
      },
    )
    await act(async () => {
      root!.render(
        createElement(
          HostScopeContext.Provider,
          { value: missingAgentScope },
          createElement(ThinkingTranslationModelChoice, { label: 'Thinking translation model' }),
        ),
      )
    })
    await flushEffects()
    expect(container.textContent).toContain('falls back to the lightweight task model')

    // Agent is present, but the pinned model is gone from its cached choices.
    await act(async () => {
      useAgentOptionsStore.setState({
        byId: {
          codex: {
            agentId: 'codex',
            config: [
              {
                id: 'model',
                name: 'Model',
                category: 'model',
                type: 'select',
                value: 'gpt-5.5',
                choices: [{ value: 'gpt-5.5', name: 'GPT-5.5' }],
              },
            ],
            levels: {},
            remembered: {},
            observedAt: 1,
          },
        },
      })
    })
    const missingModelScope = makeScope(
      [makeAgent('codex', 'Codex')],
      () => Promise.resolve({ agents: [{ agentId: 'codex', name: 'Codex' }] }),
      {
        general: {
          thinkingTranslationModel: { mode: 'pinned', agentId: 'codex', model: 'retired-mini' },
        },
      },
    )
    await act(async () => {
      root!.render(
        createElement(
          HostScopeContext.Provider,
          { value: missingModelScope },
          createElement(ThinkingTranslationModelChoice, {
            label: 'Thinking translation model',
            disabled: true,
          }),
        ),
      )
    })
    await flushEffects()
    expect(container.textContent).toContain('retired-mini is unavailable on Codex')
    const disabledTrigger = findAll(container, (node) => node.tagName === 'BUTTON')[0]!
    expect(disabledTrigger.hasAttribute('disabled')).toBe(true)
  })
})

describe('general.localizeUpstreamTitles catalog and search keywords (#3630)', () => {
  const localizeRow: RowDef = {
    id: 'localize-upstream-titles',
    setting: 'general.localize-upstream-titles',
    render: () => null,
  }

  afterEach(async () => {
    await i18n.changeLanguage('en')
  })

  it('registers in settings-catalog and matches English and Simplified Chinese search queries', async () => {
    expect(CATALOG['general.localize-upstream-titles']).toMatchObject({
      section: 'agents',
      row: 'localize-upstream-titles',
      group: 'agents.groups.sessions',
      name: 'general.localizeUpstreamTitles.name',
      description: 'general.localizeUpstreamTitles.description',
      keywords: 'general.localizeUpstreamTitles.keywords',
      part: 'host',
      access: 'change',
      kind: 'switch',
    })

    await i18n.changeLanguage('en')
    for (const query of [
      'Auto-localize upstream English titles',
      'upstream',
      'Antigravity',
      'OpenCode',
    ]) {
      expect(matches(localizeRow, query), `en query "${query}"`).toBe(true)
    }

    await i18n.changeLanguage('zh-CN')
    for (const query of ['自动本地化上游英文标题', '本地化 标题', '上游 英文', 'Antigravity']) {
      expect(matches(localizeRow, query), `zh-CN query "${query}"`).toBe(true)
    }
  })
})

describe('general.sessionTitleConstraints catalog, search, and field interaction (#3815)', () => {
  const constraintsRow: RowDef = {
    id: 'session-title-constraints',
    setting: 'general.session-title-constraints',
    layout: 'block',
    render: () => null,
  }
  const savedWindow = globalThis.window
  const savedDocument = globalThis.document
  const savedGlobals = {
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLButtonElement: globalThis.HTMLButtonElement,
    SVGElement: globalThis.SVGElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    Document: globalThis.Document,
  }
  let container: FakeNode
  let root: Root | null = null

  beforeEach(async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    await i18n.changeLanguage('en')
    const dom = createFakeDom()
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.document,
      HTMLElement: FakeElementBase,
      HTMLInputElement: FakeElementBase,
      HTMLButtonElement: FakeElementBase,
      SVGElement: FakeElementBase,
      Element: FakeElementBase,
      Node: FakeNodeBase,
      Document: FakeDocumentBase,
    })
    container = dom.document.createElement('div')
    dom.document.body.appendChild(container)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount()
      })
      root = null
    }
    await i18n.changeLanguage('en')
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT
    Object.assign(globalThis, {
      window: savedWindow,
      document: savedDocument,
      ...savedGlobals,
    })
  })

  it('registers in settings-catalog and matches English and Simplified Chinese search queries', async () => {
    expect(CATALOG['general.session-title-constraints']).toMatchObject({
      section: 'agents',
      row: 'session-title-constraints',
      group: 'agents.groups.sessions',
      name: 'general.sessionTitleConstraints.name',
      description: 'general.sessionTitleConstraints.description',
      keywords: 'general.sessionTitleConstraints.keywords',
      part: 'host',
      access: 'change',
      kind: 'text',
      chars: 500,
    })

    await i18n.changeLanguage('en')
    for (const query of [
      'Session title naming constraints',
      'title prompt',
      'constraint',
      'light model',
    ]) {
      expect(matches(constraintsRow, query), `en query "${query}"`).toBe(true)
    }

    await i18n.changeLanguage('zh-CN')
    for (const query of ['会话标题命名约束', '提示词 约束', '命名 风格', '轻量模型']) {
      expect(matches(constraintsRow, query), `zh-CN query "${query}"`).toBe(true)
    }
  })

  it('renders native full-width input, commits normalized constraints on Enter/blur, guards IME, and cancels on Escape', async () => {
    const patches: SettingsPatch[] = []
    const scope = makeScope([], () => Promise.resolve({ agents: [] }))
    const useScopedSettingsStore = scope.useSettingsStore
    scope.updateSpy.mockImplementation(async (patch) => {
      patches.push(patch)
      if (patch.general) {
        useScopedSettingsStore.setState((state) => ({
          ...state,
          settings: {
            ...state.settings,
            general: { ...state.settings.general, ...patch.general },
          },
        }))
      }
    })

    await i18n.changeLanguage('zh-CN')
    await act(async () => {
      root!.render(
        createElement(
          HostScopeContext.Provider,
          { value: scope },
          createElement(SessionTitleConstraintsField, {
            text: createElement('span', null, zhSettings.general.sessionTitleConstraints.name),
            label: zhSettings.general.sessionTitleConstraints.name,
          }),
        ),
      )
    })

    const getInput = () => findAll(container, (node) => node.tagName === 'INPUT')[0]!
    expect(getInput().getAttribute('class')).toContain('ui-sg-input k-input k-input--full')
    expect(getInput().getAttribute('placeholder')).toBe(
      '始终使用简体中文，12 字以内，保留英文技术词',
    )
    expect(reactPropsOf(getInput()).maxLength).toBe(500)

    // Focus, type with extra whitespace/newline, and guard IME Enter before committing.
    const blur = vi.fn(() => {
      ;(reactPropsOf(getInput()).onBlur as () => void)()
    })
    await act(async () => {
      ;(reactPropsOf(getInput()).onFocus as () => void)()
      ;(reactPropsOf(getInput()).onChange as (e: ChangeEvent<HTMLInputElement>) => void)({
        target: { value: '  始终使用简体中文，\n12 字以内，保留英文技术词  ' },
      } as ChangeEvent<HTMLInputElement>)
    })

    // IME composition Enter (isComposing or keyCode 229) must not blur or save.
    await act(async () => {
      ;(reactPropsOf(getInput()).onKeyDown as (e: KeyboardEvent<HTMLInputElement>) => void)({
        key: 'Enter',
        keyCode: 229,
        nativeEvent: { isComposing: true },
        currentTarget: { blur },
      } as unknown as KeyboardEvent<HTMLInputElement>)
    })
    expect(blur).not.toHaveBeenCalled()
    expect(patches).toEqual([])

    // Normal Enter blurs and commits the normalized single-line constraint.
    await act(async () => {
      ;(reactPropsOf(getInput()).onKeyDown as (e: KeyboardEvent<HTMLInputElement>) => void)({
        key: 'Enter',
        keyCode: 13,
        nativeEvent: { isComposing: false },
        currentTarget: { blur },
      } as unknown as KeyboardEvent<HTMLInputElement>)
    })
    expect(blur).toHaveBeenCalledTimes(1)
    expect(patches).toEqual([
      {
        general: {
          sessionTitleConstraints: '始终使用简体中文， 12 字以内，保留英文技术词',
        },
      },
    ])

    // Escape discards draft edits even when blur fires synchronously.
    const stopPropagation = vi.fn()
    await act(async () => {
      ;(reactPropsOf(getInput()).onFocus as () => void)()
      ;(reactPropsOf(getInput()).onChange as (e: ChangeEvent<HTMLInputElement>) => void)({
        target: { value: 'unsaved draft' },
      } as ChangeEvent<HTMLInputElement>)
    })
    await act(async () => {
      ;(reactPropsOf(getInput()).onKeyDown as (e: KeyboardEvent<HTMLInputElement>) => void)({
        key: 'Escape',
        keyCode: 27,
        nativeEvent: { isComposing: false },
        stopPropagation,
        currentTarget: { blur },
      } as unknown as KeyboardEvent<HTMLInputElement>)
    })
    expect(stopPropagation).toHaveBeenCalledTimes(1)
    expect(patches).toHaveLength(1)
    expect(reactPropsOf(getInput()).value).toBe('始终使用简体中文， 12 字以内，保留英文技术词')

    // Clearing the field saves an empty string to restore default prompts.
    await act(async () => {
      ;(reactPropsOf(getInput()).onFocus as () => void)()
      ;(reactPropsOf(getInput()).onChange as (e: ChangeEvent<HTMLInputElement>) => void)({
        target: { value: '   ' },
      } as ChangeEvent<HTMLInputElement>)
    })
    await act(async () => {
      ;(reactPropsOf(getInput()).onBlur as () => void)()
    })
    expect(patches.at(-1)).toEqual({ general: { sessionTitleConstraints: '' } })
    expect(reactPropsOf(getInput()).value).toBe('')
  })
})
