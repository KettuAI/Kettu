// Kettu 内置 MCP 服务的 20 个浏览器工具定义、参数校验、审批门禁与主进程转发封装。

import { homedir } from 'node:os'
import path from 'node:path'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import type {
  BrowserCallAnswer,
  BrowserCallRequest,
  BrowserCallResult,
  BrowserScreenshotMimeType,
  BrowserToolErrorCode,
  BrowserToolName,
  BrowserUploadApprovalRequest,
} from '@shared/browser'
import {
  BROWSER_TAB_ACTIONS,
  BROWSER_TOOL_NAMES,
  isBrowserForwardPort,
  isBrowserScreenshotMimeType,
  loopbackForward,
  MAX_COMPANION_FORWARDS,
  MAX_PAGE_SIDE,
  MAX_SESSION_TABS,
  MAX_UPLOAD_FILES,
  MAX_UPLOAD_PATH_CHARS,
  MAX_UPLOAD_SELECTOR_CHARS,
  MIN_PAGE_SIDE,
  ORIGIN_WAIT_MS,
  PAGE_SIZE_NAMES,
  PAGE_SIZES,
  pageSizeOf,
} from '@shared/browser'
import {
  CONTROL_STEPS,
  CONTROL_WAIT_MS,
  isControlStep,
  type SurfaceAccessAnswer,
} from '@shared/control'
import { imageType } from '../media'
import type { Caller } from './tools'

/** A navigation and everything that waits on one. */
export const NAVIGATION_TIMEOUT_MS = 30_000
/** The other acting tools. */
export const ACTION_TIMEOUT_MS = 10_000
/** Above `browser_wait_for`'s own time, so the page answers it before this does. */
export const WAIT_EXTRA_MS = 5_000
export const MAX_WAIT_SECONDS = 30
const MAX_TEXT_CHARS = 20_000
const MAX_SCRIPT_CHARS = 20_000
const MAX_VALUES = 50
const MAX_REASON_CHARS = 500

export type BrowserToolDeps = {
  /** Runs a call on main, which drives the session's page; `caller` is the calling session. */
  call(request: BrowserCallRequest, caller: string): Promise<BrowserCallAnswer>
  /** The session whose page a call drives: a subagent's calls use the session it runs under. */
  pageOf(sessionId: string): string | null
  /** The project of the session whose page a call drives; '' when it has none to name. */
  projectOf(sessionId: string): string
  /** 会话工作目录（优先 worktree，其次项目目录），用于解析 `browser_upload_file` 中的相对本地路径。 */
  folderOf?(sessionId: string): string | null
  /** 判断目标会话是否为隔离 Bot 工作会话（强制锁定内置浏览器，禁止切换或操控外部桌面浏览器）。 */
  isolated?(sessionId: string): boolean
  /** How a tab the user opened is allowed; without it every such tab is refused. */
  access?: BrowserAccessDeps
}

/** What lets the agent use a tab the user opened in the session's browser. */
export interface BrowserAccessDeps {
  /** Full access uses a tab of the user's without asking (also true for relaxed surface access). */
  fullAccess(sessionId: string): boolean
  /** Whether Kettu's shared gate lets the session upload local files without a card (Full access). */
  uploadDirect?(sessionId: string): boolean
  /** Asks the user in the thread whether the agent may use their tab. */
  ask(sessionId: string, tab: { id: string; title: string }): Promise<SurfaceAccessAnswer>
  /** 在会话流中发起交互审批卡，确认是否允许首次跨 Profile 切换至指定外部浏览器目标。 */
  askTarget?(sessionId: string, target: { id: string; name: string }): Promise<SurfaceAccessAnswer>
  /** Asks in the thread whether the page may get these local files (every mode below Full access). */
  askUpload?(sessionId: string, upload: BrowserUploadApprovalRequest): Promise<SurfaceAccessAnswer>
  /** Full access let the agent use a tab of the user's without asking. */
  used(sessionId: string, title: string): void
  /** The user referenced the tab in a message to the session, which allows it. */
  shared(sessionId: string, tabId: string): boolean
}

// The longest page title a card shows of a tab the browser named.
const MAX_TAB_TITLE = 200

type Schema = Record<string, unknown>

interface ObjectSchema {
  [key: string]: unknown
  type: 'object'
  properties: Record<string, Schema>
  required: string[]
}

const REF: Schema = {
  type: 'string',
  pattern: '^e[0-9]+$',
  description: 'The ref a snapshot gave an element, such as e12.',
}
const ELEMENT: Schema = {
  type: 'string',
  maxLength: 200,
  description: 'What the ref points at in words, such as "Sign in button"; the ref decides.',
}
const SINCE: Schema = {
  type: 'boolean',
  default: false,
  description: 'Only what this document has logged, not what earlier ones did.',
}

function object(properties: Record<string, Schema>, required: string[] = []): ObjectSchema {
  return { type: 'object', properties, required, additionalProperties: false }
}

const ERROR_CODES: BrowserToolErrorCode[] = [
  'user_has_control',
  'stopped',
  'not_allowed',
  'needs_allow',
  'stale_ref',
  'timeout',
  'navigation_failed',
  'no_page',
  'invalid',
  'unavailable',
]

// The message too, since the agents give the model the structured value rather than the text.
const ERROR = object({ code: { type: 'string', enum: ERROR_CODES }, message: { type: 'string' } }, [
  'code',
  'message',
])

const PAGE = {
  url: { type: 'string', description: 'The address the page shows.' },
  title: { type: ['string', 'null'], description: "The page's title." },
  snapshot: { type: 'string', description: 'The page outline after the action settled.' },
}

// `browser_navigate` 额外返回主文档 HTTP 状态码，需显式声明以通过严格 MCP outputSchema 校验（#4273）。
const NAVIGATE_PAGE = {
  ...PAGE,
  status: {
    type: ['integer', 'null'],
    description: 'The HTTP status of the main document, when known.',
  },
}

function output(
  properties: Record<string, Schema>,
  required: string[] = Object.keys(properties),
): Tool['outputSchema'] {
  return { type: 'object', anyOf: [object(properties, required), ERROR] }
}

const READ_ONLY = { readOnlyHint: true } as const

function sizeText(name: keyof typeof PAGE_SIZES): string {
  return `${PAGE_SIZES[name].width} × ${PAGE_SIZES[name].height}`
}

/**
 * The tools that only read a page, which run without the agent's own permission prompt: they read
 * the agent's own tabs, and on a tab the user opened Kettu asks them in its own card instead.
 */
export const BROWSER_READ_TOOLS: readonly BrowserToolName[] = [
  'browser_targets',
  'browser_snapshot',
  'browser_take_screenshot',
  'browser_wait_for',
  'browser_console_messages',
  'browser_network_requests',
]

/** 自带 Kettu 强制安全审批卡的浏览器工具（在所有权限模式下均走 Kettu 审批卡把关，不叠加 Agent 通用权限卡）。 */
export const BROWSER_ASKING_TOOLS: readonly BrowserToolName[] = ['browser_upload_file']

/** 仅在 Auto 模式下自动放行的本地浏览器调试工具（导航仅限本地开发服务，用户标签页与首次跨 Profile 切换另由 Kettu 授权卡把关）。 */
export const BROWSER_AUTO_MODE_TOOLS: readonly BrowserToolName[] = [
  'browser_select_target',
  'browser_navigate',
  'browser_navigate_back',
  'browser_reload',
  'browser_click',
  'browser_type',
  'browser_press_key',
  'browser_scroll',
  'browser_select_option',
  'browser_evaluate',
  'browser_ask_user',
  'browser_tabs',
  'browser_resize',
]

const BROWSER_ENGINE_ENUM = ['builtin', 'extension', 'autoconnect'] as const

const CURRENT_BROWSER_TARGET = object(
  {
    id: {
      type: ['string', 'null'],
      description:
        'Target ID ("builtin", "autoconnect", an extension instance ID, or null when offline).',
    },
    engine: {
      type: 'string',
      enum: [...BROWSER_ENGINE_ENUM],
      description: 'Effective browser engine bound to this session.',
    },
    name: { type: 'string', description: 'Display name of the bound browser target.' },
    profileName: {
      type: ['string', 'null'],
      description: 'External browser profile name, or null when not applicable.',
    },
    browserId: {
      type: ['string', 'null'],
      description:
        'Normalized browser type (e.g. chrome, edge, brave, arc, dia, vivaldi), or null.',
    },
    browserName: {
      type: ['string', 'null'],
      description: 'Browser display name (e.g. Google Chrome), or null for Kettu built-in.',
    },
    mode: {
      type: 'string',
      enum: [...BROWSER_ENGINE_ENUM],
      description: 'Connection mode of the bound target.',
    },
    online: { type: 'boolean', description: 'Whether the bound target is currently available.' },
  },
  ['id', 'engine', 'name', 'profileName', 'browserId', 'browserName', 'mode', 'online'],
)

const EXTERNAL_BROWSER_TARGET = object(
  {
    id: { type: 'string', description: 'Stable target ID to pass to browser_select_target.' },
    name: { type: 'string', description: 'Display name (e.g. "Google Chrome · test2").' },
    profileName: {
      type: ['string', 'null'],
      description: 'Browser profile name, or null for Chrome direct.',
    },
    browserId: {
      type: ['string', 'null'],
      description:
        'Normalized browser type (e.g. chrome, edge, brave, arc, dia, vivaldi, chromium).',
    },
    browserName: { type: 'string', description: 'Browser brand display name.' },
    browserVersion: {
      type: ['string', 'null'],
      description: 'Browser version when reported.',
    },
    mode: {
      type: 'string',
      enum: ['extension', 'autoconnect'],
      description: 'Connection mode: extension (Native Messaging) or autoconnect (Chrome direct).',
    },
    extensionVersion: {
      type: ['string', 'null'],
      description: 'Connected Kettu Browser Extension version, or null for Chrome direct.',
    },
    online: {
      type: 'boolean',
      description: 'Whether this external target is currently connected and online.',
    },
    isDefault: {
      type: 'boolean',
      description: 'Whether this target is the global default external browser target.',
    },
    activeTabs: {
      type: 'integer',
      description: 'Number of active Kettu-attached or Kettu-grouped tabs in this target.',
    },
    current: {
      type: 'boolean',
      description: 'Whether this target is currently bound to this session.',
    },
  },
  [
    'id',
    'name',
    'profileName',
    'browserId',
    'browserName',
    'browserVersion',
    'mode',
    'extensionVersion',
    'online',
    'isDefault',
    'activeTabs',
    'current',
  ],
)

const TAB = object(
  {
    index: { type: 'integer' },
    url: { type: 'string' },
    title: { type: 'string' },
    current: { type: 'boolean', description: 'Your current tab, which your other tools act on.' },
    released: { type: 'boolean', description: 'Released to save memory; it loads when selected.' },
    yours: {
      type: 'boolean',
      description:
        'You opened it. A tab the user opened needs their allow: your first call on it asks them.',
    },
    usable: { type: 'boolean', description: 'You may act on it now.' },
  },
  ['index', 'url', 'title', 'current', 'released'],
)

export const BROWSER_TOOLS: Tool[] = [
  {
    name: 'browser_targets',
    title: 'Browser targets',
    description:
      'Lists this session’s effective browser engine, currently bound target, whether this session ' +
      'is an isolated Bot work session restricted to Kettu’s built-in browser, and all connected ' +
      'external desktop browser profiles (Chrome, Edge, Brave, Arc, Dia, Vivaldi, Chromium via ' +
      'extension or Chrome direct) with their IDs, profile names, connection mode, extension ' +
      'version, online status, default external target flag and active tab count.',
    inputSchema: object({}),
    outputSchema: output({
      engine: {
        type: 'string',
        enum: [...BROWSER_ENGINE_ENUM],
        description: 'Effective browser engine currently used by this session.',
      },
      defaultEngine: {
        type: 'string',
        enum: [...BROWSER_ENGINE_ENUM],
        description: 'Global default browser engine configured in Kettu Settings.',
      },
      isolated: {
        type: 'boolean',
        description:
          'True when this is an isolated Bot work session restricted to Kettu built-in browser.',
      },
      currentTarget: CURRENT_BROWSER_TARGET,
      targets: {
        type: 'array',
        items: EXTERNAL_BROWSER_TARGET,
        description: 'Connected external desktop browser targets and profiles.',
      },
    }),
    annotations: { ...READ_ONLY },
  },
  {
    name: 'browser_select_target',
    title: 'Select browser target',
    description:
      'Switches this session’s bound browser target to a connected external desktop browser ' +
      'profile (matched by target ID, profile name or display name from browser_targets), back to ' +
      'Kettu’s built-in browser ("builtin"), to the global default external target ("default"), or ' +
      'to Chrome direct ("autoconnect"). The first switch to another external browser profile in a ' +
      'session asks the user to confirm unless in Full access; isolated Bot work sessions stay ' +
      'locked to Kettu’s built-in browser and cannot switch to external targets.',
    inputSchema: object(
      {
        target: {
          type: 'string',
          maxLength: 200,
          description:
            'Target ID from browser_targets, connected profile name or display name (e.g. "test2" ' +
            'or "Google Chrome · test2"), "builtin", "default", or "autoconnect".',
        },
      },
      ['target'],
    ),
    outputSchema: output({
      switched: {
        type: 'boolean',
        description:
          'True when the session binding changed; false when already bound to this target.',
      },
      engine: {
        type: 'string',
        enum: [...BROWSER_ENGINE_ENUM],
        description: 'Effective browser engine now bound to this session.',
      },
      isolated: {
        type: 'boolean',
        description:
          'True when this is an isolated Bot work session restricted to Kettu built-in browser.',
      },
      currentTarget: CURRENT_BROWSER_TARGET,
    }),
    annotations: { openWorldHint: false },
  },
  {
    name: 'browser_navigate',
    title: 'Navigate',
    description:
      'Opens a URL in the session browser, reusing your active tab, and returns a snapshot. Local ' +
      'dev servers open at once; other sites ask once. Use on demand for visible UI or ' +
      'interaction changes (deferring to AGENTS.md). External tabs close at turn end unless ' +
      'keep_open is true (or browser_tabs (action: "close")).',
    inputSchema: object(
      {
        url: { type: 'string', maxLength: 8_192, description: 'An absolute http(s) address.' },
        forward_ports: {
          type: 'array',
          items: { type: 'integer' },
          description: 'Extra local ports the page calls (e.g. API).',
        },
        keep_open: {
          type: 'boolean',
          description: 'Keep open after the turn in external browsers.',
        },
      },
      ['url'],
    ),
    outputSchema: output(NAVIGATE_PAGE),
    // Claude Code and agy 1.5.26+ defer MCP tools; checking a changed page should not need discovery.
    _meta: { 'anthropic/alwaysLoad': true, 'antigravity/alwaysLoad': true },
  },
  {
    name: 'browser_navigate_back',
    title: 'Go back',
    description: 'Goes back one page in the browser, and returns the page with a snapshot.',
    inputSchema: object({}),
    outputSchema: output(PAGE),
  },
  {
    name: 'browser_reload',
    title: 'Reload',
    description: 'Reloads the page in the browser, and returns it with a snapshot.',
    inputSchema: object({}),
    outputSchema: output(PAGE),
  },
  {
    name: 'browser_snapshot',
    title: 'Snapshot',
    description:
      'Returns the page as an outline of its accessibility tree, with a ref on each element ' +
      'you can act on: buttons, links, fields, options and the like.',
    inputSchema: object({}),
    outputSchema: output(PAGE),
    annotations: { ...READ_ONLY },
  },
  {
    name: 'browser_click',
    title: 'Click',
    description:
      'Clicks an element from the snapshot, at its visible centre, after scrolling it into ' +
      'view. A centre covered by another element fails and names it.',
    inputSchema: object(
      {
        ref: REF,
        element: ELEMENT,
        double: { type: 'boolean', default: false, description: 'Clicks twice.' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], default: 'left' },
      },
      ['ref'],
    ),
    outputSchema: output(PAGE),
    annotations: { openWorldHint: false },
  },
  {
    name: 'browser_type',
    title: 'Type',
    description:
      'Focuses a field from the snapshot, replaces what it holds with text, and with submit ' +
      'presses Enter. Slowly types one key at a time, for fields that react to keys.',
    inputSchema: object(
      {
        ref: REF,
        element: ELEMENT,
        text: { type: 'string', maxLength: MAX_TEXT_CHARS },
        submit: { type: 'boolean', default: false, description: 'Presses Enter after typing.' },
        slowly: {
          type: 'boolean',
          default: false,
          description: 'Types each character as a key press.',
        },
      },
      ['ref', 'text'],
    ),
    outputSchema: output(PAGE),
    annotations: { openWorldHint: false },
  },
  {
    name: 'browser_press_key',
    title: 'Press key',
    description:
      'Presses a key on the page, as a name such as Enter or ArrowDown, or a combination such ' +
      'as Control+A or Meta+ArrowLeft.',
    inputSchema: object(
      {
        key: {
          type: 'string',
          maxLength: 60,
          description: 'A key name or a combination such as Control+A.',
        },
      },
      ['key'],
    ),
    outputSchema: output(PAGE),
    annotations: { openWorldHint: false },
  },
  {
    name: 'browser_scroll',
    title: 'Scroll',
    description: 'Scrolls the page, or an element from the snapshot, by whole screens.',
    inputSchema: object(
      {
        ref: { ...REF, description: 'The element to scroll in; the page by default.' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: {
          type: 'number',
          exclusiveMinimum: 0,
          maximum: 50,
          default: 1,
          description: 'How many screens.',
        },
      },
      ['direction'],
    ),
    outputSchema: output(PAGE),
    annotations: { openWorldHint: false },
  },
  {
    name: 'browser_select_option',
    title: 'Select option',
    description:
      'Chooses options of a select element from the snapshot, by value, label or text, and ' +
      'fires input and change as a browser does.',
    inputSchema: object(
      {
        ref: REF,
        element: ELEMENT,
        values: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_VALUES,
          items: { type: 'string' },
          description: 'The values, labels or texts of the options to choose.',
        },
      },
      ['ref', 'values'],
    ),
    outputSchema: output(PAGE),
    annotations: { openWorldHint: false },
  },
  {
    name: 'browser_upload_file',
    title: 'Upload file',
    description:
      'Attaches one or more local files on this computer to a file input (<input type="file">) ' +
      'in Kettu’s built-in browser or Chrome direct (autoconnect) via CDP DOM.setFileInputFiles. ' +
      'Locate the input by snapshot ref or CSS selector (use selector for hidden inputs not in ' +
      'the snapshot). Every upload requires explicit user approval in a confirmation card showing ' +
      'the target site and local file list. Desktop extension mode and cross-host browsers do not ' +
      'support this tool; use browser_ask_user there or switch targets with browser_select_target.',
    inputSchema: object(
      {
        ref: {
          ...REF,
          description:
            'The ref a snapshot gave the file input (or its label), such as e12. Give ref or selector.',
        },
        selector: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_UPLOAD_SELECTOR_CHARS,
          description:
            'CSS selector for the <input type="file"> element (useful for hidden inputs not in the snapshot), such as "input[type=file]". Give ref or selector.',
        },
        element: ELEMENT,
        paths: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_UPLOAD_FILES,
          items: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_UPLOAD_PATH_CHARS,
          },
          description:
            'One or more local file paths on this computer (absolute, ~/, or relative to the session working directory) to upload.',
        },
      },
      ['paths'],
    ),
    outputSchema: output({
      ...PAGE,
      files: {
        type: 'array',
        items: object(
          {
            path: { type: 'string', description: 'Canonical local file path.' },
            name: { type: 'string', description: 'File name.' },
            size: { type: 'integer', description: 'File size in bytes.' },
          },
          ['path', 'name', 'size'],
        ),
        description: 'The local files attached to the file input.',
      },
    }),
    annotations: { openWorldHint: true },
  },
  {
    name: 'browser_take_screenshot',
    title: 'Screenshot',
    description:
      'Takes a screenshot of the page, of the whole page scrolled out, or of an element ' +
      'from the snapshot. The longer side is at most 2000 px.',
    inputSchema: object({
      ref: { ...REF, description: 'The element to capture; the viewport by default.' },
      full_page: {
        type: 'boolean',
        default: false,
        description: 'Captures the whole page, at most 8000 px high.',
      },
    }),
    outputSchema: output({
      url: PAGE.url,
      title: PAGE.title,
    }),
    annotations: { ...READ_ONLY },
  },
  {
    name: 'browser_wait_for',
    title: 'Wait for',
    description:
      'Waits for text to appear or to leave the page, or for a number of seconds, then returns ' +
      'a snapshot.',
    inputSchema: object({
      text: { type: 'string', maxLength: MAX_TEXT_CHARS, description: 'Waits until it shows.' },
      text_gone: { type: 'string', maxLength: MAX_TEXT_CHARS, description: 'Waits until it goes.' },
      time: {
        type: 'number',
        minimum: 0,
        maximum: MAX_WAIT_SECONDS,
        description: 'Seconds to wait, at most 30.',
      },
    }),
    outputSchema: output(PAGE),
    annotations: { ...READ_ONLY },
  },
  {
    name: 'browser_console_messages',
    title: 'Console messages',
    description:
      'Returns the page’s console messages, the last 200, without the values they were given ' +
      'beyond their text.',
    inputSchema: object({ since_navigation: SINCE }),
    outputSchema: output({
      messages: {
        type: 'array',
        items: object(
          {
            level: { type: 'string' },
            text: { type: 'string' },
            url: { type: 'string' },
            line: { type: 'integer' },
          },
          ['level', 'text', 'url', 'line'],
        ),
      },
    }),
    annotations: { ...READ_ONLY },
  },
  {
    name: 'browser_network_requests',
    title: 'Network requests',
    description:
      'Returns the page’s network requests, the last 300, with their method, address, status, ' +
      'type and size; no headers or bodies.',
    inputSchema: object({ since_navigation: SINCE }),
    outputSchema: output({
      requests: {
        type: 'array',
        items: object(
          {
            method: { type: 'string' },
            url: { type: 'string' },
            status: { type: ['integer', 'null'] },
            type: { type: 'string' },
            size: { type: ['integer', 'null'] },
          },
          ['method', 'url', 'status', 'type', 'size'],
        ),
      },
    }),
    annotations: { ...READ_ONLY },
  },
  {
    name: 'browser_evaluate',
    title: 'Evaluate',
    description:
      'Runs a JavaScript function on the page to inspect it, with the element from the ' +
      'snapshot as its argument when a ref is given, and returns its value as JSON, at most ' +
      '64 KB. For inspection: prefer the snapshot and the other tools for acting.',
    inputSchema: object(
      {
        function: {
          type: 'string',
          maxLength: MAX_SCRIPT_CHARS,
          description: 'A function’s source, such as "() => document.title".',
        },
        ref: { ...REF, description: 'Passes this element to the function.' },
      },
      ['function'],
    ),
    outputSchema: output({ value: { description: 'The function’s value, as JSON.' } }),
    annotations: { openWorldHint: true },
  },
  {
    name: 'browser_ask_user',
    title: 'Ask the user',
    description:
      'Asks the user to do a step on the page that only a person can do, such as signing in, ' +
      'entering a code sent to them or passing a human check, and waits until they press Done ' +
      'or Skip. The page is theirs while it waits. After Done it returns the page as they left ' +
      'it, with a snapshot. If it says the user is still doing the step, call it again.',
    inputSchema: object(
      {
        step: {
          type: 'string',
          enum: [...CONTROL_STEPS],
          description:
            'sign_in, code for a code sent to the user, check for a human check, or other.',
        },
        reason: {
          type: 'string',
          maxLength: MAX_REASON_CHARS,
          description: 'One or two sentences for the user: why you need it, and what you do next.',
        },
      },
      ['step', 'reason'],
    ),
    // 用户跳过（skipped）时不返回页面快照，因此仅将 outcome/url/title 标记为必填。
    outputSchema: output(
      {
        outcome: { type: 'string', enum: ['done', 'skipped'] },
        url: PAGE.url,
        title: PAGE.title,
        snapshot: PAGE.snapshot,
      },
      ['outcome', 'url', 'title'],
    ),
    annotations: { openWorldHint: false },
  },
  {
    name: 'browser_tabs',
    title: 'Tabs',
    description:
      'Lists the browser’s tabs, opens a blank one, switches to one or closes one. Your other ' +
      'browser tools act on your current tab; a tab you open or switch to becomes it, and a tab ' +
      'the user selects does not. Prefer reusing your active tab with browser_navigate instead ' +
      'of opening extra tabs with action "new". In external desktop browsers (including the Kettu ' +
      'tab group), temporary agent-opened tabs close automatically when your turn ends unless ' +
      'opened with keep_open: true or interacted with by the user; you can also close extra tabs ' +
      'early with action "close". Never close user-shared tabs unless disconnecting them is needed. ' +
      'Answers the tabs with their indexes.',
    inputSchema: object(
      {
        action: { type: 'string', enum: [...BROWSER_TAB_ACTIONS] },
        index: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_SESSION_TABS - 1,
          description:
            'The tab to select or close, from the list; close takes your current tab by default.',
        },
      },
      ['action'],
    ),
    outputSchema: output({ tabs: { type: 'array', items: TAB } }),
    annotations: { openWorldHint: false },
  },
  {
    name: 'browser_resize',
    title: 'Resize page',
    description:
      'Sets the size your page lays out at: desktop (at least 1280 px wide, automatically filling ' +
      `the panel’s height — the default, so no call is needed for normal desktop browsing), tablet ${sizeText('tablet')} or phone ${sizeText('phone')}, ` +
      'or a custom width and height for breakpoint checks (the built-in browser honors width and ' +
      'adapts height to fill the panel without bottom empty space). Tablet and phone lay it out as ' +
      'a fixed-aspect touch device with a mobile user agent. The size stays with the tab, and ' +
      'desktop keeps its logical width stable during your turn while height adapts to panel ' +
      'resizes. Returns the page with a snapshot.',
    inputSchema: object({
      size: { type: 'string', enum: [...PAGE_SIZE_NAMES] },
      width: {
        type: 'integer',
        minimum: MIN_PAGE_SIDE,
        maximum: MAX_PAGE_SIDE,
        description: 'In CSS pixels, with height, in place of size.',
      },
      height: {
        type: 'integer',
        minimum: MIN_PAGE_SIDE,
        maximum: MAX_PAGE_SIDE,
        description: 'In CSS pixels, with width, in place of size.',
      },
    }),
    outputSchema: output({
      size: { type: 'string', enum: [...PAGE_SIZE_NAMES, 'custom'] },
      width: { type: 'integer' },
      height: { type: 'integer' },
      mobile: { type: 'boolean', description: 'It lays out as a touch device.' },
      ...PAGE,
    }),
    annotations: { openWorldHint: false },
  },
]

const NAMES = new Set<string>(BROWSER_TOOL_NAMES)

export function isBrowserToolName(name: string): boolean {
  return NAMES.has(name)
}

type Args = Record<string, unknown>

/** An argument that does not fit its schema; its answer goes back as the tool error. */
class BrowserArgsError extends Error {
  constructor(readonly answer: BrowserCallAnswer) {
    super('Invalid arguments')
  }
}

function invalid(message: string): BrowserArgsError {
  return new BrowserArgsError({ error: { code: 'invalid', message } })
}

/** A call, checked as its schema says, ready for main. */
export interface BrowserCall {
  tool: BrowserToolName
  args: Args
}

function checked(name: BrowserToolName, value: unknown): BrowserCall {
  if (
    value !== undefined &&
    value !== null &&
    (typeof value !== 'object' || Array.isArray(value))
  ) {
    throw invalid('The arguments must be an object.')
  }
  const o = (value ?? {}) as Args
  const allowed: Record<BrowserToolName, string[]> = {
    browser_targets: [],
    browser_select_target: ['target'],
    browser_navigate: ['url', 'forward_ports', 'keep_open'],
    browser_navigate_back: [],
    browser_reload: [],
    browser_snapshot: [],
    browser_click: ['ref', 'element', 'double', 'button'],
    browser_type: ['ref', 'element', 'text', 'submit', 'slowly'],
    browser_press_key: ['key'],
    browser_scroll: ['ref', 'direction', 'amount'],
    browser_select_option: ['ref', 'element', 'values'],
    browser_upload_file: ['ref', 'selector', 'element', 'paths'],
    browser_take_screenshot: ['ref', 'full_page'],
    browser_wait_for: ['text', 'text_gone', 'time'],
    browser_console_messages: ['since_navigation'],
    browser_network_requests: ['since_navigation'],
    browser_evaluate: ['function', 'ref'],
    browser_ask_user: ['step', 'reason'],
    browser_tabs: ['action', 'index'],
    browser_resize: ['size', 'width', 'height'],
  }
  for (const key of Object.keys(o)) {
    if (!allowed[name].includes(key)) throw invalid(`Unknown argument ${key}.`)
  }
  const text = (key: string, required: boolean, max = MAX_TEXT_CHARS): string | undefined => {
    const given = o[key]
    if (given === undefined || given === null) {
      if (required) throw invalid(`${key} is needed.`)
      return undefined
    }
    if (typeof given !== 'string' || given.length > max) {
      throw invalid(`${key} must be text of at most ${max} characters.`)
    }
    return given
  }
  const flag = (key: string): boolean | undefined => {
    const given = o[key]
    if (given === undefined || given === null) return undefined
    if (typeof given !== 'boolean') throw invalid(`${key} must be true or false.`)
    return given
  }
  const ref = (required: boolean): string | undefined => {
    const given = o.ref
    if (given === undefined || given === null) {
      if (required) throw invalid('ref is needed.')
      return undefined
    }
    if (typeof given !== 'string' || !/^e[0-9]+$/.test(given)) {
      throw invalid('ref must be a ref such as e12.')
    }
    return given
  }
  const args: Args = {}
  switch (name) {
    case 'browser_select_target': {
      const target = text('target', true, 200)!.trim()
      if (target === '') throw invalid('target must not be empty.')
      args.target = target
      break
    }
    case 'browser_navigate': {
      const url = text('url', true, 8_192)!
      if (url.trim() === '') throw invalid('url must not be empty.')
      args.url = url
      // Strict-schema models often populate optional arrays with null or []; treat both as omitted.
      if (
        o.forward_ports !== undefined &&
        o.forward_ports !== null &&
        !(Array.isArray(o.forward_ports) && o.forward_ports.length === 0)
      ) {
        if (!Array.isArray(o.forward_ports) || o.forward_ports.length > MAX_COMPANION_FORWARDS) {
          throw invalid(`forward_ports must list 1 to ${MAX_COMPANION_FORWARDS} TCP ports.`)
        }
        if (!o.forward_ports.every(isBrowserForwardPort)) {
          throw invalid('forward_ports must contain whole port numbers from 1 to 65535.')
        }
        if (loopbackForward(url) === null) {
          throw invalid('forward_ports can only be used when opening a local dev server URL.')
        }
        args.forward_ports = [...new Set(o.forward_ports)]
      }
      const keepOpen = flag('keep_open')
      if (keepOpen !== undefined) args.keep_open = keepOpen
      break
    }
    case 'browser_click': {
      args.ref = ref(true)
      const element = text('element', false, 200)
      if (element !== undefined) args.element = element
      const double = flag('double')
      if (double !== undefined) args.double = double
      if (o.button !== undefined && o.button !== null) {
        if (typeof o.button !== 'string' || !['left', 'right', 'middle'].includes(o.button)) {
          throw invalid('button must be left, right or middle.')
        }
        args.button = o.button
      }
      break
    }
    case 'browser_type': {
      args.ref = ref(true)
      args.text = text('text', true)!
      const element = text('element', false, 200)
      if (element !== undefined) args.element = element
      const submit = flag('submit')
      if (submit !== undefined) args.submit = submit
      const slowly = flag('slowly')
      if (slowly !== undefined) args.slowly = slowly
      break
    }
    case 'browser_press_key': {
      const key = text('key', true, 60)!
      if (key.trim() === '') throw invalid('key must not be empty.')
      args.key = key
      break
    }
    case 'browser_scroll': {
      const element = ref(false)
      if (element !== undefined) args.ref = element
      if (
        typeof o.direction !== 'string' ||
        !['up', 'down', 'left', 'right'].includes(o.direction)
      ) {
        throw invalid('direction must be up, down, left or right.')
      }
      args.direction = o.direction
      if (o.amount !== undefined && o.amount !== null) {
        if (typeof o.amount !== 'number' || !(o.amount > 0) || o.amount > 50) {
          throw invalid('amount must be a number of screens from 0 to 50.')
        }
        args.amount = o.amount
      }
      break
    }
    case 'browser_select_option': {
      args.ref = ref(true)
      const element = text('element', false, 200)
      if (element !== undefined) args.element = element
      if (!Array.isArray(o.values) || o.values.length === 0 || o.values.length > MAX_VALUES) {
        throw invalid(`values must list 1 to ${MAX_VALUES} option values.`)
      }
      if (!o.values.every((item) => typeof item === 'string')) {
        throw invalid('values must be text.')
      }
      args.values = o.values
      break
    }
    case 'browser_upload_file': {
      const targetRef = ref(false)
      const rawSelector = text('selector', false, MAX_UPLOAD_SELECTOR_CHARS)
      const selector = rawSelector === undefined ? undefined : rawSelector.trim()
      if (rawSelector !== undefined && selector === '') {
        throw invalid('selector must not be empty.')
      }
      if (targetRef !== undefined && selector !== undefined) {
        throw invalid('Give ref or selector, not both.')
      }
      if (targetRef === undefined && selector === undefined) {
        throw invalid('Give ref or selector to locate the file input.')
      }
      if (targetRef !== undefined) args.ref = targetRef
      if (selector !== undefined) args.selector = selector
      const element = text('element', false, 200)
      if (element !== undefined) args.element = element
      if (!Array.isArray(o.paths) || o.paths.length === 0 || o.paths.length > MAX_UPLOAD_FILES) {
        throw invalid(`paths must list 1 to ${MAX_UPLOAD_FILES} local file paths.`)
      }
      const paths: string[] = []
      for (const item of o.paths) {
        if (typeof item !== 'string' || item.trim() === '' || item.length > MAX_UPLOAD_PATH_CHARS) {
          throw invalid(
            `Each path must be a non-empty string of at most ${MAX_UPLOAD_PATH_CHARS} characters.`,
          )
        }
        // eslint-disable-next-line no-control-regex
        if (/[\x00-\x1f\x7f]/.test(item)) {
          throw invalid('File paths must not contain control characters.')
        }
        paths.push(item)
      }
      args.paths = paths
      break
    }
    case 'browser_take_screenshot': {
      const element = ref(false)
      if (element !== undefined) args.ref = element
      const full = flag('full_page')
      if (full !== undefined) args.full_page = full
      break
    }
    case 'browser_wait_for': {
      const waiting = text('text', false)
      const gone = text('text_gone', false)
      if (waiting !== undefined) args.text = waiting
      if (gone !== undefined) args.text_gone = gone
      if (o.time !== undefined && o.time !== null) {
        if (typeof o.time !== 'number' || !Number.isFinite(o.time) || o.time < 0 || o.time > 30) {
          throw invalid('time must be 0 to 30 seconds.')
        }
        args.time = o.time
      }
      if (waiting === undefined && gone === undefined && args.time === undefined) {
        throw invalid('Give text, text_gone or time to wait for.')
      }
      break
    }
    case 'browser_console_messages':
    case 'browser_network_requests': {
      const since = flag('since_navigation')
      if (since !== undefined) args.since_navigation = since
      break
    }
    case 'browser_ask_user': {
      if (!isControlStep(o.step)) throw invalid('step must be sign_in, code, check or other.')
      args.step = o.step
      const reason = text('reason', true, MAX_REASON_CHARS)!
      if (reason.trim() === '') throw invalid('reason must say why.')
      args.reason = reason
      break
    }
    case 'browser_tabs': {
      if (!(BROWSER_TAB_ACTIONS as readonly unknown[]).includes(o.action)) {
        throw invalid('action must be list, new, select or close.')
      }
      args.action = o.action
      // Strict-schema models often populate optional `index` with 0 or null; ignore it for actions
      // that never address a tab by index.
      if (o.action === 'list' || o.action === 'new') {
        break
      }
      if (o.index !== undefined && o.index !== null) {
        if (
          typeof o.index !== 'number' ||
          !Number.isInteger(o.index) ||
          o.index < 0 ||
          o.index >= MAX_SESSION_TABS
        ) {
          throw invalid(`index must be a whole number from 0 to ${MAX_SESSION_TABS - 1}.`)
        }
        args.index = o.index
      } else if (o.action === 'select') {
        throw invalid('index is needed to select a tab.')
      }
      break
    }
    case 'browser_resize': {
      const size = pageSizeOf(o)
      if ('error' in size) throw invalid(size.error)
      if (size.name === 'custom') {
        args.width = size.width
        args.height = size.height
      } else {
        args.size = size.name
      }
      break
    }
    case 'browser_evaluate': {
      const source = text('function', true, MAX_SCRIPT_CHARS)!
      if (source.trim() === '') throw invalid('function must be JavaScript.')
      args.function = source
      const element = ref(false)
      if (element !== undefined) args.ref = element
      break
    }
    default:
      break
  }
  return { tool: name, args }
}

/** 按工具类型与参数计算单次调用在 agent-host 侧的兜底超时时长。 */
export function timeoutFor(tool: BrowserToolName, args: Args): number {
  // 在最短 MCP 传输超时（30 s）内留出安全余量：主进程于 CONTROL_WAIT_MS 返回分段等待，此处多留 WAIT_EXTRA_MS 兜底。
  if (tool === 'browser_ask_user') return CONTROL_WAIT_MS + WAIT_EXTRA_MS
  // Selecting a released tab loads its page again; selecting Chrome direct may wait on initial connect.
  if (
    tool === 'browser_select_target' ||
    tool === 'browser_navigate' ||
    tool === 'browser_navigate_back' ||
    tool === 'browser_reload' ||
    tool === 'browser_tabs'
  )
    return NAVIGATION_TIMEOUT_MS
  if (tool === 'browser_wait_for') {
    const seconds = typeof args.time === 'number' ? args.time : MAX_WAIT_SECONDS
    return Math.round(seconds * 1000) + WAIT_EXTRA_MS
  }
  return ACTION_TIMEOUT_MS
}

const MAX_BROWSER_LIST_TEXT_CHARS = 64 * 1024
const MAX_CONSOLE_ENTRY_CHARS = 2_000

/**
 * Expands a browser tool's summary with essential machine-readable data from `value` so MCP
 * clients that only forward `content` text to the model (ignoring `structuredContent`) still get
 * snapshots, evaluate outputs, console messages, and network requests.
 */
export function formatBrowserResultText(
  tool: BrowserToolName,
  summary: string,
  value: Record<string, unknown>,
): string {
  const snapshot = value.snapshot
  if (typeof snapshot === 'string' && snapshot.length > 0) {
    return summary.includes(snapshot) ? summary : `${summary}\n\n${snapshot}`
  }
  if (tool === 'browser_evaluate' && typeof value.value === 'string') {
    return `${summary}\n\nResult:\n${value.value}`
  }
  if (
    tool === 'browser_console_messages' &&
    Array.isArray(value.messages) &&
    value.messages.length > 0
  ) {
    const lines: string[] = []
    let used = summary.length
    for (let i = 0; i < value.messages.length; i++) {
      const entry = value.messages[i] as Record<string, unknown> | null
      if (!entry || typeof entry !== 'object') continue
      const level = typeof entry.level === 'string' ? entry.level : 'log'
      const rawText = typeof entry.text === 'string' ? entry.text : ''
      const body =
        rawText.length > MAX_CONSOLE_ENTRY_CHARS
          ? `${rawText.slice(0, MAX_CONSOLE_ENTRY_CHARS)}...`
          : rawText
      const url = typeof entry.url === 'string' && entry.url !== '' ? entry.url : ''
      const lineNumber = typeof entry.line === 'number' && entry.line > 0 ? `:${entry.line}` : ''
      const loc = url ? ` (${url}${lineNumber})` : ''
      const formatted = `[${level}] ${body}${loc}`
      if (lines.length > 0 && used + formatted.length + 1 > MAX_BROWSER_LIST_TEXT_CHARS) {
        lines.push(`... and ${value.messages.length - i} more console messages`)
        break
      }
      lines.push(formatted)
      used += formatted.length + 1
    }
    return lines.length > 0 ? `${summary}\n${lines.join('\n')}` : summary
  }
  if (
    tool === 'browser_network_requests' &&
    Array.isArray(value.requests) &&
    value.requests.length > 0
  ) {
    const lines: string[] = []
    let used = summary.length
    for (let i = 0; i < value.requests.length; i++) {
      const entry = value.requests[i] as Record<string, unknown> | null
      if (!entry || typeof entry !== 'object') continue
      const method = typeof entry.method === 'string' ? entry.method : 'GET'
      const status = typeof entry.status === 'number' ? String(entry.status) : 'pending'
      const url = typeof entry.url === 'string' ? entry.url : ''
      const meta = [
        typeof entry.type === 'string' && entry.type !== '' ? entry.type : null,
        typeof entry.size === 'number' ? `${entry.size} B` : null,
      ].filter((part): part is string => part !== null)
      const formatted = `- ${method} ${status} ${url}${meta.length > 0 ? ` (${meta.join(', ')})` : ''}`
      if (lines.length > 0 && used + formatted.length + 1 > MAX_BROWSER_LIST_TEXT_CHARS) {
        lines.push(`... and ${value.requests.length - i} more network requests`)
        break
      }
      lines.push(formatted)
      used += formatted.length + 1
    }
    return lines.length > 0 ? `${summary}\n${lines.join('\n')}` : summary
  }
  return summary
}

function failure(error: { code: BrowserToolErrorCode; message: string }): CallToolResult {
  return {
    content: [{ type: 'text', text: error.message }],
    structuredContent: { code: error.code, message: error.message },
    isError: true,
  }
}

export class BrowserTools {
  private nextId = 1
  // The user's answer each tab of theirs waits on, by session and tab, so a call made again while
  // they decide waits on the same card rather than asking twice.
  private readonly asking = new Map<string, Promise<SurfaceAccessAnswer>>()
  // Allows the user gave while no call waited on the card, which the agent's next call takes to
  // the page; once there, the page keeps them.
  private readonly granted = new Set<string>()
  /** The waits the origin requests of `browser_waiting` start and end, by the call's id. */
  private readonly waits = new Map<number, (waiting: boolean) => void>()

  constructor(private readonly deps: BrowserToolDeps) {}

  /**
   * Serves a call. The session whose page it drives is the caller's, or for a subagent the one it
   * runs under; a call main does not answer in its time fails with `timeout`.
   */
  async call(caller: Caller, name: string, input: unknown): Promise<CallToolResult> {
    if (!isBrowserToolName(name)) throw new Error(`Unknown tool ${name}`)
    const tool = name as BrowserToolName
    let asked: BrowserCall
    try {
      asked = checked(tool, input)
    } catch (error) {
      if (error instanceof BrowserArgsError && 'error' in error.answer) {
        return failure(error.answer.error)
      }
      throw error
    }
    const page = this.deps.pageOf(caller.sessionId)
    if (page === null) {
      return failure({
        code: 'no_page',
        message: 'This session no longer exists, so it has no browser.',
      })
    }
    const isolated = this.deps.isolated?.(page) === true
    const projectPath = this.deps.projectOf(page)
    const callArgs =
      tool === 'browser_upload_file'
        ? this.resolveUploadArgs(asked.args, this.deps.folderOf?.(page) || projectPath)
        : asked.args
    let currentRequest: BrowserCallRequest = {
      callId: this.nextId++,
      sessionId: page,
      tool,
      args: callArgs,
      projectPath,
      ...(isolated ? { isolated: true } : {}),
    }
    let answer = await this.forward(currentRequest, timeoutFor(tool, callArgs), caller.sessionId)
    const theirs =
      'error' in answer && answer.error.code === 'needs_allow' ? answer.error.tab : null
    if (theirs && typeof theirs.id === 'string' && typeof theirs.title === 'string') {
      const tab = { id: theirs.id, title: theirs.title.slice(0, MAX_TAB_TITLE) }
      const decision = await this.allowed(page, tab)
      if (decision === 'waiting') {
        return failure({
          code: 'needs_allow',
          message: `The user has not answered yet whether you may use their tab "${tab.title}". Call again to keep waiting.`,
        })
      }
      if (decision !== 'allow') {
        return failure({
          code: 'not_allowed',
          message: `The user did not allow this session to use their tab "${tab.title}". Leave it alone unless they bring it up; open a tab of your own with browser_tabs if you need one.`,
        })
      }
      currentRequest = { ...currentRequest, callId: this.nextId++, allowTab: tab.id }
      answer = await this.forward(currentRequest, timeoutFor(tool, callArgs), caller.sessionId)
    }
    const targetNeed =
      'error' in answer && answer.error.code === 'needs_allow' ? answer.error.target : null
    if (targetNeed && typeof targetNeed.id === 'string' && typeof targetNeed.name === 'string') {
      const target = { id: targetNeed.id, name: targetNeed.name.slice(0, MAX_TAB_TITLE) }
      const decision = await this.allowedTarget(page, target)
      if (decision === 'waiting') {
        return failure({
          code: 'needs_allow',
          message: `The user has not answered yet whether this session may switch to browser target "${target.name}". Call browser_select_target again to keep waiting.`,
        })
      }
      if (decision !== 'allow') {
        return failure({
          code: 'not_allowed',
          message: `The user did not allow this session to switch to browser target "${target.name}". Stay on the current browser target or ask the user to switch manually.`,
        })
      }
      currentRequest = {
        ...currentRequest,
        callId: this.nextId++,
        allowTarget: target.id,
      }
      answer = await this.forward(currentRequest, timeoutFor(tool, callArgs), caller.sessionId)
    }
    const uploadNeed =
      'error' in answer && answer.error.code === 'needs_allow' ? answer.error.upload : null
    if (uploadNeed) {
      const decision = await this.allowedUpload(page, uploadNeed)
      if (decision === 'waiting') {
        return failure({
          code: 'needs_allow',
          message: `The user has not answered yet whether to upload ${uploadNeed.files.length} local file${uploadNeed.files.length === 1 ? '' : 's'} to ${uploadNeed.site}. Call browser_upload_file again to keep waiting.`,
        })
      }
      if (decision !== 'allow') {
        return failure({
          code: 'not_allowed',
          message: `The user did not allow uploading local files to ${uploadNeed.site}. Do not retry without the user's instruction.`,
        })
      }
      currentRequest = {
        ...currentRequest,
        callId: this.nextId++,
        allowUpload: uploadNeed.id,
      }
      answer = await this.forward(currentRequest, timeoutFor(tool, callArgs), caller.sessionId)
    }
    if ('error' in answer) return failure(answer.error)
    return this.result(tool, answer.result)
  }

  /** 将会话工作目录下的相对路径与 `~` 展开为绝对路径（保留已为绝对路径的 POSIX/Windows 路径不变）。 */
  private resolveUploadArgs(args: Args, folder: string): Args {
    if (!Array.isArray(args.paths)) return args
    const base = folder.trim()
    const resolved = args.paths.map((item) => {
      if (typeof item !== 'string') return item
      const trimmed = item.trim()
      if (trimmed === '~') return homedir()
      if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
        return path.join(homedir(), trimmed.slice(2))
      }
      if (
        path.isAbsolute(trimmed) ||
        /^[a-zA-Z]:[\\/]/.test(trimmed) ||
        /^(?:\\\\|\/\/)/.test(trimmed)
      ) {
        return trimmed
      }
      return base !== '' ? path.resolve(base, trimmed) : trimmed
    })
    return { ...args, paths: resolved }
  }

  /**
   * The gate for local files leaving the machine through a web page: Full access uploads with a
   * line in the thread; every other mode, Auto included, asks in a card. An answer covers this
   * one upload only, and a retry while the card is still open shows no second card (calls return
   * after CONTROL_WAIT_MS).
   */
  private async allowedUpload(
    sessionId: string,
    upload: BrowserUploadApprovalRequest,
  ): Promise<SurfaceAccessAnswer | 'waiting'> {
    const access = this.deps.access
    if (access?.uploadDirect?.(sessionId)) {
      access.used(sessionId, upload.site)
      return 'allow'
    }
    if (!access?.askUpload) return 'deny'
    const key = `upload\n${sessionId}\n${upload.url}\n${upload.files.map((file) => file.path).join('\0')}`
    if (this.granted.delete(key)) return 'allow'
    let asking = this.asking.get(key)
    if (!asking) {
      asking = access
        .askUpload(sessionId, upload)
        .then((answer) => {
          if (answer === 'allow') this.granted.add(key)
          return answer
        })
        .finally(() => this.asking.delete(key))
      this.asking.set(key, asking)
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const decision = await Promise.race([
      asking,
      new Promise<'waiting'>((resolve) => {
        timer = setTimeout(() => resolve('waiting'), CONTROL_WAIT_MS)
      }),
    ])
    clearTimeout(timer)
    if (decision === 'allow') this.granted.delete(key)
    return decision
  }

  /**
   * 校验本会话是否获准首次跨 Profile 切换至外部浏览器目标：
   * Full access 自动放行并记录审计提示；其余模式通过既有交互审批卡向用户确认。
   */
  private async allowedTarget(
    sessionId: string,
    target: { id: string; name: string },
  ): Promise<SurfaceAccessAnswer | 'waiting'> {
    const access = this.deps.access
    if (!access) return 'deny'
    if (access.fullAccess(sessionId)) {
      access.used(sessionId, target.name)
      return 'allow'
    }
    if (!access.askTarget) return 'deny'
    const key = `target\n${sessionId}\n${target.id}`
    if (this.granted.delete(key)) return 'allow'
    let asking = this.asking.get(key)
    if (!asking) {
      asking = access
        .askTarget(sessionId, target)
        .then((answer) => {
          if (answer === 'allow') this.granted.add(key)
          return answer
        })
        .finally(() => this.asking.delete(key))
      this.asking.set(key, asking)
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const decision = await Promise.race([
      asking,
      new Promise<'waiting'>((resolve) => {
        timer = setTimeout(() => resolve('waiting'), CONTROL_WAIT_MS)
      }),
    ])
    clearTimeout(timer)
    if (decision === 'allow') this.granted.delete(key)
    return decision
  }

  /**
   * Whether the agent may use a tab the user opened: one they referenced, or any in Full access,
   * at once; else their answer in a card, or `waiting` after CONTROL_WAIT_MS, to be called again.
   */
  private async allowed(
    sessionId: string,
    tab: { id: string; title: string },
  ): Promise<SurfaceAccessAnswer | 'waiting'> {
    const access = this.deps.access
    if (!access) return 'deny'
    if (access.shared(sessionId, tab.id)) return 'allow'
    if (access.fullAccess(sessionId)) {
      access.used(sessionId, tab.title)
      return 'allow'
    }
    const key = `${sessionId}\n${tab.id}`
    if (this.granted.delete(key)) return 'allow'
    let asking = this.asking.get(key)
    if (!asking) {
      asking = access
        .ask(sessionId, tab)
        .then((answer) => {
          if (answer === 'allow') this.granted.add(key)
          return answer
        })
        .finally(() => this.asking.delete(key))
      this.asking.set(key, asking)
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const decision = await Promise.race([
      asking,
      new Promise<'waiting'>((resolve) => {
        timer = setTimeout(() => resolve('waiting'), CONTROL_WAIT_MS)
      }),
    ])
    clearTimeout(timer)
    // This call takes the allow to the page itself.
    if (decision === 'allow') this.granted.delete(key)
    return decision
  }

  /** `host:browser-waiting`: the call waits on a new origin, or that wait ended. */
  browserWaiting(callId: number, waiting: boolean): void {
    this.waits.get(callId)?.(waiting)
  }

  /**
   * Forwards the call and settles with main's answer, or `timeout` after `ms`. While the call waits
   * on the user, for a new site or while they hold the page, its limit grows to that wait's.
   */
  private forward(
    request: BrowserCallRequest,
    ms: number,
    caller: string,
  ): Promise<BrowserCallAnswer> {
    let timer: ReturnType<typeof setTimeout> | undefined
    let limit = ms
    const settle = (): void => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(
        () =>
          resolve({
            error: {
              code: 'timeout',
              message: `The browser did not answer within ${Math.round(limit / 1000)} s. Check the page and try again.`,
            },
          }),
        limit,
      )
      timer.unref?.()
    }
    let resolve!: (answer: BrowserCallAnswer) => void
    const timeout = new Promise<BrowserCallAnswer>((done) => (resolve = done))
    settle()
    const waiting = (on: boolean): void => {
      if (request.tool === 'browser_ask_user') {
        // `browser_ask_user` 自身超时已覆盖 CONTROL_WAIT_MS 分片，不再放大到 ORIGIN_WAIT_MS，避免异常无响应时突破 30 s MCP 传输超时。
        if (!on) {
          // 用户点击 Done 后主进程会紧接着截取页面快照，等待结束时切回常规动作超时预算。
          limit = ACTION_TIMEOUT_MS
          settle()
        }
        return
      }
      limit = on ? Math.max(ms, ORIGIN_WAIT_MS + WAIT_EXTRA_MS) : ms
      settle()
    }
    this.waits.set(request.callId, waiting)
    const forwarded = this.deps
      .call(request, caller)
      .catch((error: unknown): BrowserCallAnswer => ({
        error: { code: 'invalid', message: (error as Error)?.message ?? String(error) },
      }))
    const clear = (): void => {
      if (timer) clearTimeout(timer)
      this.waits.delete(request.callId)
    }
    return Promise.race([forwarded, timeout]).finally(clear)
  }

  private result(tool: BrowserToolName, result: BrowserCallResult): CallToolResult {
    const content: CallToolResult['content'] = [
      { type: 'text', text: formatBrowserResultText(tool, result.text, result.value) },
    ]
    if (tool === 'browser_take_screenshot' && result.image) {
      content.push({
        type: 'image',
        data: result.image,
        mimeType: screenshotMimeType(result.image, result.imageMimeType),
      })
    }
    return { content, structuredContent: result.value }
  }
}

/**
 * Resolves the screenshot MIME type from magic bytes first so older hosts omitting `imageMimeType`
 * or mismatched declarations never emit a wrong MIME header, falling back to `declared` or PNG.
 */
function screenshotMimeType(
  data: string,
  declared?: BrowserScreenshotMimeType,
): BrowserScreenshotMimeType {
  // 24 base64 chars decode to 18 bytes, covering PNG (8 B) and JPEG (3 B) magic signatures.
  const sniffed = imageType(Buffer.from(data.trimStart().slice(0, 24), 'base64'))
  if (sniffed === 'image/jpeg' || sniffed === 'image/png') return sniffed
  return isBrowserScreenshotMimeType(declared) ? declared : 'image/png'
}
