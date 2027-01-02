// Which sites an agent's page may open: a local dev host always, an origin the user allowed for
// the session, or one the project always allows. Anything else waits for the user, and the call
// fails when they refuse or do not answer.

import { join } from 'node:path'
import {
  ORIGIN_WAIT_MS,
  type BrowserOriginAnswer,
  type BrowserOriginDecision,
  type BrowserOriginRequest,
} from '@shared/browser'
import type { AllowedSites } from '@shared/ipc'
import type { Platform } from '@shared/platform'
import { newMoves, type ProjectFolderMove } from '@shared/project-move'
import { movePath } from '../../agent-host/project-move/rule'
import { JsonFileWriter, readJsonFile, type JsonFileFlushOptions } from '../json-file'
import { createLogger } from '../log'
import { holdUnread } from '../unread-files'
import { isLocalAddress } from './policy'

const log = createLogger('browser-origins')

/** How long the pane shows the answer it was given. */
export const ORIGIN_ANSWER_MS = 10_000

/**
 * The origin a page opens: scheme, host and port. Null for a URL that has none, such as the
 * empty document. The host is lowercased and a default port left out, as a browser names it.
 */
export function originOf(url: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  return parsed.origin
}

/** Whether a URL opens without asking: the empty document, and any page on a local dev host. */
export function opensFreely(url: string): boolean {
  if (url === 'about:blank' || url === 'about:srcdoc') return true
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  return isLocalAddress(parsed)
}

/** The projects' allowed origins in `state/browser-origins.json`, with anything unfit left out. */
export function parseOrigins(raw: unknown): Record<string, string[]> {
  const projects: Record<string, string[]> = {}
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return projects
  const stored = (raw as Record<string, unknown>).projects
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return projects
  for (const [path, origins] of Object.entries(stored as Record<string, unknown>)) {
    if (path === '' || !Array.isArray(origins)) continue
    const kept = [
      ...new Set(
        origins.filter(
          (origin): origin is string => typeof origin === 'string' && originOf(origin) === origin,
        ),
      ),
    ]
    if (kept.length > 0) projects[path] = kept
  }
  return projects
}

/** The projects' always-allowed origins, kept in `state/browser-origins.json`. */
export class BrowserOriginStore {
  private constructor(
    private projects: Record<string, string[]>,
    /** The changes of a project's folder that were followed here, by id. */
    private moves: string[],
    private readonly writer: JsonFileWriter,
  ) {}

  /** Reads the file leniently: what does not fit is left out, and the file is never moved aside. */
  static async load(userDataPath: string): Promise<BrowserOriginStore> {
    const path = join(userDataPath, 'state', 'browser-origins.json')
    const read = await readJsonFile(path)
    const writer = new JsonFileWriter(path, log)
    const store = new BrowserOriginStore({}, [], writer)
    if (read.kind === 'ok') store.take(read.value)
    else if (read.kind === 'unreadable')
      log.warn(`Could not read browser-origins.json: ${read.reason}`)
    else if (read.kind === 'failed')
      holdUnread(path, read.reason, { writer, log, take: (value) => store.take(value) })
    return store
  }

  private take(raw: unknown): void {
    this.projects = parseOrigins(raw)
    const stored = (raw as { moves?: unknown } | null)?.moves
    this.moves = Array.isArray(stored) ? stored.filter((id) => typeof id === 'string') : []
  }

  origins(projectPath: string): string[] {
    return this.projects[projectPath] ?? []
  }

  allows(projectPath: string, origin: string): boolean {
    return this.origins(projectPath).includes(origin)
  }

  add(projectPath: string, origin: string): void {
    if (this.allows(projectPath, origin) || originOf(origin) !== origin) return
    this.projects = { ...this.projects, [projectPath]: [...this.origins(projectPath), origin] }
    this.save()
  }

  remove(projectPath: string, origin: string): void {
    const origins = this.origins(projectPath)
    if (!origins.includes(origin)) return
    const kept = origins.filter((known) => known !== origin)
    const projects = { ...this.projects }
    if (kept.length > 0) projects[projectPath] = kept
    else delete projects[projectPath]
    this.projects = projects
    this.save()
  }

  /**
   * A project got another folder: its sites go with it, joined with any already there. Each move is
   * made once, since the old folder may be another project's later.
   */
  projectsMoved(moves: readonly ProjectFolderMove[], platform: Platform): void {
    const fresh = newMoves(moves, this.moves)
    if (fresh.length === 0) return
    let projects = this.projects
    for (const { from, to } of fresh) {
      for (const [path, origins] of Object.entries(projects)) {
        const moved = movePath(path, { from, to, platform })
        if (moved === null || moved === path) continue
        const rest = Object.fromEntries(Object.entries(projects).filter(([key]) => key !== path))
        projects = { ...rest, [moved]: [...new Set([...(rest[moved] ?? []), ...origins])] }
      }
    }
    this.projects = projects
    this.moves = [...this.moves, ...fresh.map(({ id }) => id)]
    this.save()
  }

  list(): AllowedSites[] {
    return Object.entries(this.projects)
      .map(([projectPath, origins]) => ({ projectPath, origins: [...origins] }))
      .sort((a, b) => a.projectPath.localeCompare(b.projectPath))
  }

  flush(options?: JsonFileFlushOptions): Promise<void> {
    return this.writer.flush(options)
  }

  private save(): void {
    const { projects, moves } = this
    this.writer.schedule({ version: 1, projects, ...(moves.length > 0 ? { moves } : {}) })
  }
}

interface Waiting {
  sessionId: string
  id: number
  origin: string
  tabId?: string
  timer: ReturnType<typeof setTimeout>
  resolve(answer: BrowserOriginAnswer): void
}

interface Shown {
  request: BrowserOriginRequest
  /** The tab whose page asks, when a page does. */
  tabId: string | null
  /** Clears the answer from the pane once it has been read. */
  timer: ReturnType<typeof setTimeout> | null
}

export interface BrowserOriginsDeps {
  /** A page wants a new origin, for the thread to show it. */
  asked(request: { id: number; sessionId: string; origin: string }): void
  /** The wait ended, so the thread takes the answer; the call settles after this. */
  settled(request: {
    id: number
    sessionId: string
    origin: string
    decision: BrowserOriginAnswer
  }): void
  /** The session's page has a new request to draw, or the answer went. */
  changed(sessionId: string): void
  /** Whether strict permissions are enabled on this host (requires origin confirmation cards). */
  strictPermissions?(): boolean
  /** How long a new origin waits for the user; the process test shortens it. */
  waitMs?: number
}

/**
 * The rules of a new origin, the session sets, the wait with its timeout, and the request the
 * pane draws. A session's set lives with its page; a project's is stored.
 */
export class BrowserOrigins {
  /** What each session's page may open until it leaves memory. */
  private readonly session = new Map<string, Set<string>>()
  /** The project each session's page belongs to, as the agent's call names it. */
  private readonly projects = new Map<string, string>()
  /** Per-session origin strictness override reported by the session's agent host. */
  private readonly strict = new Map<string, boolean>()
  private readonly waiting = new Map<number, Waiting>()
  private readonly shown = new Map<string, Shown>()
  private nextId = 1

  constructor(
    private readonly store: BrowserOriginStore,
    private readonly deps: BrowserOriginsDeps,
  ) {}

  /** The project of the session's page, from the agent's call that drives it. */
  setProject(sessionId: string, projectPath: string): void {
    if (projectPath !== '') this.projects.set(sessionId, projectPath)
  }

  /** Sets whether external `http(s)` origins require confirmation cards for `sessionId`. */
  setStrictOrigins(sessionId: string, strict: boolean): void {
    this.strict.set(sessionId, strict)
  }

  /** Whether the page must ask before opening `url`; the user's own navigation never asks. */
  needsAsking(sessionId: string, url: string): boolean {
    const origin = originOf(url)
    if (origin === null || opensFreely(url)) return false
    const strict = this.strict.has(sessionId)
      ? this.strict.get(sessionId)!
      : (this.deps.strictPermissions?.() ?? true)
    if (!strict) return false
    if (this.session.get(sessionId)?.has(origin)) return false
    const project = this.projects.get(sessionId)
    return project === undefined || !this.store.allows(project, origin)
  }

  /** Waits for the user to answer a new origin; an unanswered one counts as a refusal. */
  ask(sessionId: string, origin: string, tabId?: string): Promise<BrowserOriginAnswer> {
    const id = this.nextId++
    this.show(sessionId, { id, origin, decision: null }, tabId)
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.settle(id, 'timeout'), this.deps.waitMs ?? ORIGIN_WAIT_MS)
      timer.unref?.()
      this.waiting.set(id, {
        sessionId,
        id,
        origin,
        ...(tabId !== undefined ? { tabId } : {}),
        timer,
        resolve,
      })
      this.deps.asked({ id, sessionId, origin })
      this.deps.changed(sessionId)
    })
  }

  /** Answers a request from the pane or the card; another session's request is not answered. */
  answer(sessionId: string, id: number, decision: BrowserOriginDecision): void {
    const waiting = this.waiting.get(id)
    if (!waiting || waiting.sessionId !== sessionId) return
    this.settle(id, decision)
  }

  /** The origins each project always allows, for Settings. */
  allowedSites(): AllowedSites[] {
    return this.store.list()
  }

  /** Settings' Remove: the project no longer allows the origin. */
  removeAllowedSite(projectPath: string, origin: string): void {
    this.store.remove(projectPath, origin)
  }

  /** The request the pane draws for the session, while it waits and once it is answered. */
  requestOf(sessionId: string): BrowserOriginRequest | null {
    return this.shown.get(sessionId)?.request ?? null
  }

  /** The tab whose page the request of `requestOf` comes from, or null. */
  askingTab(sessionId: string): string | null {
    return this.shown.get(sessionId)?.tabId ?? null
  }

  /**
   * Cancels pending origin requests initiated by a closed tab without touching other live tabs'
   * pending prompts or the session's approved origins.
   */
  cancelTab(sessionId: string, tabId: string): void {
    let cancelledShown = false
    for (const [id, waiting] of [...this.waiting]) {
      if (waiting.sessionId !== sessionId || waiting.tabId !== tabId) continue
      if (this.shown.get(sessionId)?.request.id === id) {
        this.clearShown(sessionId)
        cancelledShown = true
      }
      this.settle(id, 'deny')
    }
    if (!cancelledShown || this.shown.has(sessionId)) return
    let next: Waiting | null = null
    for (const waiting of this.waiting.values()) {
      if (waiting.sessionId === sessionId) next = waiting
    }
    if (next) {
      this.show(sessionId, { id: next.id, origin: next.origin, decision: null }, next.tabId)
      this.deps.changed(sessionId)
    }
  }

  /** A page is gone: whatever it waited for is refused, and its session's set goes with it. */
  close(sessionId: string): void {
    for (const [id, waiting] of [...this.waiting]) {
      if (waiting.sessionId === sessionId) this.settle(id, 'deny')
    }
    this.session.delete(sessionId)
    this.projects.delete(sessionId)
    this.strict.delete(sessionId)
    this.clearShown(sessionId)
  }

  /**
   * Moves session-scoped origin allowances, project binding, and any active prompt from a draft
   * browser context onto a newly created persisted session.
   */
  transfer(fromSessionId: string, toSessionId: string, projectPath: string | null = null): void {
    if (fromSessionId === toSessionId) {
      if (projectPath) this.setProject(toSessionId, projectPath)
      return
    }
    const allowed = this.session.get(fromSessionId)
    if (allowed) {
      this.session.delete(fromSessionId)
      const existing = this.session.get(toSessionId)
      if (existing) {
        for (const origin of allowed) existing.add(origin)
      } else {
        this.session.set(toSessionId, allowed)
      }
    }
    const prevProject = this.projects.get(fromSessionId)
    this.projects.delete(fromSessionId)
    if (projectPath) {
      this.setProject(toSessionId, projectPath)
    } else if (prevProject !== undefined && !this.projects.has(toSessionId)) {
      this.projects.set(toSessionId, prevProject)
    }
    const prevStrict = this.strict.get(fromSessionId)
    this.strict.delete(fromSessionId)
    if (prevStrict !== undefined && !this.strict.has(toSessionId)) {
      this.strict.set(toSessionId, prevStrict)
    }
    for (const waiting of this.waiting.values()) {
      if (waiting.sessionId === fromSessionId) waiting.sessionId = toSessionId
    }
    const shown = this.shown.get(fromSessionId)
    if (shown) {
      this.shown.delete(fromSessionId)
      if (shown.timer) {
        clearTimeout(shown.timer)
        shown.timer = setTimeout(() => {
          this.clearShown(toSessionId)
          this.deps.changed(toSessionId)
        }, ORIGIN_ANSWER_MS)
        shown.timer.unref?.()
      }
      this.clearShown(toSessionId)
      this.shown.set(toSessionId, shown)
    }
  }

  /** The app quits: what an answer wrote is on disk before the window goes. */
  flush(options?: JsonFileFlushOptions): Promise<void> {
    return this.store.flush(options)
  }

  private settle(id: number, decision: BrowserOriginAnswer): void {
    const waiting = this.waiting.get(id)
    if (!waiting) return
    this.waiting.delete(id)
    clearTimeout(waiting.timer)
    if (decision === 'session' || decision === 'project') {
      const allowed = this.session.get(waiting.sessionId) ?? new Set<string>()
      allowed.add(waiting.origin)
      this.session.set(waiting.sessionId, allowed)
      const project = this.projects.get(waiting.sessionId)
      // A page whose project is unknown still opens now: the session's set holds it.
      if (decision === 'project' && project !== undefined) this.store.add(project, waiting.origin)
    }
    const show = this.shown.get(waiting.sessionId)
    if (show?.request.id === id) {
      show.request = { ...show.request, decision }
      if (show.timer) clearTimeout(show.timer)
      show.timer = setTimeout(() => {
        this.clearShown(waiting.sessionId)
        this.deps.changed(waiting.sessionId)
      }, ORIGIN_ANSWER_MS)
      show.timer.unref?.()
    }
    this.deps.settled({
      id,
      sessionId: waiting.sessionId,
      origin: waiting.origin,
      decision,
    })
    this.deps.changed(waiting.sessionId)
    waiting.resolve(decision)
  }

  private show(
    sessionId: string,
    request: BrowserOriginRequest,
    tabId: string | null = null,
  ): void {
    const previous = this.shown.get(sessionId)
    if (previous?.timer) clearTimeout(previous.timer)
    this.shown.set(sessionId, { request, tabId, timer: null })
  }

  private clearShown(sessionId: string): void {
    const show = this.shown.get(sessionId)
    if (show?.timer) clearTimeout(show.timer)
    this.shown.delete(sessionId)
  }
}
