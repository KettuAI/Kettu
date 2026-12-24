// Opening a plugin's view and running its actions: the host wakes the plugin's script for the view,
// asks it for the view's data or tells it the action, checks the answer against the format and
// hands a window either the view or why it did not come out. The actions a plugin declares for
// Search run the same way. Nothing here throws for what a plugin does: a script that fails, hangs
// or answers badly gives an error that one view or one action shows.

import {
  actionTrigger,
  PLUGIN_VIEW_LIMITS,
  viewTrigger,
  type PluginActionDecl,
  type PluginActionRunRequest,
  type PluginAsker,
  type PluginViewActionInput,
  type PluginViewActionRequest,
  type PluginViewActionResult,
  type PluginDrawnContent,
  type PluginViewContext,
  type PluginViewDataInput,
  type PluginViewDataRequest,
  type PluginViewDecl,
  type PluginViewError,
  type PluginViewParams,
  type PluginViewPlace,
  type PluginViewResult,
} from '@shared/plugin-views'
import type { PluginViewSubject } from '@shared/plugin-slot-content'
import { PluginRequestError, type PluginDeadline, type PluginHookReply } from '@shared/plugin-host'
import type { Locale } from '@shared/locale'
import { FramePageError } from './frame-page'
import { parsePage } from './page-data'
import type { PageImages } from './page-images'
import { plainView } from './page-plain'
import type { ViewRefreshes } from './view-refreshes'
import { parseActionResult, parseViewContent, ViewDataError, type ViewCheck } from './view-data'
import type { ViewSubjects } from './view-subjects'

/** The plugin host, as the views use it. */
export interface ViewClient {
  activate(pluginId: string, trigger: string): Promise<void>
  hookReply(
    pluginId: string,
    name: string,
    payload: unknown,
    deadline?: PluginDeadline,
  ): Promise<PluginHookReply>
}

export interface PluginViewsDeps {
  client: ViewClient
  /** The views of a plugin that is installed and on; none for one that is off or has no script. */
  views(pluginId: string): PluginViewDecl[]
  /** The Search actions of a plugin that is installed and on; none for one that is off. */
  actions(pluginId: string): PluginActionDecl[]
  /** The language set on this host, for an app that did not say its own, and for no app. */
  locale(): Locale
  log(level: 'info' | 'warn', message: string): void
  /**
   * The session and project a view is shown beside, as this plugin may see them; null for a plugin
   * that may see neither, which is then not told that there is any.
   */
  context(pluginId: string, place: PluginViewPlace): Promise<PluginViewContext | null>
  /** What a view in a content slot is shown for. */
  subjects: Pick<ViewSubjects, 'of'>
  images: PageImages
  /** The page of a `custom` view with everything it uses in it. */
  page(pluginId: string, entry: string): Promise<string>
  refreshes: ViewRefreshes
  /** A line for the plugin's author, in the plugin's own log. */
  note(pluginId: string, text: string): void
}

/** Who reads a view: the port it asks through, and what it draws beyond the plain kinds. */
export interface ViewReader {
  portId: string
  drawsPages: boolean
  /** It draws a plugin's own page in a frame. */
  drawsFrames: boolean
}

const NO_VIEW = 'No listener of view.data gave a view'
const NO_ACTION = 'No listener of view.action answered'
const NO_RUN = 'No listener of action.run answered'
/** Lines of the plugin's log that one read of a view may add. */
const NOTES = 10

/** What a script answered, or why it did not. */
export type Asked = { ok: true; reply: PluginHookReply } | { ok: false; error: PluginViewError }

export function cut(text: string): string {
  return text.slice(0, PLUGIN_VIEW_LIMITS.error)
}

/**
 * Why no listener answered: what the first one that threw said, as the script wrote it without the
 * name a plain Error carries, else `none` for a script with no listener for the event.
 */
export function silence(reply: PluginHookReply, none: string): PluginViewError {
  const thrown = reply.errors[0]
  return {
    code: 'failed',
    detail: cut(thrown === undefined ? none : thrown.replace(/^Error: /, '')),
  }
}

/** What a failed request to a plugin means for the view that asked. */
export function failure(error: unknown): PluginViewError {
  if (error instanceof PluginRequestError) {
    switch (error.code) {
      case 'invalid':
      case 'not_declared':
        return { code: 'not_found' }
      case 'disabled':
        return { code: 'disabled' }
      case 'crashed':
        return { code: 'crashed' }
      case 'timeout':
        return { code: 'timeout' }
      case 'unavailable':
      case 'not_active':
        return { code: 'unavailable' }
      case 'too_large':
        return { code: 'invalid', detail: cut(error.message) }
      default:
        return { code: 'failed', detail: cut(error.message) }
    }
  }
  return { code: 'failed', detail: cut(error instanceof Error ? error.message : String(error)) }
}

export class PluginViews {
  /** What the last read of each view left out, so a view read every few seconds says it once. */
  private readonly noted = new Map<string, string>()

  constructor(private readonly deps: PluginViewsDeps) {}

  /** The windows that show a view of the plugin read it again. */
  get refreshes(): ViewRefreshes {
    return this.deps.refreshes
  }

  /** A line for the plugin's author, in the plugin's own log. */
  tell(pluginId: string, text: string): void {
    this.deps.note(pluginId, text)
  }

  /** The view that stands in for a `custom` one, or the view itself. */
  private standIn(decls: PluginViewDecl[], viewId: string): PluginViewDecl | undefined {
    const decl = decls.find((view) => view.id === viewId)
    return decl?.kind === 'custom' ? decls.find((view) => view.id === decl.fallback) : decl
  }

  private async page(pluginId: string, { entry = '' }: PluginViewDecl): Promise<PluginViewResult> {
    try {
      return { ok: true, view: { kind: 'custom', html: await this.deps.page(pluginId, entry) } }
    } catch (error) {
      if (!(error instanceof FramePageError)) throw error
      this.deps.note(pluginId, error.message)
      return { ok: false, error: { code: 'invalid', detail: cut(error.message) } }
    }
  }

  /** The data of a view as its script gives it now. */
  async data(
    pluginId: string,
    viewId: string,
    params: PluginViewParams,
    input: PluginViewDataInput & PluginAsker = {},
    reader?: ViewReader,
  ): Promise<PluginViewResult> {
    const { locale = this.deps.locale() } = input
    const decls = this.deps.views(pluginId)
    const asks = decls.find((view) => view.id === viewId)
    if (asks?.kind === 'custom' && reader?.drawsFrames) return this.page(pluginId, asks)
    const decl = this.standIn(decls, viewId)
    if (!decl) return { ok: false, error: { code: 'not_found' } }
    // Before the script is asked, so what it says while it answers reaches this window too.
    if (reader) this.deps.refreshes.read(pluginId, reader.portId)
    const subject = await this.subject(pluginId, viewId, input)
    if (!subject) return { ok: false, error: { code: 'not_found' } }
    const request: PluginViewDataRequest = {
      view: decl.id,
      params,
      locale,
      ...(await this.context(pluginId, input)),
      ...subject,
      ...(input.tables ? { tables: input.tables } : {}),
    }
    const asked = await this.ask(pluginId, viewTrigger(decl.id), 'view.data', request)
    if (!asked.ok) return asked
    const answer = asked.reply.answers.find((item) => item !== null && item !== undefined)
    if (answer === undefined) return { ok: false, error: silence(asked.reply, NO_VIEW) }
    const notes: string[] = []
    const check = {
      views: new Set(decls.map((view) => view.id)),
      leftOut: (what: string) => void notes.push(`left out ${what}`),
    }
    try {
      const view = await this.content(pluginId, decl, answer, check, input.known)
      const drawn = reader?.drawsPages === false ? plainView(view, locale) : view
      return { ok: true, view: decl === asks ? drawn : { ...drawn, standsIn: true } }
    } catch (error) {
      if (!(error instanceof ViewDataError)) throw error
      this.deps.log(
        'warn',
        `${pluginId} gave a view ${decl.id} that does not fit: ${error.message}`,
      )
      notes.push(`could not be drawn: ${error.message}`)
      return { ok: false, error: { code: 'invalid', detail: cut(error.message) } }
    } finally {
      this.note(pluginId, decl.id, notes)
    }
  }

  private async content(
    pluginId: string,
    decl: PluginViewDecl,
    answer: unknown,
    check: ViewCheck,
    known: readonly string[] | undefined,
  ): Promise<PluginDrawnContent> {
    if (decl.kind === 'custom') throw new Error('A page of the plugin has no data to read')
    if (decl.kind !== 'page') return parseViewContent(decl.kind, answer, check)
    const { view, images } = parsePage(answer, check)
    await this.deps.images.fill(pluginId, images, known, check.leftOut)
    return view
  }

  /** Writes what a view left out into the plugin's log, unless its last read left out the same. */
  private note(pluginId: string, viewId: string, notes: readonly string[]): void {
    const key = `${pluginId}/${viewId}`
    const text = notes.join('\n')
    if ((this.noted.get(key) ?? '') === text) return
    if (text === '') this.noted.delete(key)
    else this.noted.set(key, text)
    for (const line of notes.slice(0, NOTES)) {
      this.deps.note(pluginId, `View ${viewId} ${line}`)
    }
    if (notes.length > NOTES) {
      this.deps.note(pluginId, `View ${viewId} left out ${notes.length - NOTES} more`)
    }
  }

  private async context(
    pluginId: string,
    { sessionId, projectPath }: PluginViewPlace,
  ): Promise<{ context?: PluginViewContext }> {
    const context = await this.deps.context(pluginId, { sessionId, projectPath })
    return context ? { context } : {}
  }

  /** What the view is shown for; null when that is gone, or not this view's to show. */
  async subject(
    pluginId: string,
    viewId: string,
    { about }: PluginViewPlace,
  ): Promise<{ subject?: PluginViewSubject } | null> {
    if (!about) return {}
    const subject = await this.deps.subjects.of(pluginId, viewId, about)
    return subject && { subject }
  }

  /** Tells the script of a view that one of its actions ran, and says what it answered. */
  async act(
    pluginId: string,
    viewId: string,
    params: PluginViewParams,
    input: PluginViewActionInput,
    place: PluginViewPlace & PluginAsker = {},
  ): Promise<PluginViewActionResult> {
    const decls = this.deps.views(pluginId)
    const decl = this.standIn(decls, viewId)
    if (!decl) return { ok: false, error: { code: 'not_found' } }
    const subject = await this.subject(pluginId, viewId, place)
    if (!subject) return { ok: false, error: { code: 'not_found' } }
    const request: PluginViewActionRequest = {
      view: decl.id,
      params,
      locale: place.locale ?? this.deps.locale(),
      ...(await this.context(pluginId, place)),
      ...subject,
      action: input.action,
      ...(input.block === undefined ? {} : { block: input.block }),
      ...(input.row === undefined ? {} : { row: input.row }),
      ...(input.values === undefined ? {} : { values: input.values }),
    }
    const asked = await this.ask(pluginId, viewTrigger(decl.id), 'view.action', request, 'action')
    if (!asked.ok) return asked
    if (asked.reply.answers.length === 0) {
      return { ok: false, error: silence(asked.reply, NO_ACTION) }
    }
    try {
      const check = { views: new Set(decls.map((view) => view.id)) }
      return parseActionResult(
        asked.reply.answers.find((item) => item !== null && item !== undefined),
        check,
      )
    } catch (error) {
      if (!(error instanceof ViewDataError)) throw error
      this.deps.log('warn', `${pluginId} answered an action of ${decl.id} badly: ${error.message}`)
      return { ok: false, error: { code: 'invalid', detail: cut(error.message) } }
    }
  }

  /**
   * Runs one of the actions a plugin declares for Search. The answer may open a pane of the
   * plugin, which is the only view it may name.
   */
  async run(
    pluginId: string,
    actionId: string,
    place: PluginViewPlace & PluginAsker = {},
  ): Promise<PluginViewActionResult> {
    if (!this.deps.actions(pluginId).some((action) => action.id === actionId)) {
      return { ok: false, error: { code: 'not_found' } }
    }
    const request: PluginActionRunRequest = {
      action: actionId,
      locale: place.locale ?? this.deps.locale(),
      ...(await this.context(pluginId, place)),
    }
    const asked = await this.ask(pluginId, actionTrigger(actionId), 'action.run', request, 'action')
    if (!asked.ok) return asked
    if (asked.reply.answers.length === 0) {
      return { ok: false, error: silence(asked.reply, NO_RUN) }
    }
    try {
      const panes = this.deps.views(pluginId).filter((view) => view.pane)
      return parseActionResult(
        asked.reply.answers.find((item) => item !== null && item !== undefined),
        { views: new Set(panes.map((view) => view.id)) },
      )
    } catch (error) {
      if (!(error instanceof ViewDataError)) throw error
      this.deps.log('warn', `${pluginId} answered the action ${actionId} badly: ${error.message}`)
      return { ok: false, error: { code: 'invalid', detail: cut(error.message) } }
    }
  }

  /** Wakes the plugin with `trigger` and asks its listeners of `event`. */
  async ask(
    pluginId: string,
    trigger: string,
    event: string,
    payload: unknown,
    deadline: PluginDeadline = 'call',
  ): Promise<Asked> {
    const { client } = this.deps
    try {
      await client.activate(pluginId, trigger)
      try {
        return { ok: true, reply: await client.hookReply(pluginId, event, payload, deadline) }
      } catch (error) {
        // A request that ran first stopped the script before this one reached it: start it again.
        if (!(error instanceof PluginRequestError && error.code === 'not_active')) throw error
        await client.activate(pluginId, trigger)
        return { ok: true, reply: await client.hookReply(pluginId, event, payload, deadline) }
      }
    } catch (error) {
      const out = failure(error)
      this.deps.log(
        'warn',
        `${pluginId} did not answer ${event} for ${trigger}: ${out.code}${out.detail ? `: ${out.detail}` : ''}`,
      )
      return { ok: false, error: out }
    }
  }
}
