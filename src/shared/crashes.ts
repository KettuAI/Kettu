// What Kettu keeps of its own crashes on this computer: the notices of the last run, the choice to
// draw without the graphics card, and how much the page held before it ran out of memory.

import { windowContent, type WindowContent } from './window-content'

export interface GraphicsStatus {
  /** What the user chose, which a restart applies. */
  acceleration: boolean
  /** Whether this run draws with the graphics card. */
  active: boolean
  /** The graphics process kept crashing in the run before, and the user has not answered yet. */
  crashedLastRun: boolean
}

/** How much the window's page holds: numbers and kinds only, never a title, path, id or text. */
export interface PageLoad extends WindowContent {
  /** Sessions whose entries the page has in memory. */
  sessions: number
  /** The entries of the session with the most, and of all of them. */
  longestSession: number
  entries: number
  panes: number
  openTerminals: number
  images: number
  /** The pixels of those images, in millions. */
  imageMegapixels: number
  /** The page's JavaScript memory in MB, when the browser tells. */
  heapMb: number
}

const LOAD_NUMBERS = [
  'sessions',
  'longestSession',
  'entries',
  'panes',
  'openTerminals',
  'images',
  'imageMegapixels',
  'heapMb',
] as const satisfies readonly (keyof PageLoad)[]

/** The load a page reported with nothing else in it, or null when it is not one. */
export function pageLoad(value: unknown): PageLoad | null {
  if (typeof value !== 'object' || value === null) return null
  const given = value as Record<string, unknown>
  const content = windowContent(given.main, given.side)
  if (!content) return null
  const load: Partial<PageLoad> = { ...content }
  for (const key of LOAD_NUMBERS) {
    const count = given[key]
    if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) return null
    load[key] = Math.round(count)
  }
  return load as PageLoad
}

export interface CrashInvokes {
  // When the last run ended unexpectedly, until the notice of it is dismissed.
  'report:crash-notice': { args: []; result: number | null }
  'report:dismiss-crash-notice': { args: []; result: void }
  'graphics:get': { args: []; result: GraphicsStatus }
  // Kept for the next start, since Chromium takes it only before the app is ready.
  'graphics:set-acceleration': { args: [on: boolean]; result: GraphicsStatus }
  'graphics:dismiss-notice': { args: []; result: void }
  'graphics:restart': { args: []; result: void }
}

export interface CrashSends {
  /** How much the page holds, for the log to name when the page loses its process. */
  'window:load': [load: PageLoad]
}

export interface GraphicsApi {
  get(): Promise<GraphicsStatus>
  setAcceleration(on: boolean): Promise<GraphicsStatus>
  dismissNotice(): Promise<void>
  /** Restarts Kettu through the quit flow, which may ask first. */
  restart(): Promise<void>
  reportLoad(load: PageLoad): void
}
