// What a plugin's own page and the window around it say to each other, over a port of their own.
// What the page says is never trusted: the window reads it with `readFrameSaid`.

import type { ForwardedKey } from '../ipc'
import type { ModelLine } from '../model-line'
import type { LimitView } from '../plan-limits'
import type {
  AutoExpandDepth,
  AutoExpandTools,
  ThoughtExpandMode,
  TokenUnit,
  UsageIndicator,
} from '../settings'
import { PLUGIN_FRAME_LIMITS } from './policy'

export interface FrameComposer {
  modelLine: ModelLine
  indicators: UsageIndicator[]
  tokenUnit: TokenUnit
  limits: LimitView
  thread: {
    thoughtExpand: ThoughtExpandMode
    autoExpandTools: AutoExpandTools
    autoExpandDepth: AutoExpandDepth
  }
}

export interface FrameTheme {
  mode: 'light' | 'dark'
  /** CSS custom properties by name, such as `--bg-surface`. */
  tokens: Record<string, string>
}

/** What the page starts with, so its first line of code has it. */
export type PluginFrameConfig = {
  view: string
  params: Record<string, string>
  locale: string
  theme: FrameTheme
  /** The page says how high it is, for a place that is as high as its content. */
  fit: boolean
} & (
  | { card?: undefined; composer: FrameComposer }
  /** A reply card has its own API and no access to the window's composer preferences. */
  | { card: true; composer?: never }
)

/** The page's first word to the window, which answers with the port. */
export const FRAME_READY = 'kettu-plugin-frame-ready'
export const FRAME_PORT = 'kettu-plugin-frame-port'

export type FrameSaid =
  | { t: 'message'; json: string }
  | { t: 'height'; px: number }
  | { t: 'log'; text: string }
  /** The user pressed inside the page, as the browser says and the page cannot. */
  | { t: 'pressed' }
  /** The user typed one of the keys the window asked for, which the page did not get. */
  | { t: 'key'; key: ForwardedKey }
  /** The document is on its way out, to an address the page may not go to. */
  | { t: 'left' }
  | { t: 'pong' }

export type FrameTold =
  | { t: 'message'; json: string }
  | { t: 'theme'; theme: FrameTheme }
  | { t: 'composer'; composer: FrameComposer }
  | { t: 'locale'; locale: string }
  /** The shortcuts the window wants while the page has the keyboard; none until it says so. */
  | { t: 'keys'; platform: string; keys: string[] }
  | { t: 'ping' }

function readKey(value: unknown): ForwardedKey | null {
  if (typeof value !== 'object' || value === null) return null
  const { key, code, repeat, ...held } = value as Record<string, unknown>
  if (typeof key !== 'string' || typeof code !== 'string') return null
  if (key.length > 32 || code.length > 32) return null
  return {
    key,
    code,
    shiftKey: held.shiftKey === true,
    ctrlKey: held.ctrlKey === true,
    metaKey: held.metaKey === true,
    altKey: held.altKey === true,
    ...(repeat === true ? { repeat } : {}),
  }
}

/** What a page said, or null for anything it may not say. */
export function readFrameSaid(value: unknown): FrameSaid | null {
  if (typeof value !== 'object' || value === null) return null
  const { t, json, px, text, key } = value as Record<string, unknown>
  switch (t) {
    case 'pong':
    case 'pressed':
    case 'left':
      return { t }
    case 'message':
      return typeof json === 'string' && json.length <= PLUGIN_FRAME_LIMITS.message
        ? { t, json }
        : null
    case 'height':
      return typeof px === 'number' && Number.isFinite(px) ? { t, px } : null
    case 'key': {
      const typed = readKey(key)
      return typed && { t, key: typed }
    }
    case 'log':
      return typeof text === 'string'
        ? { t, text: text.slice(0, PLUGIN_FRAME_LIMITS.logChars) }
        : null
    default:
      return null
  }
}
