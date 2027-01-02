// Drives a session's page over the DevTools protocol, on the debugger that BrowserViews attaches
// to every page for its dialogs. The page's snapshot is its accessibility tree; every action is a
// real input event, so a framework that listens for one behaves as it would for the user.

import { AsyncLocalStorage } from 'node:async_hooks'
import path from 'node:path'
import {
  pageSizeOf,
  siteOf,
  type BrowserCallResult,
  type BrowserToolName,
  type BrowserUploadFileInfo,
  type PageSize,
} from '@shared/browser'
import {
  ControlWait,
  isControlStep,
  type ControlWaitOptions,
  type SurfaceControls,
} from '@shared/control'
import { keepsTree } from './accessibility-tree'
import { originOf } from './origins'
import { isNeverOpened } from './policy'
import { asCdpTarget, isCdpTarget, type CdpTarget, type CdpTargetLike } from './transport'

/** The outline an agent reads, before its "... N more lines" marker. */
export const MAX_SNAPSHOT_LINES = 2_000
/** The longest text snippet a single outline line carries before an ellipsis. */
export const MAX_TEXT_LENGTH = 1_000
/** How long the network stays quiet before a page counts as settled. */
export const QUIET_MS = 500
/** The longest a page is waited for after an action. */
export const SETTLE_MAX_MS = 5_000
/** A full-page screenshot stops at this height. */
export const MAX_PAGE_HEIGHT = 8_000
/** A screenshot's longer side, in pixels. */
export const MAX_SHOT_SIDE = 2_000
/** JPEG quality (0-100) for `browser_take_screenshot` captures. */
export const SCREENSHOT_JPEG_QUALITY = 85
export const MAX_CONSOLE = 200
export const MAX_REQUESTS = 300
/** The longest JSON value browser_evaluate returns. */
export const MAX_VALUE_BYTES = 64 * 1024
/** Bounded execution timeout for standard tools in main (below agent-host's 10 s). */
export const ACTION_CALL_TIMEOUT_MS = 9_000
/** Bounded execution timeout for screenshot calls so recovery completes before agent-host times out. */
export const SCREENSHOT_CALL_TIMEOUT_MS = 8_500
/** Bounded execution timeout for navigation and tab tools in main (below agent-host's 30 s). */
export const NAVIGATION_CALL_TIMEOUT_MS = 29_000
/** Extra margin above browser_wait_for's own duration for snapshot capture and cleanup. */
export const WAIT_CALL_EXTRA_MS = 4_000

const POLL_MS = 50

/** A refused call, with the code an agent reads and text that says what to do. */
export class ToolFailure extends Error {
  constructor(
    readonly code:
      | 'user_has_control'
      | 'stopped'
      | 'not_allowed'
      | 'stale_ref'
      | 'timeout'
      | 'navigation_failed'
      | 'no_page'
      | 'invalid'
      | 'unavailable',
    message: string,
  ) {
    super(message)
    this.name = 'ToolFailure'
  }
}

/** What a navigation ended as. */
export interface LoadOutcome {
  url: string
  title: string | null
}

export interface BrowserCdpDeps {
  /** The agent's tab in the session's browser, which its calls act on; null when none is open. */
  tab(sessionId: string): string | null
  /** A tab's CDP target (Electron WebContents or external CdpTarget), or null when unavailable. */
  tabContents(tabId: string): CdpTargetLike | null
  /** Loads a URL in the agent's tab, making a tab when the browser has none. */
  load(sessionId: string, url: string, options?: { keepOpen?: boolean }): Promise<LoadOutcome>
  back(sessionId: string): Promise<LoadOutcome>
  reload(sessionId: string): Promise<LoadOutcome>
  /** `browser_tabs`: lists, opens, selects or closes the session's tabs. */
  tabs(sessionId: string, args: Record<string, unknown>): Promise<BrowserCallResult>
  /** `browser_resize`: the size a tab's page keeps from then on, as it took it. */
  resize(tabId: string, size: PageSize): Promise<PageSize>
  /** Who uses each session's page; a call waits there while the user holds it. */
  controls: SurfaceControls
  /** The scale a tab's page draws at in its view, once the page has its latest size. */
  pointScale?(tabId: string): Promise<number>
  /** Undoes the user's pinch zoom of a tab's page; null when there is nothing to wait for. */
  unpinch?(tabId: string): Promise<void> | null
  /** Runs a screenshot of a tab's page, which the pane goes on showing as it was meanwhile. */
  steady?<T>(
    tabId: string,
    capture: () => Promise<T>,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T>
  /** The agent acts on the page, at a point for a click or a field, for its pointer and light. */
  acted?(sessionId: string, at: { x: number; y: number } | null, click: boolean): void
  /** Prepares the target tab after acquiring control (e.g. reattaching external debugger). */
  prepareTab?(sessionId: string, tool: BrowserToolName): Promise<void>
  /**
   * Verifies that the active tab's current URL/origin is allowed for `sessionId` (used for
   * external desktop browsers to reject disallowed schemes and enforce `strictOrigins`).
   */
  verifyOrigin?(
    sessionId: string,
    tool: BrowserToolName,
    phase: 'before' | 'after',
    approvedOrigin?: string | null,
  ): Promise<string | null>
  /** 通知外部覆盖层开关输入护盾通行门，确保智能体自身的 CDP Input 事件不受锁屏护盾阻挡。 */
  setInjecting?(tabId: string, active: boolean): Promise<void>
  log(level: 'warn' | 'error', message: string): void
}

/** 已通过主进程审批校验的本地上传文件与锁定源站，供 `BrowserCdp` 执行注入前做二次防漂移核验。 */
export interface BrowserCdpUploadContext {
  files: BrowserUploadFileInfo[]
  approvedOrigin: string
  /** Re-verifies approved file fingerprints right before injecting files into the page. */
  verifyFiles?: () => Promise<void>
}

/** Optional coordination hooks for a single `BrowserCdp.call` execution. */
export interface BrowserCdpCallOptions {
  /** Overrides the default bounded execution timeout for this call; `null` disables it. */
  timeoutMs?: number | null
  /** Whether the call is already paused waiting on the user (for example, an origin prompt). */
  isWaiting?: () => boolean
  /** Subscribes to user-wait state changes so execution timeouts pause while the user decides. */
  onWaitChange?: (listener: (waiting: boolean) => void) => () => void
  /** `browser_upload_file` 审批通过后传入的规范化文件清单与锁定 origin。 */
  upload?: BrowserCdpUploadContext
}

interface CallContext {
  sessionId: string
  tool: BrowserToolName
  /** Tab pinned for this call only so a popup opened mid-action takes over only in afterAction. */
  tabId: string | null
  /** Wait options for SurfaceControls gating during this call. */
  wait: ControlWaitOptions
  /** Aborted when this call times out or the underlying page fails/closes. */
  controller: AbortController
  /** Terminal failure recorded when this call is aborted. */
  abortedWith: ToolFailure | null
  /** `browser_upload_file` 审批通过后的校验上下文。 */
  upload?: BrowserCdpUploadContext
  /** Whether the call is paused waiting on the user (for example, an origin approval prompt). */
  isWaiting?: () => boolean
  /** Origin verified during this call so same-origin `'after'` checks avoid duplicate prompts. */
  verifiedOrigin?: string | null
}

/** Bounded main-process execution timeout for a browser tool call; null for user-driven ask calls. */
export function callTimeoutFor(
  tool: BrowserToolName,
  args: Record<string, unknown>,
): number | null {
  if (tool === 'browser_ask_user') return null
  if (tool === 'browser_take_screenshot') return SCREENSHOT_CALL_TIMEOUT_MS
  if (
    tool === 'browser_navigate' ||
    tool === 'browser_navigate_back' ||
    tool === 'browser_reload' ||
    tool === 'browser_tabs'
  ) {
    return NAVIGATION_CALL_TIMEOUT_MS
  }
  if (tool === 'browser_wait_for') {
    const raw = args.time === undefined ? 30 : Number(args.time)
    const seconds = Number.isFinite(raw) && raw >= 0 && raw <= 30 ? raw : 30
    return Math.round(seconds * 1000) + WAIT_CALL_EXTRA_MS
  }
  return ACTION_CALL_TIMEOUT_MS
}

interface ConsoleMessage {
  level: string
  text: string
  url: string
  line: number
  /** The page's document it was logged under, so `since_navigation` can leave earlier ones out. */
  nav: number
}

interface NetworkRequest {
  id: string
  method: string
  url: string
  status: number | null
  type: string
  size: number | null
  nav: number
  loaderId: string | null
  frameId: string | null
  /** True once a main-frame commit claimed this pre-commit request for its navigation. */
  claimed: boolean
}

interface Snapshot {
  /** The document it was taken from; a ref from another one is stale. */
  nav: number
  refs: Map<string, number>
  /** The accessibility node behind each backend id, for the covered-centre message. */
  outline: string
  url: string
  title: string
}

interface PageState {
  nav: number
  loading: boolean
  inFlight: Set<string>
  console: ConsoleMessage[]
  requests: NetworkRequest[]
  snapshot: Snapshot | null
  dialogs: string[]
  notices: string[]
  /** Input events injected right now; the page reports them as it reports the user's. */
  injecting: number
  /** The HTTP status of the main document, as the network saw it. */
  status: number | null
  frameId: string | null
  /** Committed main-frame loader ids mapped to the navigation generation they belonged to. */
  committedLoaders: Map<string, number>
}

// Accessibility node, as Accessibility.getFullAXTree reports it.
export interface AXNode {
  nodeId: string
  ignored?: boolean
  role?: { value?: string }
  name?: { value?: string }
  description?: { value?: string }
  value?: { value?: unknown }
  properties?: { name: string; value?: { value?: unknown } }[]
  childIds?: string[]
  backendDOMNodeId?: number
  parentId?: string
}

export interface Outline {
  lines: string[]
  /** `eN` to the node's backend id, in the order the page holds them. */
  refs: Map<string, number>
  /** Lines left out beyond the cap. */
  more: number
}

const ROLE_NAMES: Record<string, string> = {
  RootWebArea: 'page',
  StaticText: 'text',
  TextField: 'textbox',
  SearchBox: 'searchbox',
  CheckBox: 'checkbox',
  RadioButton: 'radio',
  ComboBox: 'combobox',
  ListBox: 'listbox',
  ListBoxOption: 'option',
  MenuListPopup: 'menu',
  MenuItem: 'menuitem',
  MenuBar: 'menubar',
  Menu: 'menu',
  ToggleButton: 'button',
  DisclosureTriangle: 'button',
  PopUpButton: 'button',
  Slider: 'slider',
  SpinButton: 'spinbutton',
  ProgressIndicator: 'progressbar',
  Image: 'image',
  Iframe: 'iframe',
  Heading: 'heading',
  Paragraph: 'paragraph',
  ListItem: 'listitem',
  UnorderedList: 'list',
  OrderedList: 'list',
  DescriptionList: 'list',
  Term: 'term',
  Description: 'definition',
  Link: 'link',
}

const ACTIONABLE = new Set([
  'link',
  'button',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'treeitem',
  'textfield',
])

// Wrappers that add nothing an agent needs when they hold a single child.
const TRANSPARENT = new Set(['', 'none', 'presentation', 'generic', 'ignored'])

// Wrapper and inline text-formatting roles that carry no meaning without text or children.
const PRUNE_WHEN_EMPTY = new Set([
  ...TRANSPARENT,
  'paragraph',
  'strong',
  'emphasis',
  'code',
  'pre',
  'blockquote',
  'mark',
  'deletion',
  'insertion',
  'subscript',
  'superscript',
  'time',
  'labeltext',
])

// Roles whose accessible name comes from descendant text, so matching StaticText repeats them.
const NAMED_FROM_CONTENTS = new Set([
  'button',
  'link',
  'heading',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'menulistoption',
  'treeitem',
  'checkbox',
  'radio',
  'switch',
  'cell',
  'gridcell',
  'columnheader',
  'rowheader',
  'listmarker',
  'tooltip',
  'labeltext',
])

// Roles that hold other elements, so their line ends in a colon.
const CONTAINERS = new Set([
  'page',
  'banner',
  'main',
  'navigation',
  'region',
  'form',
  'list',
  'menu',
  'menubar',
  'tablist',
  'tree',
  'row',
  'rowgroup',
  'table',
  'listbox',
  'combobox',
  'grid',
  'group',
  'toolbar',
  'dialog',
  'alertdialog',
  'iframe',
])

const STATES: Record<string, string> = {
  checked: 'checked',
  expanded: 'expanded',
  selected: 'selected',
  pressed: 'pressed',
  level: 'level',
  invalid: 'invalid',
  haspopup: 'popup',
  readonly: 'readonly',
  multiselectable: 'multiselectable',
}

function roleOf(node: AXNode): string {
  const role = node.role?.value ?? ''
  return ROLE_NAMES[role] ?? role.toLowerCase()
}

function clean(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function truncate(text: string, max = MAX_TEXT_LENGTH): string {
  if (text.length <= max) return text
  const chars = [...text]
  if (chars.length <= max) return text
  return `${chars
    .slice(0, max - 1)
    .join('')
    .trimEnd()}…`
}

function quoted(text: string): string {
  return `"${clean(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

type OutlineItem =
  | { kind: 'text'; text: string }
  | {
      kind: 'element'
      role: string
      label: string
      suffix: string
      backendDOMNodeId?: number
      children: OutlineItem[]
    }

type CollectedItem =
  | { kind: 'space' }
  | { kind: 'text'; raw: string; mergeable: boolean }
  | Extract<OutlineItem, { kind: 'element' }>

function isCoveredText(covered: readonly string[], text: string): boolean {
  if (covered.length === 0) return false
  const needle = text.toLowerCase()
  return covered.some((entry) => entry.includes(needle))
}

function childCoveredFor(
  role: string,
  name: string,
  rawValue: unknown,
  inherited: readonly string[],
): readonly string[] {
  if (role === 'iframe') return []
  if (role === 'textbox' || role === 'searchbox') {
    const covered: string[] = []
    if (name !== '') covered.push(name.toLowerCase())
    if (typeof rawValue === 'string') {
      const cleaned = clean(rawValue)
      if (cleaned !== '') covered.push(cleaned.toLowerCase())
    }
    return covered
  }
  if (NAMED_FROM_CONTENTS.has(role) && name !== '') {
    return [name.toLowerCase()]
  }
  return inherited
}

function nodeSuffix(props: ReadonlyMap<string, unknown>, rawValue: unknown, role: string): string {
  let suffix = ''
  for (const [prop, label] of Object.entries(STATES)) {
    const value = props.get(prop)
    if (value === undefined || value === false || value === 'false') continue
    if (prop === 'level') suffix += ` [level=${String(value)}]`
    else if (value === true || value === 'true') suffix += ` [${label}]`
    else suffix += ` [${label}=${String(value)}]`
  }
  if (props.get('disabled') === true) suffix += ' [disabled]'
  if (
    typeof rawValue === 'string' &&
    rawValue !== '' &&
    (role === 'textbox' || role === 'searchbox' || role === 'combobox')
  ) {
    suffix += ` [value=${quoted(rawValue.slice(0, 80))}]`
  }
  return suffix
}

function mergeCollected(items: readonly CollectedItem[]): OutlineItem[] {
  const out: OutlineItem[] = []
  let pending = ''
  const flush = (): void => {
    const text = clean(pending)
    pending = ''
    if (text !== '') out.push({ kind: 'text', text })
  }
  for (const item of items) {
    if (item.kind === 'space') {
      if (pending !== '') pending += ' '
      continue
    }
    if (item.kind === 'text' && item.mergeable) {
      pending += item.raw
      continue
    }
    flush()
    if (item.kind === 'text') {
      const text = clean(item.raw)
      if (text !== '') out.push({ kind: 'text', text })
    } else {
      out.push(item)
    }
  }
  flush()
  return out
}

/** The outline of a page's accessibility tree, with a ref on every element an agent can act on. */
export function buildOutline(nodes: readonly AXNode[]): Outline {
  const byId = new Map<string, AXNode>()
  for (const node of nodes) byId.set(node.nodeId, node)
  const roots = nodes.filter((node) => node.parentId === undefined || !byId.has(node.parentId))
  const refs = new Map<string, number>()
  const lines: string[] = []
  const seen = new Set<string>()

  const collect = (node: AXNode, covered: readonly string[]): CollectedItem[] => {
    if (seen.has(node.nodeId)) return []
    seen.add(node.nodeId)
    const rawRole = node.role?.value ?? ''
    // InlineTextBox splits a StaticText by visual line breaks and always repeats its text.
    if (rawRole === 'InlineTextBox') return []
    if (rawRole === 'LineBreak') return [{ kind: 'space' }]
    const children = (node.childIds ?? [])
      .map((id) => byId.get(id))
      .filter((child): child is AXNode => !!child)
    const role = roleOf(node)
    if (node.ignored) {
      return children.flatMap((child) => collect(child, covered))
    }
    // The page itself heads the outline, which outlineText writes.
    if (role === 'page' && rawRole === 'RootWebArea') {
      return children.flatMap((child) => collect(child, covered))
    }
    const rawName = node.name?.value ?? ''
    const name = clean(rawName)
    if (rawRole === 'StaticText') {
      if (name === '') return [{ kind: 'space' }]
      if (isCoveredText(covered, name)) return []
      return [{ kind: 'text', raw: rawName, mergeable: true }]
    }
    const description = clean(node.description?.value ?? '')
    const label = name !== '' ? name : description
    const props = new Map((node.properties ?? []).map((p) => [p.name, p.value?.value]))
    const rawValue = props.get('valuetext') ?? node.value?.value
    const suffix = nodeSuffix(props, rawValue, role)
    const actionable = ACTIONABLE.has(role)
    const hasMetadata = label !== '' || suffix !== '' || actionable
    const childCovered = childCoveredFor(role, name, rawValue, covered)
    const emittedChildren = mergeCollected(
      children.flatMap((child) => collect(child, childCovered)),
    )

    if (!hasMetadata && emittedChildren.length === 0 && PRUNE_WHEN_EMPTY.has(role)) {
      return []
    }
    if (!hasMetadata && TRANSPARENT.has(role) && emittedChildren.length === 1) {
      const only = emittedChildren[0]!
      // Keep unwrapped text from distinct generic containers separate rather than fusing words.
      if (only.kind === 'text') return [{ kind: 'text', raw: only.text, mergeable: false }]
      return [only]
    }
    if (
      label === '' &&
      !actionable &&
      !CONTAINERS.has(role) &&
      emittedChildren.length === 1 &&
      emittedChildren[0]!.kind === 'text'
    ) {
      return [
        {
          kind: 'element',
          role,
          label: emittedChildren[0]!.text,
          suffix,
          backendDOMNodeId: node.backendDOMNodeId,
          children: [],
        },
      ]
    }
    return [
      {
        kind: 'element',
        role,
        label,
        suffix,
        backendDOMNodeId: node.backendDOMNodeId,
        children: emittedChildren,
      },
    ]
  }

  const render = (items: readonly OutlineItem[], depth: number): void => {
    const indent = '  '.repeat(depth)
    for (const item of items) {
      if (item.kind === 'text') {
        lines.push(`${indent}- text ${quoted(truncate(item.text))}`)
        continue
      }
      let line = `${indent}- ${item.role}`
      if (item.label !== '') line += ` ${quoted(truncate(item.label))}`
      line += item.suffix
      if (ACTIONABLE.has(item.role) && item.backendDOMNodeId !== undefined) {
        const ref = `e${refs.size + 1}`
        refs.set(ref, item.backendDOMNodeId)
        line += ` [ref=${ref}]`
      }
      if (CONTAINERS.has(item.role) && item.children.length > 0) line += ':'
      lines.push(line)
      render(item.children, depth + 1)
    }
  }

  render(mergeCollected(roots.flatMap((root) => collect(root, []))), 0)

  const more = Math.max(0, lines.length - MAX_SNAPSHOT_LINES)
  return { lines: more > 0 ? lines.slice(0, MAX_SNAPSHOT_LINES) : lines, refs, more }
}

/** The text an agent reads for a snapshot: the page's title and address, then the outline. */
export function outlineText(page: { title: string | null; url: string }, outline: Outline): string {
  const head = `- Page: ${clean(page.title ?? '') || 'Untitled'} (${page.url || 'about:blank'})`
  const lines = [head, ...outline.lines]
  if (outline.more > 0) lines.push(`… ${outline.more} more lines`)
  return lines.join('\n')
}

/** Whether a page has settled: nothing loading, nothing in flight, and a quiet network. */
export function hasSettled(
  state: { loading: boolean; inFlight: number; idleSince: number | null },
  now: number,
  quietMs = QUIET_MS,
): boolean {
  if (state.loading || state.inFlight > 0) return false
  return state.idleSince !== null && now - state.idleSince >= quietMs
}

export interface KeyStroke {
  key: string
  code: string
  windowsVirtualKeyCode: number
  text?: string
  modifiers: number
}

const MODIFIERS: Record<string, number> = {
  alt: 1,
  option: 1,
  control: 2,
  ctrl: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  super: 4,
  shift: 8,
}

const NAMED: Record<string, { code: string; vk: number; text?: string }> = {
  enter: { code: 'Enter', vk: 13, text: '\r' },
  return: { code: 'Enter', vk: 13, text: '\r' },
  tab: { code: 'Tab', vk: 9, text: '\t' },
  escape: { code: 'Escape', vk: 27 },
  esc: { code: 'Escape', vk: 27 },
  backspace: { code: 'Backspace', vk: 8 },
  delete: { code: 'Delete', vk: 46 },
  arrowup: { code: 'ArrowUp', vk: 38 },
  arrowdown: { code: 'ArrowDown', vk: 40 },
  arrowleft: { code: 'ArrowLeft', vk: 37 },
  arrowright: { code: 'ArrowRight', vk: 39 },
  up: { code: 'ArrowUp', vk: 38 },
  down: { code: 'ArrowDown', vk: 40 },
  left: { code: 'ArrowLeft', vk: 37 },
  right: { code: 'ArrowRight', vk: 39 },
  home: { code: 'Home', vk: 36 },
  end: { code: 'End', vk: 35 },
  pageup: { code: 'PageUp', vk: 33 },
  pagedown: { code: 'PageDown', vk: 34 },
  space: { code: 'Space', vk: 32, text: ' ' },
}

const PUNCTUATION: Record<string, string> = {
  '`': 'Backquote',
  '-': 'Minus',
  '=': 'Equal',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  '\\': 'Backslash',
  ';': 'Semicolon',
  "'": 'Quote',
  ',': 'Comma',
  '.': 'Period',
  '/': 'Slash',
}

/**
 * A key name or a combination such as `Control+A`, `Shift+Enter` or `Meta+ArrowLeft`, as Chromium's
 * input event takes it. A key that is not one of these is refused, so a typo cannot type text.
 */
export function parseKey(input: string): KeyStroke {
  const parts = input.split('+')
  const last = parts.pop() ?? ''
  let modifiers = 0
  for (const raw of parts) {
    const modifier = MODIFIERS[raw.trim().toLowerCase()]
    if (modifier === undefined) throw new ToolFailure('invalid', `Unknown modifier "${raw}".`)
    modifiers |= modifier
  }
  const key = last.trim()
  if (key === '') throw new ToolFailure('invalid', 'The key is empty.')
  const named = NAMED[key.toLowerCase()]
  if (named) {
    return {
      key: named.code === 'Space' ? ' ' : named.code,
      code: named.code,
      windowsVirtualKeyCode: named.vk,
      // A control key sends no text; Enter and Tab do, so the page acts on them.
      ...(named.text !== undefined && (modifiers & 2) === 0 ? { text: named.text } : {}),
      modifiers,
    }
  }
  if (/^f([1-9]|1[0-2])$/i.test(key)) {
    const n = Number(key.slice(1))
    return { key: `F${n}`, code: `F${n}`, windowsVirtualKeyCode: 111 + n, modifiers }
  }
  if ([...key].length === 1) {
    const char = key
    const upper = char.toUpperCase()
    const code = /[a-z]/i.test(char)
      ? `Key${upper}`
      : /[0-9]/.test(char)
        ? `Digit${char}`
        : PUNCTUATION[char]
    if (!code) throw new ToolFailure('invalid', `Unknown key "${input}".`)
    const shift = (modifiers & 8) !== 0
    const typed = shift && /[a-z]/i.test(char) ? upper : char
    const vk = /[a-z]/i.test(char)
      ? upper.charCodeAt(0)
      : /[0-9]/.test(char)
        ? char.charCodeAt(0)
        : 0
    return {
      key: typed,
      code,
      windowsVirtualKeyCode: vk,
      ...((modifiers & (2 | 4)) === 0 ? { text: typed } : {}),
      modifiers,
    }
  }
  throw new ToolFailure('invalid', `Unknown key "${input}". Use a key name or a combination.`)
}

/**
 * A navigation an agent asked for: an http(s) address or the empty document. Whether its origin
 * may open is main's to decide, which asks the user for one they have not allowed yet.
 */
export function checkAgentNavigation(url: string): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new ToolFailure('invalid', `"${url}" is not an absolute URL.`)
  }
  if (parsed.href === 'about:blank') return parsed.href
  if (isNeverOpened(parsed)) {
    throw new ToolFailure('not_allowed', `${parsed.protocol} pages never open in Kettu.`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ToolFailure('not_allowed', `${parsed.protocol} pages never open in Kettu.`)
  }
  return parsed.href
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

function failure(error: unknown): ToolFailure {
  if (error instanceof ToolFailure) return error
  if (error instanceof ControlWait) return waitFailure(error)
  return new ToolFailure('invalid', (error as Error)?.message ?? String(error))
}

/** What a call that waited on the user says when it returns without acting. */
export function waitFailure(wait: ControlWait): ToolFailure {
  switch (wait.reason) {
    case 'held':
      return new ToolFailure(
        'user_has_control',
        'The user still has control of the browser; call again to keep waiting.',
      )
    case 'asking':
      return new ToolFailure(
        'user_has_control',
        'The user is still doing the step you asked for in the browser; call browser_ask_user again to keep waiting.',
      )
    case 'stopped':
      return new ToolFailure('stopped', 'The user stopped.')
    case 'gone':
      return new ToolFailure(
        'no_page',
        'The browser tab or panel was closed, so control ended. Open a page again with browser_navigate if you still need it.',
      )
  }
}

export class BrowserCdp {
  private readonly pages = new Map<string, PageState>()
  /** Each session's calls in flight, by the function that aborts one at once. */
  private readonly running = new Map<string, Set<(failure: ToolFailure) => void>>()
  /** Per-call execution context so a timed-out or concurrent call can never pin another call's tab. */
  private readonly context = new AsyncLocalStorage<CallContext>()

  /** Unsubscribes CDP event listeners for watched tabs when forgotten. */
  private readonly unwatch = new Map<string, () => void>()

  constructor(private readonly deps: BrowserCdpDeps) {}

  /** A tab's debugger starts handing its events here; the debugger stays attached as it was. */
  watch(tabId: string, source: CdpTargetLike): void {
    if (this.pages.has(tabId)) return
    const target = asCdpTarget(source)
    const page: PageState = {
      nav: 0,
      loading: false,
      inFlight: new Set(),
      console: [],
      requests: [],
      snapshot: null,
      dialogs: [],
      notices: [],
      injecting: 0,
      status: null,
      frameId: null,
      committedLoaders: new Map(),
    }
    this.pages.set(tabId, page)
    this.enableDomains(page, source)
    const off = target.onMessage((method, params) => {
      this.event(page, method, params)
    })
    this.unwatch.set(tabId, off)
  }

  /**
   * Re-enables CDP domains on a tab whose debugger was detached and reattached after a stalled
   * command. Electron preserves existing `message` listeners across detach/attach, so no listener
   * is added again.
   */
  reattached(tabId: string, source: CdpTargetLike): void {
    const page = this.pages.get(tabId)
    if (!page) return
    // Drop transient network/loading trackers whose completion events were lost across detach.
    page.inFlight.clear()
    page.loading = false
    this.enableDomains(page, source)
  }

  private enableDomains(page: PageState, source: CdpTargetLike): void {
    const target = asCdpTarget(source)
    for (const method of ['DOM.enable', 'Runtime.enable', 'Log.enable']) {
      void target.sendCommand(method).catch(() => {})
    }
    // Only the requests are listed, so the page keeps no response bodies for anyone to ask for.
    void target
      .sendCommand('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 })
      .catch(() => {})
    // A tab of another browser is attached only while an agent uses it. A page of the built-in one
    // always is, so `keepTree` turns this on and off with the turns that use it.
    if (isCdpTarget(source) || keepsTree(source)) {
      void target.sendCommand('Accessibility.enable').catch(() => {})
    }
    const navAtStart = page.nav
    void target
      .sendCommand<{ frameTree?: { frame?: { id?: string; loaderId?: string } } }>(
        'Page.getFrameTree',
      )
      .then((tree) => {
        const frame = tree.frameTree?.frame
        const frameId = nonEmptyString(frame?.id)
        if (page.frameId === null && frameId !== null) page.frameId = frameId
        const loaderId = nonEmptyString(frame?.loaderId)
        if (page.nav === navAtStart && loaderId !== null && !page.committedLoaders.has(loaderId)) {
          this.rememberLoader(page, loaderId, navAtStart)
        }
        return tree
      })
      .catch(() => {})
  }

  /** A tab's page is gone. */
  forget(tabId: string): void {
    const off = this.unwatch.get(tabId)
    this.unwatch.delete(tabId)
    this.pages.delete(tabId)
    try {
      off?.()
    } catch {
      // Underlying transport may already be destroyed when the tab closes.
    }
  }

  /** The ids of the page's frames, the main one first, then its same-origin children. */
  private async frameIds(sessionId: string): Promise<string[]> {
    const ids: string[] = []
    const visit = (tree: { frame?: { id?: string }; childFrames?: unknown[] }): void => {
      if (typeof tree.frame?.id === 'string') ids.push(tree.frame.id)
      for (const child of (tree.childFrames ?? []) as (typeof tree)[]) visit(child)
    }
    try {
      const tree = await this.send<{
        frameTree?: { frame?: { id?: string }; childFrames?: unknown[] }
      }>(sessionId, 'Page.getFrameTree')
      if (tree.frameTree) visit(tree.frameTree)
    } catch {
      // Without a frame tree the page's own nodes are all there is.
    }
    return ids.length > 0 ? ids : ['']
  }

  /** A dialog a tab's page opened, which views.ts answered at once. */
  dialogOpened(tabId: string, type: string, accepted: boolean): void {
    const page = this.pages.get(tabId)
    if (!page) return
    const noun = type === 'alert' ? 'An alert' : `A ${type}`
    page.dialogs.push(`${noun} dialog was ${accepted ? 'accepted' : 'dismissed'}.`)
  }

  /** A navigation notice (such as an approved form POST needing resubmission) for the current action. */
  navigationNotice(tabId: string, message: string): void {
    const page = this.pages.get(tabId)
    if (!page) return
    page.notices.push(message)
  }

  /**
   * Runs a tool call on the session's page and answers its result or throws a ToolFailure. The
   * turn uses the page from the call on; while the user holds it, the call waits as `wait` says.
   * Execution is bounded in main so a stalled CDP command always cleans up and never locks later calls.
   */
  async call(
    sessionId: string,
    tool: BrowserToolName,
    args: Record<string, unknown>,
    wait: ControlWaitOptions,
    options?: BrowserCdpCallOptions,
  ): Promise<BrowserCallResult> {
    if (tool === 'browser_ask_user') return this.askUser(sessionId, args, wait, options)
    return this.runCall(sessionId, tool, args, wait, options, () =>
      this.dispatch(sessionId, tool, args),
    )
  }

  /**
   * 审批前预检 `browser_upload_file` 目标页面与 `<input type="file">` 控件（不修改页面状态也不清空快照）：
   * 返回页面完整 URL 与站点域名供安全审批卡展示。
   */
  async inspectUpload(
    sessionId: string,
    args: Record<string, unknown>,
    fileCount: number,
    wait: ControlWaitOptions,
    options?: BrowserCdpCallOptions,
  ): Promise<{ url: string; site: string; origin: string }> {
    return this.runCall(sessionId, 'browser_upload_file', args, wait, options, () =>
      this.inspectUploadTarget(sessionId, args, fileCount),
    )
  }

  private async runCall<T>(
    sessionId: string,
    tool: BrowserToolName,
    args: Record<string, unknown>,
    wait: ControlWaitOptions,
    options: BrowserCdpCallOptions | undefined,
    runner: () => Promise<T>,
  ): Promise<T> {
    if (tool !== 'browser_navigate' && tool !== 'browser_tabs') {
      if (this.deps.prepareTab) {
        if (this.deps.tab(sessionId) === null) {
          throw new ToolFailure(
            'no_page',
            'This session has no page yet. Use browser_navigate to open one.',
          )
        }
      } else {
        this.pageOf(sessionId)
      }
    }
    let end: () => void
    try {
      end = await this.deps.controls.begin(sessionId, wait)
    } catch (error) {
      throw failure(error)
    }
    const timeoutMs =
      options?.timeoutMs !== undefined ? options.timeoutMs : callTimeoutFor(tool, args)
    let stop!: (failure: ToolFailure) => void
    const stopped = new Promise<never>((_, reject) => (stop = reject))
    let timer: ReturnType<typeof setTimeout> | undefined
    const clearTimer = (): void => {
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
    }
    let localWaits = 0
    const callWait: ControlWaitOptions = options?.onWaitChange
      ? wait
      : {
          deadline: wait.deadline,
          waiting: (on) => {
            localWaits = Math.max(0, localWaits + (on ? 1 : -1))
            wait.waiting?.(on)
            if (localWaits === (on ? 1 : 0)) handleWaitChange(on)
          },
        }
    const ctx: CallContext = {
      sessionId,
      tool,
      // Navigation and tab-management tools pick or create the target tab themselves.
      tabId:
        tool === 'browser_navigate' || tool === 'browser_tabs' ? null : this.deps.tab(sessionId),
      wait: callWait,
      controller: new AbortController(),
      abortedWith: null,
      ...(options?.upload ? { upload: options.upload } : {}),
      ...(options?.isWaiting ? { isWaiting: options.isWaiting } : {}),
    }
    const abort = (err: ToolFailure): void => {
      if (ctx.abortedWith) return
      ctx.abortedWith = err
      clearTimer()
      // Abort the signal before rejecting `stopped` so synchronous recovery in `steady()` completes
      // before `call()` returns to its caller.
      ctx.controller.abort(err)
      stop(err)
    }
    const armTimer = (): void => {
      clearTimer()
      if (timeoutMs === null || ctx.abortedWith) return
      timer = setTimeout(() => {
        const seconds = Math.max(1, Math.round(timeoutMs / 1000))
        abort(
          new ToolFailure(
            'timeout',
            `The browser did not answer within ${seconds} s. Check the page and try again.`,
          ),
        )
      }, timeoutMs)
    }
    const handleWaitChange = (waiting: boolean): void => {
      if (waiting) clearTimer()
      else armTimer()
    }
    const unsubscribeWait = options?.onWaitChange?.(handleWaitChange)
    const running = this.running.get(sessionId) ?? new Set()
    this.running.set(sessionId, running)
    running.add(abort)
    if (!(options?.isWaiting?.() ?? false)) armTimer()
    try {
      const work = this.context.run(ctx, async () => {
        if (tool !== 'browser_navigate' && tool !== 'browser_tabs' && this.deps.prepareTab) {
          await this.deps.prepareTab(sessionId, tool)
          await this.gate(sessionId)
          ctx.tabId = this.deps.tab(sessionId)
          this.pageOf(sessionId)
        }
        if (tool !== 'browser_navigate' && tool !== 'browser_tabs') {
          await this.checkTabOrigin(sessionId, tool, 'before')
        }
        return runner()
      })
      // Suppress unhandled rejections if an abandoned CDP command settles after abort/timeout.
      void work.catch(() => {})
      return await Promise.race([work, stopped])
    } catch (error) {
      throw failure(error)
    } finally {
      clearTimer()
      unsubscribeWait?.()
      running.delete(abort)
      if (running.size === 0 && this.running.get(sessionId) === running) {
        this.running.delete(sessionId)
      }
      end()
    }
  }

  /**
   * Asks the user to do a step on the page that only a person can, and waits for Done or Skip.
   * After Done the agent reads the page as the user left it.
   */
  private async askUser(
    sessionId: string,
    args: Record<string, unknown>,
    wait: ControlWaitOptions,
    options?: BrowserCdpCallOptions,
  ): Promise<BrowserCallResult> {
    await this.checkTabOrigin(sessionId, 'browser_ask_user', 'before')
    const contents = this.contentsOf(sessionId)
    const step = isControlStep(args.step) ? args.step : 'other'
    const reason = typeof args.reason === 'string' ? args.reason : ''
    const target = siteOf(contents.getURL())
    let outcome
    try {
      outcome = await this.deps.controls.ask(sessionId, { step, target, reason }, wait)
    } catch (error) {
      throw failure(error)
    }
    if (outcome === 'skipped') {
      return {
        text: 'The user skipped this step. Go on without it, or say in your reply what you need.',
        value: { outcome, url: contents.getURL(), title: contents.getTitle() },
      }
    }
    const result = await this.call(sessionId, 'browser_snapshot', {}, wait, options)
    return {
      text: `The user did the step and pressed Done. ${result.text}`,
      value: { outcome, ...result.value },
    }
  }

  /**
   * The session's page crashed or stopped responding: its calls in flight fail now, as a command
   * sent to it may never answer and would only end at the call's time limit.
   */
  pageFailed(sessionId: string, kind: 'crashed' | 'unresponsive', message: string): void {
    const code = kind === 'crashed' ? 'no_page' : 'timeout'
    const text = `${message} Reload it with browser_reload, or open another with browser_navigate.`
    for (const stop of this.running.get(sessionId) ?? []) stop(new ToolFailure(code, text))
  }

  /**
   * The session's agent tab or browser panel closed while a call was in flight: fail it immediately
   * with `no_page` so the agent learns the surface closed instead of hanging or reporting stopped.
   */
  pageClosed(sessionId: string): void {
    const error = waitFailure(new ControlWait('gone'))
    for (const stop of this.running.get(sessionId) ?? []) stop(error)
  }

  private async dispatch(
    sessionId: string,
    tool: BrowserToolName,
    args: Record<string, unknown>,
  ): Promise<BrowserCallResult> {
    switch (tool) {
      case 'browser_navigate':
        return this.navigate(sessionId, args)
      case 'browser_navigate_back':
        return this.navigateBack(sessionId)
      case 'browser_reload':
        return this.reload(sessionId)
      case 'browser_snapshot':
        return this.snapshotResult(sessionId)
      case 'browser_click':
        return this.click(sessionId, args)
      case 'browser_type':
        return this.type(sessionId, args)
      case 'browser_press_key':
        return this.press(sessionId, args)
      case 'browser_scroll':
        return this.scroll(sessionId, args)
      case 'browser_select_option':
        return this.select(sessionId, args)
      case 'browser_upload_file':
        return this.uploadFile(sessionId, args)
      case 'browser_take_screenshot':
        return this.screenshot(sessionId, args)
      case 'browser_wait_for':
        return this.waitFor(sessionId, args)
      case 'browser_console_messages':
        return this.consoleMessages(sessionId, args)
      case 'browser_network_requests':
        return this.networkRequests(sessionId, args)
      case 'browser_evaluate':
        return this.evaluate(sessionId, args)
      case 'browser_tabs':
        return this.deps.tabs(sessionId, args)
      case 'browser_resize':
        return this.resize(sessionId, args)
      case 'browser_targets':
      case 'browser_select_target':
      case 'browser_ask_user':
        throw new ToolFailure('invalid', `${tool} does not run as a page action.`)
    }
  }

  /** The state of the agent's tab. */
  private pageOf(sessionId: string): PageState {
    const tab = this.tabOf(sessionId)
    const page = tab === null ? undefined : this.pages.get(tab)
    if (!page) {
      throw new ToolFailure(
        'no_page',
        'This session has no page yet. Use browser_navigate to open one.',
      )
    }
    return page
  }

  private contentsOf(sessionId: string): CdpTarget {
    this.pageOf(sessionId)
    const tab = this.tabOf(sessionId)
    const raw = tab === null ? null : this.deps.tabContents(tab)
    const target = raw === null ? null : asCdpTarget(raw)
    if (!target || target.isDestroyed()) {
      throw new ToolFailure(
        'no_page',
        'This session has no page yet. Use browser_navigate to open one.',
      )
    }
    if (target.isCrashed()) {
      throw new ToolFailure(
        'no_page',
        'The page crashed. Reload it with browser_reload, or open another with browser_navigate.',
      )
    }
    return target
  }

  /** The tab the current call acts on: the one held for this call, else the agent's current tab. */
  private tabOf(sessionId: string): string | null {
    const ctx = this.context.getStore()
    if (ctx && ctx.sessionId === sessionId && ctx.tabId !== null) return ctx.tabId
    return this.deps.tab(sessionId)
  }

  /** The abort signal of the currently running call for `sessionId`, if any. */
  private signalOf(sessionId: string): AbortSignal | undefined {
    const ctx = this.context.getStore()
    return ctx && ctx.sessionId === sessionId ? ctx.controller.signal : undefined
  }

  /** 供外部浏览器导航与标签页管理在关键异步节点再次核验控制权，用户接管后立即挂起等待。 */
  async waitForControl(sessionId: string): Promise<void> {
    await this.gate(sessionId)
  }

  /** Waits while the user holds the page, as the current call in flight waits. */
  private async gate(sessionId: string): Promise<void> {
    const ctx = this.context.getStore()
    if (!ctx || ctx.sessionId !== sessionId) return
    if (ctx.abortedWith) throw ctx.abortedWith
    await this.deps.controls.gate(sessionId, ctx.wait)
    if (ctx.abortedWith) throw ctx.abortedWith
  }

  private clearTabBuffers(sessionId: string): void {
    const tab = this.tabOf(sessionId)
    const page = tab === null ? undefined : this.pages.get(tab)
    if (!page) return
    page.snapshot = null
    page.console.length = 0
    page.requests.length = 0
  }

  /** Verifies active-tab scheme and origin before/after page access, wiping buffered data on denial. */
  private async checkTabOrigin(
    sessionId: string,
    tool: BrowserToolName,
    phase: 'before' | 'after',
    approvedOrigin?: string | null,
  ): Promise<void> {
    if (!this.deps.verifyOrigin) return
    const ctx = this.context.getStore()
    const knownOrigin =
      approvedOrigin !== undefined
        ? approvedOrigin
        : ctx && ctx.sessionId === sessionId
          ? ctx.verifiedOrigin
          : undefined
    try {
      const verified = await this.deps.verifyOrigin(sessionId, tool, phase, knownOrigin)
      if (ctx && ctx.sessionId === sessionId) {
        ctx.verifiedOrigin = verified
      }
    } catch (error) {
      const failed = failure(error)
      if (failed.code === 'not_allowed') {
        this.clearTabBuffers(sessionId)
      }
      throw failed
    }
    await this.gate(sessionId)
  }

  /** Runs one CDP command, once the page is the agent's: the user may hold it meanwhile. */
  private async send<T = Record<string, unknown>>(
    sessionId: string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    await this.gate(sessionId)
    // The debugger takes points of the visible part and the page measures its own, which a pinch
    // sets apart. The user may take over and pinch again meanwhile.
    for (;;) {
      const held = this.tabOf(sessionId)
      const pinching = held === null ? null : (this.deps.unpinch?.(held) ?? null)
      if (!pinching) break
      await pinching
      await this.gate(sessionId)
    }
    const contents = this.contentsOf(sessionId)
    // Chromium reports an injected input event as it reports the user's, so the pane's input
    // watch must know this one is the agent's.
    const injecting = method.startsWith('Input.')
    const tab = this.tabOf(sessionId)
    const state = tab === null ? undefined : this.pages.get(tab)
    if (method === 'Input.dispatchMouseEvent' && tab !== null && this.deps.pointScale) {
      // The debugger takes the point in the view's pixels, and a page of a fixed size draws
      // scaled there. Nothing runs between reading the scale and sending the event.
      const scale = await this.deps.pointScale(tab)
      const ctx = this.context.getStore()
      if (ctx && ctx.sessionId === sessionId && ctx.abortedWith) throw ctx.abortedWith
      if (scale !== 1) {
        params = { ...params, x: Number(params.x) * scale, y: Number(params.y) * scale }
      }
    }
    if (injecting && state) state.injecting += 1
    let overlayPassOpened = false
    if (injecting && tab !== null && this.deps.setInjecting) {
      await this.deps.setInjecting(tab, true)
      overlayPassOpened = true
    }
    try {
      return await contents.sendCommand<T>(method, params)
    } finally {
      if (overlayPassOpened && tab !== null) {
        await this.deps.setInjecting?.(tab, false).catch(() => {})
      }
      if (injecting && state) state.injecting -= 1
    }
  }

  /** Whether an input event a tab's page reports right now is the agent's own. */
  isInjecting(tabId: string): boolean {
    return (this.pages.get(tabId)?.injecting ?? 0) > 0
  }

  private event(page: PageState, method: string, params: Record<string, unknown>): void {
    switch (method) {
      case 'Runtime.consoleAPICalled': {
        const args = Array.isArray(params.args) ? (params.args as Record<string, unknown>[]) : []
        const stack = params.stackTrace as
          { callFrames?: { url?: string; lineNumber?: number }[] } | undefined
        const frame = stack?.callFrames?.[0]
        this.pushConsole(page, {
          level: consoleLevel(params.type),
          text: args.map(argumentText).join(' '),
          url: String(frame?.url ?? ''),
          line: (frame?.lineNumber ?? 0) + 1,
          nav: page.nav,
        })
        break
      }
      case 'Log.entryAdded': {
        const entry = (params.entry ?? {}) as Record<string, unknown>
        this.pushConsole(page, {
          level: entry.level === 'warning' ? 'warn' : String(entry.level ?? 'info'),
          text: String(entry.text ?? ''),
          url: String(entry.url ?? ''),
          line: Number(entry.lineNumber ?? 0) + 1,
          nav: page.nav,
        })
        break
      }
      case 'Network.requestWillBeSent': {
        const request = (params.request ?? {}) as Record<string, unknown>
        const id = String(params.requestId ?? '')
        if (!id) break
        const loaderId = nonEmptyString(params.loaderId)
        const frameId = nonEmptyString(params.frameId)
        const redirect =
          params.redirectResponse && typeof params.redirectResponse === 'object'
            ? (params.redirectResponse as Record<string, unknown>)
            : null
        page.inFlight.add(id)
        const existing = this.lastRequest(page, id)
        if (existing) {
          if (!redirect) break
          existing.status = Number(redirect.status ?? 0) || existing.status
          if (typeof redirect.encodedDataLength === 'number') {
            existing.size = redirect.encodedDataLength
          }
          const resolvedLoader = loaderId ?? existing.loaderId
          page.requests.push({
            id,
            method: String(request.method ?? 'GET'),
            url: String(request.url ?? ''),
            status: null,
            type: nonEmptyString(params.type) ?? existing.type,
            size: null,
            nav: this.requestNav(page, resolvedLoader),
            loaderId: resolvedLoader,
            frameId: frameId ?? existing.frameId,
            claimed: false,
          })
          this.trimRequests(page)
          break
        }
        page.requests.push({
          id,
          method: String(request.method ?? 'GET'),
          url: String(request.url ?? ''),
          status: null,
          type: String(params.type ?? ''),
          size: null,
          nav: this.requestNav(page, loaderId),
          loaderId,
          frameId,
          claimed: false,
        })
        this.trimRequests(page)
        break
      }
      case 'Network.responseReceived': {
        const id = String(params.requestId ?? '')
        const response = (params.response ?? {}) as Record<string, unknown>
        const entry = this.lastRequest(page, id)
        if (entry) {
          entry.status = Number(response.status ?? 0) || null
          if (!entry.type) entry.type = String(params.type ?? '')
        }
        if (
          entry?.type === 'Document' &&
          page.status === null &&
          this.isMainFrame(page, params.frameId ?? entry.frameId ?? undefined)
        ) {
          page.status = Number(response.status ?? 0) || null
        }
        break
      }
      case 'Network.loadingFinished': {
        const id = String(params.requestId ?? '')
        page.inFlight.delete(id)
        const entry = this.lastRequest(page, id)
        if (entry) entry.size = Number(params.encodedDataLength ?? 0)
        break
      }
      case 'Network.loadingFailed': {
        page.inFlight.delete(String(params.requestId ?? ''))
        break
      }
      case 'Page.frameStartedLoading': {
        if (this.isMainFrame(page, params.frameId)) {
          page.loading = true
          page.status = null
        }
        break
      }
      case 'Page.frameStoppedLoading': {
        if (!this.isMainFrame(page, params.frameId)) break
        page.loading = false
        // A popup's document request shows on both pages and ends on one only; once the page
        // stopped loading, no document of its own is still on its way.
        for (const entry of page.requests) {
          if (entry.type === 'Document') page.inFlight.delete(entry.id)
        }
        break
      }
      case 'Page.frameNavigated': {
        const frame = (params.frame ?? {}) as Record<string, unknown>
        if (frame.parentId !== undefined) break
        const frameId = nonEmptyString(frame.id)
        if (frameId !== null) page.frameId = frameId
        const loaderId = nonEmptyString(frame.loaderId)
        const prevNav = page.nav
        page.nav += 1
        page.snapshot = null
        // Pre-commit navigation requests (main document, redirects, preloads) arrive before
        // Page.frameNavigated increments page.nav; re-tag them so since_navigation includes them.
        const restoredLoader =
          params.type === 'BackForwardCacheRestore' ||
          (loaderId !== null && (page.committedLoaders.get(loaderId) ?? prevNav) < prevNav)
        const claimedStatus = restoredLoader
          ? null
          : this.claimNavigationRequests(
              page,
              prevNav,
              frameId,
              loaderId,
              nonEmptyString(frame.url),
            )
        if (loaderId !== null) this.rememberLoader(page, loaderId, page.nav)
        page.status = claimedStatus
        break
      }
      default:
        break
    }
  }

  private lastRequest(page: PageState, id: string): NetworkRequest | undefined {
    for (let i = page.requests.length - 1; i >= 0; i -= 1) {
      if (page.requests[i]!.id === id) return page.requests[i]
    }
    return undefined
  }

  private requestNav(page: PageState, loaderId: string | null): number {
    if (loaderId !== null) {
      const committed = page.committedLoaders.get(loaderId)
      if (committed !== undefined) return committed
    }
    return page.nav
  }

  private rememberLoader(page: PageState, loaderId: string, nav: number): void {
    page.committedLoaders.delete(loaderId)
    page.committedLoaders.set(loaderId, nav)
    while (page.committedLoaders.size > MAX_REQUESTS) {
      const oldest = page.committedLoaders.keys().next().value
      if (oldest === undefined) break
      page.committedLoaders.delete(oldest)
    }
  }

  private claimNavigationRequests(
    page: PageState,
    prevNav: number,
    frameId: string | null,
    loaderId: string | null,
    frameUrl: string | null,
  ): number | null {
    let matched = false
    let documentStatus: number | null = null
    if (loaderId !== null) {
      for (const entry of page.requests) {
        if (entry.loaderId !== loaderId) continue
        entry.nav = page.nav
        entry.claimed = true
        matched = true
        if (entry.type === 'Document') documentStatus = entry.status
      }
      if (matched) return documentStatus
    }
    // Fallback when loaderId is omitted: claim the most recent unclaimed main-frame Document
    // request chain from the preceding navigation generation.
    const expectedUrl = frameUrl === null ? null : stripFragment(frameUrl)
    let matchedId: string | null = null
    for (let i = page.requests.length - 1; i >= 0; i -= 1) {
      const entry = page.requests[i]!
      if (entry.loaderId !== null || entry.claimed || entry.nav !== prevNav) continue
      if (entry.type !== 'Document') continue
      if (frameId !== null && entry.frameId !== null && entry.frameId !== frameId) continue
      if (expectedUrl !== null && stripFragment(entry.url) !== expectedUrl) continue
      matchedId = entry.id
      break
    }
    if (matchedId === null) return null
    for (const entry of page.requests) {
      if (
        entry.id !== matchedId ||
        entry.loaderId !== null ||
        entry.claimed ||
        entry.nav !== prevNav
      ) {
        continue
      }
      entry.nav = page.nav
      entry.claimed = true
      if (entry.type === 'Document') documentStatus = entry.status
    }
    return documentStatus
  }

  private isMainFrame(page: PageState, frameId: unknown): boolean {
    if (page.frameId === null) return true
    return frameId === undefined || frameId === page.frameId
  }

  private pushConsole(page: PageState, message: ConsoleMessage): void {
    page.console.push(message)
    if (page.console.length > MAX_CONSOLE) page.console.splice(0, page.console.length - MAX_CONSOLE)
  }

  private trimRequests(page: PageState): void {
    while (page.requests.length > MAX_REQUESTS) {
      const dropped = page.requests.shift()
      if (dropped && !page.requests.some((entry) => entry.id === dropped.id)) {
        page.inFlight.delete(dropped.id)
      }
    }
  }

  private async settle(sessionId: string, page: PageState, stop?: () => boolean): Promise<void> {
    const ctx = this.context.getStore()
    let elapsed = 0
    let lastTick = Date.now()
    let idleSince: number | null = null
    for (;;) {
      await this.gate(sessionId)
      if (stop?.()) return
      const now = Date.now()
      if (ctx && ctx.sessionId === sessionId && ctx.isWaiting?.()) {
        idleSince = null
        lastTick = now
        await sleep(POLL_MS)
        continue
      }
      elapsed += Math.max(0, now - lastTick)
      lastTick = now
      if (hasSettled({ loading: page.loading, inFlight: page.inFlight.size, idleSince }, now))
        return
      if (elapsed >= SETTLE_MAX_MS) return
      idleSince = page.loading || page.inFlight.size > 0 ? null : (idleSince ?? now)
      await sleep(POLL_MS)
    }
  }

  private async capture(
    sessionId: string,
    page: PageState,
  ): Promise<{ outline: string; refs: Map<string, number>; nav: number }> {
    // Each frame has a tree of its own; the same-origin ones sit under their iframe's node.
    const nodes: AXNode[] = []
    for (const frameId of await this.frameIds(sessionId)) {
      const tree = await this.send<{ nodes: AXNode[] }>(sessionId, 'Accessibility.getFullAXTree', {
        frameId,
      }).catch(() => null)
      if (!tree) continue
      if (nodes.length === 0) nodes.push(...tree.nodes)
      else nodes.push(...tree.nodes.filter((node) => node.role?.value !== 'RootWebArea'))
    }
    const contents = this.contentsOf(sessionId)
    const built = buildOutline(nodes)
    const url = contents.getURL()
    const title = contents.getTitle() || null
    const text = outlineText({ title, url }, built)
    page.snapshot = {
      nav: page.nav,
      refs: built.refs,
      outline: text,
      url,
      title: title ?? '',
    }
    return { outline: text, refs: built.refs, nav: page.nav }
  }

  private async snapshotResult(sessionId: string): Promise<BrowserCallResult> {
    const page = this.pageOf(sessionId)
    const contents = this.contentsOf(sessionId)
    const { outline } = await this.capture(sessionId, page)
    await this.checkTabOrigin(sessionId, 'browser_snapshot', 'after')
    const url = contents.getURL()
    const title = contents.getTitle()
    return {
      text: `Snapshotted the page at ${url || 'about:blank'}${title ? `, "${title}"` : ''}.`,
      value: { url, title, snapshot: outline },
    }
  }

  /** The snapshot every acting tool answers with, after the page settles. */
  private async afterAction(
    sessionId: string,
    page: PageState,
    text: string,
    approvedOrigin?: string | null,
  ): Promise<BrowserCallResult> {
    // A popup the action opened becomes the agent's tab, and the result is that tab's. Its first
    // request shows on the opener too and never ends there, so the opener is not waited for.
    const ctx = this.context.getStore()
    const tool = ctx && ctx.sessionId === sessionId ? ctx.tool : 'browser_snapshot'
    const held = ctx && ctx.sessionId === sessionId ? ctx.tabId : null
    const moved = (): string | null => {
      const now = this.deps.tab(sessionId)
      return held !== null && now !== null && now !== held ? now : null
    }
    await this.settle(sessionId, page, () => moved() !== null)
    const now = moved()
    const switched = now !== null
    if (switched && ctx && ctx.sessionId === sessionId) ctx.tabId = now
    const current = this.pageOf(sessionId)
    if (switched) await this.settle(sessionId, current)
    await this.checkTabOrigin(sessionId, tool, 'after', approvedOrigin)
    const contents = this.contentsOf(sessionId)
    const { outline } = await this.capture(sessionId, current)
    await this.checkTabOrigin(sessionId, tool, 'after')
    const url = contents.getURL()
    const title = contents.getTitle()
    const dialogs = page.dialogs.splice(0)
    const notices =
      current === page
        ? page.notices.splice(0)
        : [...page.notices.splice(0), ...current.notices.splice(0)]
    // A popup that closed itself is gone; its opener is the agent's tab again.
    const opened = !switched
      ? []
      : held !== null && this.pages.has(held)
        ? ['It opened a new tab, which is now your current tab.']
        : ['The page closed itself, and the tab that opened it is your current tab again.']
    return {
      text: [text, ...dialogs, ...notices, ...opened].join(' '),
      value: { url, title, snapshot: outline },
    }
  }

  private async navigate(
    sessionId: string,
    args: Record<string, unknown>,
  ): Promise<BrowserCallResult> {
    const url = checkAgentNavigation(String(args.url ?? ''))
    const keepOpen = args.keep_open === true
    let outcome: LoadOutcome
    try {
      outcome = await this.deps.load(sessionId, url, keepOpen ? { keepOpen: true } : undefined)
    } catch (error) {
      const failed = failure(error)
      if (failed.code === 'not_allowed') this.clearTabBuffers(sessionId)
      // A refused site or an unavailable browser keeps its own code; anything else is a load failure.
      if (
        failed.code === 'navigation_failed' ||
        failed.code === 'not_allowed' ||
        failed.code === 'unavailable'
      ) {
        throw failed
      }
      throw new ToolFailure('navigation_failed', failed.message)
    }
    const page = this.pageOf(sessionId)
    const status = page.status
    await this.settle(sessionId, page)
    await this.checkTabOrigin(sessionId, 'browser_navigate', 'after', originOf(outcome.url))
    const { outline } = await this.capture(sessionId, page)
    await this.checkTabOrigin(sessionId, 'browser_navigate', 'after')
    const contents = this.contentsOf(sessionId)
    const title = contents.getTitle() || outcome.title
    const shown = contents.getURL() || outcome.url
    const dialogs = page.dialogs.splice(0)
    const notices = page.notices.splice(0)
    return {
      text: [
        `Opened ${shown}${title ? `, "${title}"` : ''}${status === null ? '' : ` (HTTP ${status})`}.`,
        ...dialogs,
        ...notices,
      ].join(' '),
      value: { url: shown, title, status, snapshot: outline },
    }
  }

  private async resize(
    sessionId: string,
    args: Record<string, unknown>,
  ): Promise<BrowserCallResult> {
    const asked = pageSizeOf(args)
    if ('error' in asked) throw new ToolFailure('invalid', asked.error)
    const page = this.pageOf(sessionId)
    const tab = this.tabOf(sessionId)!
    this.deps.acted?.(sessionId, null, false)
    const size = await this.deps.resize(tab, asked)
    const as =
      size.name === 'phone' || size.name === 'tablet' ? ` as a ${size.name}, with touch` : ''
    const result = await this.afterAction(
      sessionId,
      page,
      `Your page lays out at ${size.width} × ${size.height}${as}, from now on. A page that chose ` +
        'its layout by user agent when it loaded needs browser_reload.',
    )
    return {
      text: result.text,
      value: {
        size: size.name,
        width: size.width,
        height: size.height,
        mobile: size.mobile,
        ...result.value,
      },
    }
  }

  private async navigateBack(sessionId: string): Promise<BrowserCallResult> {
    const page = this.pageOf(sessionId)
    let outcome: LoadOutcome
    try {
      outcome = await this.deps.back(sessionId)
    } catch (error) {
      const failed = failure(error)
      if (failed.code === 'not_allowed') this.clearTabBuffers(sessionId)
      throw failed
    }
    return this.afterAction(sessionId, page, 'Went back one page.', originOf(outcome.url))
  }

  private async reload(sessionId: string): Promise<BrowserCallResult> {
    const page = this.pageOf(sessionId)
    let outcome: LoadOutcome
    try {
      outcome = await this.deps.reload(sessionId)
    } catch (error) {
      const failed = failure(error)
      if (failed.code === 'not_allowed') this.clearTabBuffers(sessionId)
      throw failed
    }
    return this.afterAction(sessionId, page, 'Reloaded the page.', originOf(outcome.url))
  }

  /** The backend id of a snapshot's ref; a ref from an earlier document is stale. */
  private resolveRef(page: PageState, ref: string): number {
    const match = /^e(\d+)$/.exec(ref)
    if (!match) throw new ToolFailure('invalid', `"${ref}" is not a ref such as e12.`)
    const snapshot = page.snapshot
    const backend = snapshot?.refs.get(ref)
    if (!snapshot || snapshot.nav !== page.nav || backend === undefined) {
      throw new ToolFailure(
        'stale_ref',
        `Ref ${ref} is no longer on the page. Take a new snapshot.`,
      )
    }
    return backend
  }

  /** Runs a function with the element as `this`, which answers by value. */
  private async onElement<T>(
    sessionId: string,
    backend: number,
    source: string,
    args: unknown[] = [],
  ): Promise<T> {
    const { object } = await this.send<{ object: { objectId?: string } }>(
      sessionId,
      'DOM.resolveNode',
      { backendNodeId: backend },
    )
    if (!object?.objectId) {
      throw new ToolFailure(
        'stale_ref',
        'That element is no longer on the page. Take a new snapshot.',
      )
    }
    const result = await this.send<{
      result?: { value?: T; objectId?: string }
      exceptionDetails?: { exception?: { description?: string } }
    }>(sessionId, 'Runtime.callFunctionOn', {
      objectId: object.objectId,
      functionDeclaration: source,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
      awaitPromise: true,
    })
    if (result.exceptionDetails) {
      throw new ToolFailure(
        'invalid',
        result.exceptionDetails.exception?.description ?? 'The page refused the call.',
      )
    }
    return result.result?.value as T
  }

  private async click(
    sessionId: string,
    args: Record<string, unknown>,
  ): Promise<BrowserCallResult> {
    const page = this.pageOf(sessionId)
    const backend = this.resolveRef(page, String(args.ref ?? ''))
    const double = args.double === true
    const button = clickButton(args.button)
    await this.send(sessionId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: backend }).catch(
      () => {},
    )
    // 计算元素在顶层视口中的中心点、逐层 iframe 可见性以及穿透 Shadow DOM 后的遮挡检测。
    const spot = await this.onElement<{
      x: number
      y: number
      covered: string | null
      inside: boolean
    }>(
      sessionId,
      backend,
      `async function hitTest(retries = 2) {
        const rect = this.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0, covered: null, inside: false }
        const cx = rect.x + rect.width / 2
        const cy = rect.y + rect.height / 2
        let x = cx
        let y = cy
        let view = window
        let inside = x >= 0 && y >= 0 && x <= view.innerWidth && y <= view.innerHeight
        for (let depth = 0; depth < 8 && view !== window.top; depth++) {
          const frame = view.frameElement
          if (!frame) break
          const box = frame.getBoundingClientRect()
          x += box.x
          y += box.y
          view = frame.ownerDocument.defaultView
          if (!view) break
          if (inside) {
            inside = x >= 0 && y >= 0 && x <= view.innerWidth && y <= view.innerHeight
          }
        }
        const isKettuOverlay = (el) =>
          Boolean(
            el &&
              (el.id === '__kettu-ext-overlay-root' ||
                el.id === '__kettu_ext_overlay_host__' ||
                (el.dataset && el.dataset.kettuOverlay === '1')),
          )
        let at = null
        if (typeof document.elementsFromPoint === 'function') {
          const stack = document.elementsFromPoint(cx, cy) || []
          for (const item of stack) {
            if (!isKettuOverlay(item)) {
              at = item
              break
            }
          }
        } else {
          at = document.elementFromPoint(cx, cy)
          if (isKettuOverlay(at)) at = null
        }
        while (at && at.shadowRoot) {
          const inner = at.shadowRoot.elementFromPoint(cx, cy)
          if (!inner || inner === at) break
          at = inner
        }
        if (at && at !== this && !this.contains(at)) {
          let root = this.getRootNode ? this.getRootNode() : null
          let isOwnHost = false
          while (root && root.host) {
            if (root.host === at) {
              isOwnHost = true
              break
            }
            root = root.host.getRootNode ? root.host.getRootNode() : null
          }
          if (isOwnHost) {
            const ownRoot = this.getRootNode()
            if (ownRoot && typeof ownRoot.elementFromPoint === 'function') {
              let inner = ownRoot.elementFromPoint(cx, cy)
              while (inner && inner.shadowRoot) {
                const deeper = inner.shadowRoot.elementFromPoint(cx, cy)
                if (!deeper || deeper === inner) break
                inner = deeper
              }
              at = inner
            }
          }
        }
        let covered = null
        if (at && at !== this && !this.contains(at)) {
          const name = at.tagName ? at.tagName.toLowerCase() : 'element'
          const id = at.id ? '#' + at.id : ''
          const text = (at.innerText || at.textContent || '').trim().slice(0, 60)
          covered = text ? name + id + ' "' + text + '"' : name + id
        }
        if (covered !== null && retries > 0) {
          let timer = 0
          let frame = 0
          let task = 0
          let done = false
          try {
            await new Promise(resolve => {
              const finish = () => {
                if (done) return
                done = true
                resolve()
              }
              timer = setTimeout(finish, 500)
              if (!done) {
                frame = requestAnimationFrame(() => {
                  if (!done) task = setTimeout(finish, 0)
                })
              }
            })
          } finally {
            done = true
            clearTimeout(timer)
            clearTimeout(task)
            cancelAnimationFrame(frame)
          }
          return hitTest.call(this, retries - 1)
        }
        return { x, y, covered, inside }
      }`,
    )
    if (!spot.inside) {
      throw new ToolFailure(
        'invalid',
        `${describe(args, 'The element')} is not visible on the page. Scroll it into view, then click again.`,
      )
    }
    if (spot.covered !== null) {
      throw new ToolFailure(
        'invalid',
        `The centre of ${describe(args, 'the element')} is covered by ${spot.covered}. Scroll it or close what covers it, then click again.`,
      )
    }
    const { x, y } = spot
    await this.gate(sessionId)
    this.deps.acted?.(sessionId, { x, y }, true)
    await this.send(sessionId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    const clicks = double ? 2 : 1
    for (let count = 1; count <= clicks; count++) {
      await this.send(sessionId, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button,
        buttons: buttonMask(button),
        clickCount: count,
      })
      await this.send(sessionId, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button,
        buttons: 0,
        clickCount: count,
      })
    }
    return this.afterAction(
      sessionId,
      page,
      `Clicked ${describe(args, 'the element')}${double ? ' twice' : ''}.`,
    )
  }

  /** Where an element's centre is in the page's viewport, for the agent's pointer; null if unknown. */
  private async centre(
    sessionId: string,
    backend: number,
  ): Promise<{ x: number; y: number } | null> {
    try {
      const spot = await this.onElement<{ x: number; y: number } | null>(
        sessionId,
        backend,
        `function () {
          const rect = this.getBoundingClientRect()
          if (rect.width <= 0 || rect.height <= 0) return null
          return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
        }`,
      )
      return spot && Number.isFinite(spot.x) && Number.isFinite(spot.y) ? spot : null
    } catch {
      return null
    }
  }

  private async type(sessionId: string, args: Record<string, unknown>): Promise<BrowserCallResult> {
    const page = this.pageOf(sessionId)
    const backend = this.resolveRef(page, String(args.ref ?? ''))
    const text = String(args.text ?? '')
    const slowly = args.slowly === true
    this.deps.acted?.(sessionId, await this.centre(sessionId, backend), false)
    await this.send(sessionId, 'DOM.focus', { backendNodeId: backend })
    const { object } = await this.send<{ object: { objectId?: string } }>(
      sessionId,
      'DOM.resolveNode',
      { backendNodeId: backend },
    )
    if (object?.objectId) {
      await this.send(sessionId, 'Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: `function () {
          if (typeof this.focus === 'function') this.focus()
          if (typeof this.select === 'function') this.select()
          else if (this.isContentEditable) {
            const range = document.createRange()
            range.selectNodeContents(this)
            const selection = getSelection()
            selection.removeAllRanges()
            selection.addRange(range)
          }
        }`,
        returnByValue: true,
      }).catch(() => {})
    }
    if (slowly) {
      for (const char of text) {
        await this.send(sessionId, 'Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: char,
          text: char,
        })
        await this.send(sessionId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: char })
      }
    } else {
      await this.send(sessionId, 'Input.insertText', { text })
    }
    if (args.submit === true) await this.pressKey(sessionId, 'Enter')
    return this.afterAction(
      sessionId,
      page,
      `Typed ${JSON.stringify(text.length > 60 ? `${text.slice(0, 60)}…` : text)} into ${describe(args, 'the element')}${args.submit === true ? ' and pressed Enter' : ''}.`,
    )
  }

  private async press(
    sessionId: string,
    args: Record<string, unknown>,
  ): Promise<BrowserCallResult> {
    const page = this.pageOf(sessionId)
    const key = String(args.key ?? '')
    this.deps.acted?.(sessionId, null, false)
    await this.pressKey(sessionId, key)
    return this.afterAction(sessionId, page, `Pressed ${key}.`)
  }

  private async pressKey(sessionId: string, input: string): Promise<void> {
    const stroke = parseKey(input)
    const base = {
      key: stroke.key,
      code: stroke.code,
      windowsVirtualKeyCode: stroke.windowsVirtualKeyCode,
      nativeVirtualKeyCode: stroke.windowsVirtualKeyCode,
      modifiers: stroke.modifiers,
    }
    await this.send(sessionId, 'Input.dispatchKeyEvent', {
      type: stroke.text === undefined ? 'rawKeyDown' : 'keyDown',
      ...base,
      ...(stroke.text === undefined ? {} : { text: stroke.text, unmodifiedText: stroke.text }),
    })
    await this.send(sessionId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base })
  }

  private async scroll(
    sessionId: string,
    args: Record<string, unknown>,
  ): Promise<BrowserCallResult> {
    const page = this.pageOf(sessionId)
    const direction = String(args.direction ?? '')
    const amount = args.amount === undefined ? 1 : Number(args.amount)
    if (!['up', 'down', 'left', 'right'].includes(direction)) {
      throw new ToolFailure('invalid', 'direction must be up, down, left or right.')
    }
    if (!Number.isFinite(amount) || amount <= 0 || amount > 50) {
      throw new ToolFailure('invalid', 'amount must be a number of screens from 0 to 50.')
    }
    this.deps.acted?.(sessionId, null, false)
    const viewport = await this.viewport(sessionId)
    let x = viewport.width / 2
    let y = viewport.height / 2
    if (args.ref !== undefined) {
      const backend = this.resolveRef(page, String(args.ref))
      await this.send(sessionId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: backend }).catch(
        () => {},
      )
      const spot = await this.onElement<{ x: number; y: number }>(
        sessionId,
        backend,
        `function () {
          const rect = this.getBoundingClientRect()
          let x = rect.x + rect.width / 2
          let y = rect.y + rect.height / 2
          let view = window
          for (let depth = 0; depth < 8 && view !== window.top; depth++) {
            const frame = view.frameElement
            if (!frame) break
            const box = frame.getBoundingClientRect()
            x += box.x
            y += box.y
            view = frame.ownerDocument.defaultView
          }
          return { x, y }
        }`,
      )
      x = spot.x
      y = spot.y
    }
    const step = amount
    const deltaX =
      direction === 'left'
        ? -step * viewport.width
        : direction === 'right'
          ? step * viewport.width
          : 0
    const deltaY =
      direction === 'up'
        ? -step * viewport.height
        : direction === 'down'
          ? step * viewport.height
          : 0
    await this.send(sessionId, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX,
      deltaY,
    })
    return this.afterAction(sessionId, page, `Scrolled ${direction} ${amount} screen(s).`)
  }

  private async viewport(
    sessionId: string,
  ): Promise<{ x: number; y: number; width: number; height: number }> {
    const metrics = await this.send<{
      cssVisualViewport?: {
        pageX?: number
        pageY?: number
        clientWidth?: number
        clientHeight?: number
      }
      cssLayoutViewport?: {
        pageX?: number
        pageY?: number
        clientWidth?: number
        clientHeight?: number
      }
    }>(sessionId, 'Page.getLayoutMetrics')
    const view = metrics.cssVisualViewport ?? metrics.cssLayoutViewport ?? {}
    const rawX = metrics.cssVisualViewport?.pageX ?? metrics.cssLayoutViewport?.pageX ?? 0
    const rawY = metrics.cssVisualViewport?.pageY ?? metrics.cssLayoutViewport?.pageY ?? 0
    return {
      x: Number.isFinite(rawX) && rawX > 0 ? rawX : 0,
      y: Number.isFinite(rawY) && rawY > 0 ? rawY : 0,
      width: view.clientWidth ?? 1280,
      height: view.clientHeight ?? 800,
    }
  }

  private async select(
    sessionId: string,
    args: Record<string, unknown>,
  ): Promise<BrowserCallResult> {
    const page = this.pageOf(sessionId)
    const backend = this.resolveRef(page, String(args.ref ?? ''))
    const values = Array.isArray(args.values) ? args.values.map(String) : []
    if (values.length === 0)
      throw new ToolFailure('invalid', 'values must list at least one option.')
    this.deps.acted?.(sessionId, await this.centre(sessionId, backend), true)
    const { object } = await this.send<{ object: { objectId?: string } }>(
      sessionId,
      'DOM.resolveNode',
      { backendNodeId: backend },
    )
    if (!object?.objectId) {
      throw new ToolFailure(
        'stale_ref',
        'That element is no longer on the page. Take a new snapshot.',
      )
    }
    const result = await this.send<{
      result?: { value?: string | null }
      exceptionDetails?: { exception?: { description?: string } }
    }>(sessionId, 'Runtime.callFunctionOn', {
      objectId: object.objectId,
      functionDeclaration: `function (wanted) {
        if (this.tagName !== 'SELECT') return 'not a select element'
        const options = [...this.options]
        const chosen = options.filter((option) => wanted.includes(option.value) || wanted.includes(option.label) || wanted.includes(option.text))
        if (chosen.length === 0) return 'no option matches ' + wanted.join(', ') + '; the options are: ' + options.map((option) => option.value).join(', ')
        if (!this.multiple) {
          this.value = chosen[0].value
        } else {
          for (const option of options) option.selected = chosen.includes(option)
        }
        this.dispatchEvent(new Event('input', { bubbles: true }))
        this.dispatchEvent(new Event('change', { bubbles: true }))
        return null
      }`,
      arguments: [{ value: values }],
      returnByValue: true,
    })
    const refusal = result.result?.value
    if (refusal) {
      throw new ToolFailure(
        'invalid',
        `${describe(args, 'The element')} could not take those values: ${refusal}.`,
      )
    }
    return this.afterAction(
      sessionId,
      page,
      `Selected ${values.map((value) => JSON.stringify(value)).join(', ')} in ${describe(args, 'the element')}.`,
    )
  }

  private async inspectUploadTarget(
    sessionId: string,
    args: Record<string, unknown>,
    fileCount: number,
  ): Promise<{ url: string; site: string; origin: string }> {
    const page = this.pageOf(sessionId)
    const contents = this.contentsOf(sessionId)
    const url = contents.getURL()
    const site = siteOf(url)
    const parsed = URL.parse(url)
    if (!site || !parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      throw new ToolFailure('invalid', 'Open an http(s) page before uploading files.')
    }
    await this.resolveUploadElement(sessionId, page, args, fileCount)
    return { url, site, origin: parsed.origin }
  }

  /**
   * 通过 `ref` 或 CSS `selector` 定位目标 `<input type="file">` 控件（支持隐藏控件、开放 Shadow DOM、
   * 同源 iframe 与关联 `<label>`），校验控件类型、可用性与 `multiple` 属性。
   */
  private async resolveUploadElement(
    sessionId: string,
    page: PageState,
    args: Record<string, unknown>,
    fileCount: number,
  ): Promise<{ backendNodeId?: number; objectId?: string }> {
    const hasRef = typeof args.ref === 'string' && args.ref.trim() !== ''
    const selector = typeof args.selector === 'string' ? args.selector.trim() : ''
    if (hasRef && selector !== '') {
      throw new ToolFailure('invalid', 'Give ref or selector, not both.')
    }
    if (!hasRef && selector === '') {
      throw new ToolFailure('invalid', 'Give ref or selector to locate the file input.')
    }
    const targetLabel = hasRef
      ? describe(args, 'The element')
      : describe(args, `selector ${JSON.stringify(selector)}`)

    let backendNodeId: number | undefined
    let objectId: string | undefined

    if (hasRef) {
      backendNodeId = this.resolveRef(page, String(args.ref))
      const resolved = await this.send<{ object?: { objectId?: string } }>(
        sessionId,
        'DOM.resolveNode',
        { backendNodeId },
      )
      objectId = resolved.object?.objectId
      if (!objectId) {
        throw new ToolFailure(
          'stale_ref',
          'That element is no longer on the page. Take a new snapshot.',
        )
      }
    } else {
      const evaluated = await this.send<{
        result?: { type?: string; subtype?: string; value?: unknown; objectId?: string }
        exceptionDetails?: { exception?: { description?: string }; text?: string }
      }>(sessionId, 'Runtime.evaluate', {
        expression: `(() => {
          const sel = ${JSON.stringify(selector)};
          try { document.querySelector(sel); } catch (e) { return 'INVALID_SELECTOR:' + (e && e.message ? e.message : String(e)); }
          const find = (root, depth) => {
            if (!root || depth > 4) return null;
            let hit = null;
            try { hit = root.querySelector(sel); } catch {}
            if (hit) return hit;
            const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
            for (let i = 0; i < all.length; i++) {
              const node = all[i];
              if (node.shadowRoot) {
                const inside = find(node.shadowRoot, depth + 1);
                if (inside) return inside;
              }
              if (node.tagName === 'IFRAME') {
                try {
                  if (node.contentDocument) {
                    const inside = find(node.contentDocument, depth + 1);
                    if (inside) return inside;
                  }
                } catch {}
              }
            }
            return null;
          };
          const found = find(document, 0);
          if (!found) return 'NOT_FOUND';
          if (found.tagName === 'LABEL' && found.control && found.control.tagName === 'INPUT' && found.control.type === 'file') {
            return found.control;
          }
          return found;
        })()`,
        returnByValue: false,
      })
      if (evaluated.exceptionDetails) {
        const detail =
          evaluated.exceptionDetails.exception?.description ??
          evaluated.exceptionDetails.text ??
          'Selector evaluation failed.'
        throw new ToolFailure('invalid', `Could not evaluate selector "${selector}": ${detail}`)
      }
      const rawValue = evaluated.result?.value
      if (typeof rawValue === 'string') {
        if (rawValue.startsWith('INVALID_SELECTOR:')) {
          throw new ToolFailure(
            'invalid',
            `Invalid CSS selector "${selector}": ${rawValue.slice('INVALID_SELECTOR:'.length).trim()}`,
          )
        }
        if (rawValue === 'NOT_FOUND') {
          throw new ToolFailure(
            'invalid',
            `No element matched selector "${selector}". Check the page or take a snapshot to locate the <input type="file"> element.`,
          )
        }
      }
      objectId = evaluated.result?.objectId
      if (!objectId) {
        throw new ToolFailure(
          'invalid',
          `No element matched selector "${selector}". Check the page or take a snapshot to locate the <input type="file"> element.`,
        )
      }
    }

    const inspect = await this.send<{
      result?: {
        value?: {
          ok: boolean
          viaLabel?: boolean
          multiple?: boolean
          disabled?: boolean
          tag?: string
          type?: string
        }
      }
      exceptionDetails?: { exception?: { description?: string } }
    }>(sessionId, 'Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: `function () {
        const isLabel = this.tagName === 'LABEL' && this.control
        const el = isLabel ? this.control : this
        const tag = el && el.tagName ? el.tagName.toLowerCase() : 'element'
        const type = el && typeof el.type === 'string' ? el.type.toLowerCase() : ''
        if (tag !== 'input' || type !== 'file') {
          return { ok: false, tag, type }
        }
        return {
          ok: true,
          viaLabel: Boolean(isLabel && el !== this),
          multiple: Boolean(el.multiple),
          disabled: Boolean(el.disabled),
        }
      }`,
      returnByValue: true,
    })
    if (inspect.exceptionDetails) {
      throw new ToolFailure(
        'invalid',
        inspect.exceptionDetails.exception?.description ?? 'Could not inspect the target element.',
      )
    }
    const info = inspect.result?.value
    if (!info?.ok) {
      const foundTag = info?.tag
        ? `<${info.tag}${info.type ? ` type="${info.type}"` : ''}>`
        : 'a non-input element'
      throw new ToolFailure(
        'invalid',
        `${targetLabel} matched ${foundTag}, not a file input (<input type="file">). Pass the ref of a file input or a CSS selector such as "input[type=file]".`,
      )
    }
    if (info.disabled) {
      throw new ToolFailure('invalid', `${targetLabel} is disabled and cannot accept files.`)
    }
    if (fileCount > 1 && !info.multiple) {
      throw new ToolFailure(
        'invalid',
        `${targetLabel} only accepts a single file (missing the "multiple" attribute). Upload one file at a time.`,
      )
    }

    if (info.viaLabel) {
      const control = await this.send<{ result?: { objectId?: string } }>(
        sessionId,
        'Runtime.callFunctionOn',
        {
          objectId,
          functionDeclaration: 'function () { return this.control }',
          returnByValue: false,
        },
      )
      if (!control.result?.objectId) {
        throw new ToolFailure(
          'stale_ref',
          'That file input is no longer on the page. Take a new snapshot.',
        )
      }
      objectId = control.result.objectId
      backendNodeId = undefined
    }

    if (backendNodeId === undefined && objectId) {
      const described = await this.send<{ node?: { backendNodeId?: number } }>(
        sessionId,
        'DOM.describeNode',
        { objectId },
      ).catch(() => null)
      if (typeof described?.node?.backendNodeId === 'number') {
        backendNodeId = described.node.backendNodeId
      }
    }

    return {
      ...(backendNodeId !== undefined ? { backendNodeId } : {}),
      ...(objectId !== undefined ? { objectId } : {}),
    }
  }

  private async uploadFile(
    sessionId: string,
    args: Record<string, unknown>,
  ): Promise<BrowserCallResult> {
    const page = this.pageOf(sessionId)
    const contents = this.contentsOf(sessionId)
    const ctx = this.context.getStore()
    const uploadCtx = ctx && ctx.sessionId === sessionId ? ctx.upload : undefined
    let files: BrowserUploadFileInfo[]
    if (uploadCtx) {
      const parsed = URL.parse(contents.getURL())
      const currentOrigin =
        parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
          ? parsed.origin
          : null
      if (!currentOrigin || currentOrigin !== uploadCtx.approvedOrigin) {
        throw new ToolFailure(
          'not_allowed',
          'The page navigated to a different site while waiting for upload approval. Call browser_upload_file again to request approval for the new page.',
        )
      }
      files = uploadCtx.files
    } else {
      const rawPaths = Array.isArray(args.paths)
        ? args.paths.filter((p): p is string => typeof p === 'string' && p.trim() !== '')
        : []
      if (rawPaths.length === 0) {
        throw new ToolFailure('invalid', 'paths must list at least one local file path.')
      }
      files = rawPaths.map((p) => ({ path: p, name: path.basename(p) || p, size: 0 }))
    }

    const target = await this.resolveUploadElement(sessionId, page, args, files.length)
    this.deps.acted?.(
      sessionId,
      target.backendNodeId !== undefined
        ? await this.centre(sessionId, target.backendNodeId)
        : null,
      false,
    )
    const filePaths = files.map((file) => file.path)
    if (uploadCtx?.verifyFiles) {
      await uploadCtx.verifyFiles()
    }
    await this.send(
      sessionId,
      'DOM.setFileInputFiles',
      target.backendNodeId !== undefined
        ? { files: filePaths, backendNodeId: target.backendNodeId }
        : { files: filePaths, objectId: target.objectId },
    )
    const what = describe(
      args,
      typeof args.selector === 'string' && args.selector.trim() !== ''
        ? `selector ${JSON.stringify(args.selector.trim())}`
        : 'the file input',
    )
    const settled = await this.afterAction(
      sessionId,
      page,
      `Attached ${files.map((file) => JSON.stringify(file.name)).join(', ')} to ${what}.`,
    )
    return {
      text: settled.text,
      value: { ...settled.value, files },
    }
  }

  private async screenshot(
    sessionId: string,
    args: Record<string, unknown>,
  ): Promise<BrowserCallResult> {
    const page = this.pageOf(sessionId)
    const fullPage = args.full_page === true
    let clip: { x: number; y: number; width: number; height: number } | null = null
    let what = 'the page'
    if (args.ref !== undefined) {
      const backend = this.resolveRef(page, String(args.ref))
      await this.send(sessionId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: backend }).catch(
        () => {},
      )
      // 将元素包围盒换算到顶层文档坐标系（使用顶层窗口的滚动偏移），保证跨同源 iframe 截图裁剪准确。
      const box = await this.onElement<{
        x: number
        y: number
        width: number
        height: number
      }>(
        sessionId,
        backend,
        `function () {
          const rect = this.getBoundingClientRect()
          let x = rect.x
          let y = rect.y
          let view = window
          for (let depth = 0; depth < 8 && view !== window.top; depth++) {
            const frame = view.frameElement
            if (!frame) break
            const outer = frame.getBoundingClientRect()
            x += outer.x
            y += outer.y
            const parentView = frame.ownerDocument.defaultView
            if (!parentView) break
            view = parentView
          }
          return { x: x + view.scrollX, y: y + view.scrollY, width: rect.width, height: rect.height }
        }`,
      )
      if (box.width <= 0 || box.height <= 0) {
        throw new ToolFailure('invalid', 'That element has no box to capture.')
      }
      clip = box
      what = describe(args, 'the element')
    } else if (fullPage) {
      const metrics = await this.send<{ cssContentSize?: { width?: number; height?: number } }>(
        sessionId,
        'Page.getLayoutMetrics',
      )
      const width = Math.max(1, Math.round(metrics.cssContentSize?.width ?? 0))
      const height = Math.min(
        MAX_PAGE_HEIGHT,
        Math.max(1, Math.round(metrics.cssContentSize?.height ?? 0)),
      )
      clip = { x: 0, y: 0, width, height }
      what = 'the whole page'
    }
    const ratio = await this.devicePixelRatio(sessionId)
    if (!clip) {
      // The viewport is the clip when none was asked for, so its longer side caps too.
      const view = await this.viewport(sessionId)
      const longest = Math.max(view.width, view.height) * ratio
      if (longest > MAX_SHOT_SIDE) {
        clip = { x: view.x, y: view.y, width: view.width, height: view.height }
      }
    }
    const longest = clip ? Math.max(clip.width, clip.height) * ratio : 0
    const scale = clip && longest > MAX_SHOT_SIDE ? MAX_SHOT_SIDE / longest : 1
    const capture = (): Promise<{ data: string }> =>
      this.send<{ data: string }>(sessionId, 'Page.captureScreenshot', {
        format: 'jpeg',
        quality: SCREENSHOT_JPEG_QUALITY,
        fromSurface: true,
        ...(clip
          ? {
              clip: { ...clip, scale },
              // The viewport clip stays as the user sees it; the others reach past it.
              captureBeyondViewport: args.ref !== undefined || fullPage,
            }
          : { captureBeyondViewport: false }),
      })
    // Wait for control before covering the page so takeover pauses never leave a still over it.
    await this.gate(sessionId)
    await this.checkTabOrigin(sessionId, 'browser_take_screenshot', 'after')
    const tab = this.tabOf(sessionId)
    const signal = this.signalOf(sessionId)
    const captured =
      tab !== null && this.deps.steady
        ? await this.deps.steady(tab, capture, signal ? { signal } : undefined)
        : await capture()
    await this.checkTabOrigin(sessionId, 'browser_take_screenshot', 'after')
    const contents = this.contentsOf(sessionId)
    return {
      text: `Took a screenshot of ${what} at ${contents.getURL() || 'about:blank'}.`,
      value: { url: contents.getURL(), title: contents.getTitle() },
      image: captured.data,
      imageMimeType: 'image/jpeg',
    }
  }

  private async devicePixelRatio(sessionId: string): Promise<number> {
    try {
      const result = await this.send<{ result?: { value?: number } }>(
        sessionId,
        'Runtime.evaluate',
        { expression: 'window.devicePixelRatio', returnByValue: true },
      )
      const ratio = result.result?.value
      return typeof ratio === 'number' && ratio > 0 ? ratio : 1
    } catch {
      return 1
    }
  }

  private async waitFor(
    sessionId: string,
    args: Record<string, unknown>,
  ): Promise<BrowserCallResult> {
    const page = this.pageOf(sessionId)
    const text = args.text === undefined ? undefined : String(args.text)
    const gone = args.text_gone === undefined ? undefined : String(args.text_gone)
    const seconds = args.time === undefined ? undefined : Number(args.time)
    if (text === undefined && gone === undefined && seconds === undefined) {
      throw new ToolFailure('invalid', 'Give text, text_gone or time to wait for.')
    }
    if (seconds !== undefined && (!Number.isFinite(seconds) || seconds < 0 || seconds > 30)) {
      throw new ToolFailure('invalid', 'time must be 0 to 30 seconds.')
    }
    const deadline = Date.now() + (seconds ?? 30) * 1000
    if (text !== undefined || gone !== undefined) {
      let seen: boolean
      let checkedNav = page.nav
      for (;;) {
        if (page.nav !== checkedNav) {
          await this.checkTabOrigin(sessionId, 'browser_wait_for', 'after')
          checkedNav = page.nav
        }
        const body = await this.pageText(sessionId)
        seen = text !== undefined ? body.includes(text) : !body.includes(gone!)
        if (seen || Date.now() >= deadline) break
        await this.gate(sessionId)
        await sleep(100)
      }
      if (!seen) {
        throw new ToolFailure(
          'timeout',
          text !== undefined
            ? `"${text}" did not appear within ${seconds ?? 30} s.`
            : `"${gone}" was still on the page after ${seconds ?? 30} s.`,
        )
      }
    } else {
      const until = Date.now() + (seconds ?? 0) * 1000
      while (Date.now() < until) {
        await this.gate(sessionId)
        await sleep(Math.min(100, Math.max(1, until - Date.now())))
      }
    }
    await this.checkTabOrigin(sessionId, 'browser_wait_for', 'after')
    const contents = this.contentsOf(sessionId)
    const { outline } = await this.capture(sessionId, page)
    await this.checkTabOrigin(sessionId, 'browser_wait_for', 'after')
    return {
      text:
        text !== undefined
          ? `"${text}" appeared.`
          : gone !== undefined
            ? `"${gone}" left the page.`
            : `Waited ${seconds ?? 0} s.`,
      value: { url: contents.getURL(), title: contents.getTitle(), snapshot: outline },
    }
  }

  private async pageText(sessionId: string): Promise<string> {
    const result = await this.send<{ result?: { value?: string } }>(sessionId, 'Runtime.evaluate', {
      expression: 'document.body ? document.body.innerText : ""',
      returnByValue: true,
    })
    return result.result?.value ?? ''
  }

  private async consoleMessages(
    sessionId: string,
    args: Record<string, unknown>,
  ): Promise<BrowserCallResult> {
    const page = this.pageOf(sessionId)
    const since = args.since_navigation === true
    const messages = page.console
      .filter((message) => !since || message.nav === page.nav)
      .map(({ level, text, url, line }) => ({ level, text, url, line }))
    return {
      text:
        messages.length === 0
          ? 'No console messages.'
          : `${messages.length} console message${messages.length === 1 ? '' : 's'}, oldest first.`,
      value: { messages },
    }
  }

  private async networkRequests(
    sessionId: string,
    args: Record<string, unknown>,
  ): Promise<BrowserCallResult> {
    const page = this.pageOf(sessionId)
    const since = args.since_navigation === true
    const requests = page.requests
      .filter((request) => !since || request.nav === page.nav)
      .map(({ method, url, status, type, size }) => ({ method, url, status, type, size }))
    return {
      text:
        requests.length === 0
          ? 'No network requests.'
          : `${requests.length} network request${requests.length === 1 ? '' : 's'}, oldest first.`,
      value: { requests },
    }
  }

  private async evaluate(
    sessionId: string,
    args: Record<string, unknown>,
  ): Promise<BrowserCallResult> {
    const page = this.pageOf(sessionId)
    const source = String(args.function ?? '')
    if (source.trim() === '') throw new ToolFailure('invalid', 'function must be JavaScript.')
    let objectId: string | undefined
    if (args.ref !== undefined) {
      const backend = this.resolveRef(page, String(args.ref))
      const resolved = await this.send<{ object: { objectId?: string } }>(
        sessionId,
        'DOM.resolveNode',
        { backendNodeId: backend },
      )
      objectId = resolved.object.objectId
      if (!objectId) {
        throw new ToolFailure(
          'stale_ref',
          'That element is no longer on the page. Take a new snapshot.',
        )
      }
    } else {
      const global = await this.send<{ result?: { objectId?: string } }>(
        sessionId,
        'Runtime.evaluate',
        { expression: 'globalThis' },
      )
      objectId = global.result?.objectId
      if (!objectId) throw new ToolFailure('invalid', 'The page did not answer.')
    }
    const result = await this.send<{
      result?: { value?: unknown; unserializableValue?: string; description?: string }
      exceptionDetails?: { exception?: { description?: string }; text?: string }
    }>(sessionId, 'Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: source,
      returnByValue: true,
      awaitPromise: true,
    })
    if (result.exceptionDetails) {
      const detail =
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'Error'
      throw new ToolFailure('invalid', `The function failed: ${detail}`)
    }
    const raw = result.result?.value
    let json: string
    try {
      json = JSON.stringify(raw ?? null) ?? 'null'
    } catch {
      json = String(raw)
    }
    if (!json) json = 'null'
    if (Buffer.byteLength(json, 'utf8') > MAX_VALUE_BYTES) {
      json = `${json.slice(0, MAX_VALUE_BYTES)}\n… the value was longer than 64 KB`
    }
    await this.checkTabOrigin(sessionId, 'browser_evaluate', 'after')
    const contents = this.contentsOf(sessionId)
    return {
      text: `Ran the function on ${contents.getURL() || 'about:blank'}.`,
      value: { value: json },
    }
  }
}

function argumentText(argument: Record<string, unknown>): string {
  const value = argument.value
  if (value !== undefined) return typeof value === 'string' ? value : JSON.stringify(value)
  if (argument.unserializableValue !== undefined) return String(argument.unserializableValue)
  if (argument.description !== undefined) return String(argument.description)
  return String(argument.type ?? '')
}

/** A console message's level, in Chrome's words. */
function consoleLevel(type: unknown): string {
  switch (type) {
    case 'warning':
      return 'warn'
    case 'startGroup':
    case 'startGroupCollapsed':
    case 'endGroup':
    case 'debug':
    case 'verbose':
      return 'debug'
    case 'error':
    case 'assert':
      return 'error'
    case 'info':
      return 'info'
    default:
      return 'log'
  }
}

function describe(args: Record<string, unknown>, fallback: string): string {
  const element = args.element
  if (typeof element === 'string' && element.trim() !== '') return `"${element.trim()}"`
  const ref = args.ref
  return typeof ref === 'string' ? `ref ${ref}` : fallback
}

function clickButton(value: unknown): string {
  if (value === undefined) return 'left'
  if (value === 'left' || value === 'right' || value === 'middle') return value
  throw new ToolFailure('invalid', 'button must be left, right or middle.')
}

function buttonMask(button: string): number {
  return button === 'right' ? 2 : button === 'middle' ? 4 : 1
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

function stripFragment(url: string): string {
  const hash = url.indexOf('#')
  return hash === -1 ? url : url.slice(0, hash)
}
