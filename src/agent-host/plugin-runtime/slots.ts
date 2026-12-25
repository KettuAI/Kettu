// The entries plugins put into content slots, as their scripts answer for them: what the user
// clicked, the lines an entry shows, the results of a source and a file in a format. A script is
// told only what was clicked, which the host reads itself wherever it can instead of taking the
// window's word for it, and the session only for a plugin that may see sessions. Nothing here throws
// for what a plugin does: a script that fails, hangs or answers badly gives an error one spot shows.

import { CANVAS_FILE } from '@shared/canvas-doc'
import {
  PLUGIN_EXPORT_LIMITS,
  PLUGIN_SEARCH_LIMITS,
  PLUGIN_SLOT_EVENTS,
  type PluginPlacedEntry,
  type PluginPlacedSlot,
  type PluginSearchRow,
  type PluginSlotExportRequest,
  type PluginSlotExportResult,
  type PluginSlotItemRequest,
  type PluginSlotItems,
  type PluginSlotItemsResult,
  type PluginSlotRunRequest,
  type PluginSlotRunResult,
  type PluginSlotSearchRequest,
  type PluginSlotSearchResult,
  type PluginSlotSubject,
} from '@shared/plugin-slot-content'
import {
  PLUGIN_SLOT_LIMITS,
  slotArtifactType,
  slotHolds,
  slotTrigger,
  type PluginMenuPlace,
  type PluginSlotDecl,
  type PluginSlotId,
} from '@shared/plugin-slots'
import type { Locale } from '@shared/locale'
import type { PluginAsker, PluginViewDecl, PluginViewError } from '@shared/plugin-views'
import type { PluginDeadline } from '@shared/plugin-host'
import type { FoundVersion } from '../artifacts/store'
import type { PluginSessionInfo } from './session-info'
import {
  opened,
  parseItems,
  parseRefresh,
  webPage,
  wholeText,
  type PluginItemBoard,
} from './slot-items'
import {
  array,
  bad,
  icon,
  optionalText,
  parseActionResult,
  record,
  requiredText,
  rowId,
  set,
  ViewDataError,
  type ViewCheck,
} from './view-data'
import { cut, silence, type Asked } from './views'

/** What each slot's entry is clicked on. */
const SUBJECTS: Partial<Record<PluginSlotId, readonly PluginSlotSubject['kind'][]>> = {
  'message.action': ['text'],
  'composer.action': ['draft'],
  'artifact.action': ['artifact'],
  'browser.action': ['page'],
  'topbar.action': ['window'],
  'menu.item': ['session', 'project', 'text', 'draft'],
  'statusbar.item': ['item'],
  'board.status': ['item'],
  'tray.widget': ['item'],
  'island.item': ['item'],
  'search.source': ['result'],
}

/** The menu each thing a `menu.item` is picked on belongs to. */
const MENUS: Partial<Record<PluginSlotSubject['kind'], PluginMenuPlace>> = {
  session: 'session',
  project: 'project',
  text: 'message',
  draft: 'composer',
}

export interface PluginSlotsDeps {
  /** The entries of a plugin that is installed and on; none for one that is off. */
  slots(pluginId: string): PluginSlotDecl[]
  views(pluginId: string): PluginViewDecl[]
  permissions(pluginId: string): readonly string[]
  /** The plugins that are on, by id, with the title each is shown under. */
  plugins(): { id: string; title: string }[]
  /** An artifact of the user's, or null when there is none of that id. */
  artifact(id: string): Promise<{ title: string; type: string } | null>
  /** What a plugin with these permissions may see of a session; null for one it may not. */
  session(id: string, permissions: readonly string[]): Promise<PluginSessionInfo | null>
  /** A project of the user's as a plugin with these permissions is told it; null for any other. */
  project(
    path: string,
    permissions: readonly string[],
  ): Promise<NonNullable<PluginSlotRunRequest['project']> | null>
  ask(
    pluginId: string,
    trigger: string,
    event: string,
    payload: unknown,
    deadline?: PluginDeadline,
  ): Promise<Asked>
  board: Pick<PluginItemBoard, 'get' | 'answered'>
  /** The language set on this host, for an app that did not say its own. */
  locale(): Locale
  log(level: 'info' | 'warn', message: string): void
}

export interface PluginSlotClick extends PluginAsker {
  pluginId: string
  entryId: string
  subject: PluginSlotSubject
  /** The session it was clicked in, when it was in one. */
  sessionId?: string
}

type Failure = { ok: false; error: PluginViewError }

const NOT_FOUND: Failure = { ok: false, error: { code: 'not_found' } }

/** Whether a plugin may learn which project New session is set to on a composer click. */
const canSeeDraftProject = (permissions: readonly string[]): boolean =>
  permissions.includes('workspace.read') || permissions.includes('sessions.summary')

/** Whether the window's `atob` can decode it; the `=` at its end may be left out. */
function isBase64(text: string): boolean {
  const bare = text.length % 4 === 0 ? text.replace(/={1,2}$/, '') : text
  return bare.length % 4 !== 1 && /^[A-Za-z0-9+/]*$/.test(bare)
}

export class PluginSlots {
  constructor(private readonly deps: PluginSlotsDeps) {}

  async run({
    pluginId,
    entryId,
    subject,
    sessionId,
    locale = this.deps.locale(),
  }: PluginSlotClick): Promise<PluginSlotRunResult> {
    const { deps } = this
    const entry = this.entry(pluginId, entryId)
    if (!entry || !SUBJECTS[entry.slot]?.includes(subject.kind)) return NOT_FOUND
    const menu = entry.slot === 'menu.item' ? MENUS[subject.kind] : undefined
    if (menu !== undefined && !entry.when?.in?.includes(menu)) return NOT_FOUND
    const permissions = deps.permissions(pluginId)
    const about = await this.about(subject, permissions, sessionId)
    if (about === null) return NOT_FOUND
    const request: PluginSlotRunRequest = {
      slot: entry.slot,
      id: entry.id,
      locale,
      ...(menu === undefined ? {} : { in: menu }),
      ...about,
      ...(await this.session(sessionId, permissions)),
    }
    const asked = await this.ask(pluginId, entry, PLUGIN_SLOT_EVENTS.run, request, 'action')
    if ('error' in asked) {
      // A line that only tells something leads to its plugin.
      const silent = asked.error.code === 'failed' && asked.silent
      return silent && subject.kind === 'item' ? NOT_FOUND : { ok: false, error: asked.error }
    }
    return this.read(pluginId, entry, () => {
      const result: PluginSlotRunResult = parseActionResult(asked.answer, this.check(pluginId))
      if (!result.ok || subject.kind !== 'draft' || !asked.answer) return result
      const o = record(asked.answer, 'The answer')
      set(result, 'insert', wholeText(o, 'insert', '', PLUGIN_SLOT_LIMITS.text))
      set(result, 'replace', wholeText(o, 'replace', '', PLUGIN_SLOT_LIMITS.text))
      return result
    })
  }

  /**
   * What an entry shows, in a session or everywhere: what its script said last, else what it says
   * now in the language of the app that asks. A script that gives none shows nothing, and stays asked for the next time.
   */
  async items(
    pluginId: string,
    entryId: string,
    sessionId?: string,
    fresh = false,
    locale: Locale = this.deps.locale(),
  ): Promise<PluginSlotItemsResult> {
    const { board } = this.deps
    const entry = this.entry(pluginId, entryId)
    if (!entry || slotHolds(entry.slot) !== 'item') return NOT_FOUND
    const kept = board.get(pluginId, entryId, sessionId ?? null, locale)
    if (kept && !fresh) return { ok: true, ...kept }
    const request: PluginSlotItemRequest = {
      slot: entry.slot,
      id: entry.id,
      locale,
      ...(await this.session(sessionId, this.deps.permissions(pluginId))),
    }
    const asked = await this.ask(pluginId, entry, PLUGIN_SLOT_EVENTS.item, request)
    if ('error' in asked) {
      const said = board.get(pluginId, entryId, sessionId ?? null, locale)
      if (asked.silent) return { ok: true, ...(said ?? { items: [] }) }
      return { ok: false, error: asked.error }
    }
    return this.read(pluginId, entry, () => {
      const answer = asked.answer as { refreshSeconds?: unknown } | null | undefined
      const shows: PluginSlotItems = {
        items: parseItems(entry.slot, asked.answer, this.check(pluginId)),
      }
      const refresh = Array.isArray(answer) ? undefined : answer?.refreshSeconds
      set(shows, 'refreshSeconds', parseRefresh(refresh))
      board.answered(pluginId, entryId, sessionId ?? null, locale, shows)
      return { ok: true, ...shows }
    })
  }

  /** The entries of a slot of every plugin that is on. */
  placed(slot: PluginPlacedSlot): PluginPlacedEntry[] {
    const locale = this.deps.locale()
    return this.deps.plugins().flatMap(({ id, title }) =>
      this.deps
        .slots(id)
        .filter((entry) => entry.slot === slot)
        .map((entry): PluginPlacedEntry => ({
          pluginId: id,
          entryId: entry.id,
          plugin: title,
          title: inLanguage(entry.title, locale),
          ...(entry.icon === undefined ? {} : { icon: entry.icon }),
          ...(entry.description ? { description: inLanguage(entry.description, locale) } : {}),
        })),
    )
  }

  async search(
    pluginId: string,
    entryId: string,
    query: string,
    locale: Locale = this.deps.locale(),
  ): Promise<PluginSlotSearchResult> {
    const entry = this.entry(pluginId, entryId)
    if (entry?.slot !== 'search.source') return NOT_FOUND
    const request: PluginSlotSearchRequest = { id: entry.id, query, locale }
    const asked = await this.ask(pluginId, entry, PLUGIN_SLOT_EVENTS.search, request)
    if ('error' in asked) return { ok: false, error: asked.error }
    return this.read(pluginId, entry, () => ({
      ok: true,
      rows: parseSearchRows(asked.answer, this.check(pluginId)),
    }))
  }

  /** Asks for the file one part of the text after the other, so a script may join them itself. */
  async export(
    pluginId: string,
    entryId: string,
    given: Pick<PluginSlotExportRequest, 'of' | 'title' | 'type' | 'text'>,
    locale: Locale = this.deps.locale(),
  ): Promise<PluginSlotExportResult> {
    const entry = this.entry(pluginId, entryId)
    if (entry?.slot !== 'export.format') return NOT_FOUND
    const parts = textParts(given.text)
    const file: Extract<PluginSlotExportResult, { ok: true }> = { ok: true, content: [] }
    for (const [i, text] of parts.entries()) {
      const request: PluginSlotExportRequest = {
        ...given,
        id: entry.id,
        locale,
        text,
        part: i + 1,
        parts: parts.length,
      }
      const asked = await this.ask(pluginId, entry, PLUGIN_SLOT_EVENTS.export, request, 'action')
      if ('error' in asked) return { ok: false, error: asked.error }
      const read = this.read(pluginId, entry, () => ({ ok: true, ...parseFilePart(asked.answer) }))
      if (!read.ok) return read
      if (read.name !== undefined) file.name = read.name
      if (read.content) file.content.push(read.content)
    }
    if (file.content.length > 0) return file
    return { ok: false, error: { code: 'invalid', detail: 'The answer has no text or base64' } }
  }

  private entry(pluginId: string, entryId: string): PluginSlotDecl | undefined {
    return this.deps.slots(pluginId).find((item) => item.id === entryId)
  }

  private check(pluginId: string): ViewCheck {
    const views = this.deps.views(pluginId).filter((view) => !view.page)
    return { views: new Set(views.map((view) => view.id)) }
  }

  private async session(
    sessionId: string | undefined,
    permissions: readonly string[],
  ): Promise<{ session?: PluginSessionInfo }> {
    if (sessionId === undefined || !permissions.includes('sessions.summary')) return {}
    const session = await this.deps.session(sessionId, permissions)
    return session ? { session } : {}
  }

  /** The script's first answer, or why there is none; `silent` when nothing listens for the event. */
  private async ask(
    pluginId: string,
    entry: PluginSlotDecl,
    event: string,
    request: unknown,
    deadline?: PluginDeadline,
  ): Promise<{ answer: unknown } | { error: PluginViewError; silent: boolean }> {
    const asked = await this.deps.ask(pluginId, slotTrigger(entry.id), event, request, deadline)
    if (!asked.ok) return { error: asked.error, silent: false }
    const { answers, errors } = asked.reply
    if (answers.length === 0) {
      return {
        error: silence(asked.reply, `No listener of ${event} answered`),
        silent: errors.length === 0,
      }
    }
    return { answer: answers.find((item) => item !== null && item !== undefined) }
  }

  /** Reads an answer, whose fault is the entry's to show. */
  private read<T extends { ok: true } | Failure>(
    pluginId: string,
    entry: PluginSlotDecl,
    parse: () => T,
  ): T | Failure {
    try {
      return parse()
    } catch (error) {
      if (!(error instanceof ViewDataError)) throw error
      this.deps.log('warn', `${pluginId} answered for ${entry.id} badly: ${error.message}`)
      return { ok: false, error: { code: 'invalid', detail: cut(error.message) } }
    }
  }

  /** What the script is told of what was clicked; null when it is gone, or not the plugin's to see. */
  private async about(
    subject: PluginSlotSubject,
    permissions: readonly string[],
    sessionId?: string,
  ): Promise<Partial<PluginSlotRunRequest> | null> {
    switch (subject.kind) {
      case 'text':
        return { text: subject.text, ...(subject.cut ? { cut: true } : {}) }
      case 'draft': {
        const base: Partial<PluginSlotRunRequest> = {
          text: subject.text,
          ...(subject.cut ? { cut: true } : {}),
        }
        if (
          sessionId !== undefined ||
          subject.projectPath === undefined ||
          !canSeeDraftProject(permissions)
        ) {
          return base
        }
        const project = await this.deps.project(subject.projectPath, permissions)
        return project ? { ...base, project } : base
      }
      case 'page':
        return { page: { url: subject.url, title: subject.title } }
      case 'artifact': {
        const artifact = await this.deps.artifact(subject.id)
        return artifact && { artifact: { id: subject.id, ...artifact } }
      }
      case 'session': {
        const { session } = await this.session(subject.id, permissions)
        return session ? { session } : null
      }
      case 'project': {
        const project = await this.deps.project(subject.path, permissions)
        return project && { project }
      }
      case 'item':
        return subject.id === undefined ? {} : { item: subject.id }
      case 'result':
        return { item: subject.id }
      case 'window':
        return {}
    }
  }
}

function inLanguage(texts: Readonly<Record<string, string>>, locale: string): string {
  return texts[locale] ?? texts[locale.split('-')[0]!] ?? texts.en ?? Object.values(texts)[0] ?? ''
}

function parseSearchRows(value: unknown, check: ViewCheck): PluginSearchRow[] {
  const given = value === undefined || value === null ? [] : value
  const ids = new Set<string>()
  // More than are listed are the least fitting: the script gives the best first.
  const rows = Array.isArray(given) ? given.slice(0, PLUGIN_SEARCH_LIMITS.rows) : given
  return array(rows, 'rows', PLUGIN_SEARCH_LIMITS.rows).map((item, i): PluginSearchRow => {
    const path = `rows[${i}]`
    const o = record(item, path)
    const row: PluginSearchRow = {
      id: rowId(o, path, ids),
      title: requiredText(o, 'title', path, PLUGIN_SEARCH_LIMITS.title),
      ...icon(o),
    }
    set(row, 'subtitle', optionalText(o, 'subtitle', path, PLUGIN_SEARCH_LIMITS.subtitle))
    set(row, 'open', opened(o, path, check))
    set(row, 'url', webPage(o, path))
    return row
  })
}

/** A text in the parts it crosses in, none of which ends between the halves of a character. */
export function textParts(text: string): string[] {
  const parts: string[] = []
  let from = 0
  while (from < text.length) {
    let to = Math.min(text.length, from + PLUGIN_EXPORT_LIMITS.part)
    if (to < text.length && /[\ud800-\udbff]/.test(text[to - 1]!)) to--
    parts.push(text.slice(from, to))
    from = to
  }
  return parts.length === 0 ? [''] : parts
}

/** One answer of a script that makes a file: a piece of it, its name, or nothing for this part. */
function parseFilePart(value: unknown): {
  name?: string
  content?: { text: string } | { base64: string }
} {
  if (value === undefined || value === null) return {}
  if (typeof value === 'string') return { content: { text: value } }
  const o = record(value, 'The answer')
  const error = optionalText(o, 'error', '', PLUGIN_SLOT_LIMITS.toast)
  if (error !== undefined && error.trim() !== '') return bad('The export', `failed: ${error}`)
  const out: ReturnType<typeof parseFilePart> = {}
  const name = optionalText(o, 'name', '', PLUGIN_EXPORT_LIMITS.name)
  // A name alone: never a path, nor a character a file's name cannot have.
  const plain = name?.replace(/[\\/:*?"<>|\p{Cc}]+/gu, ' ').trim()
  if (plain !== undefined && plain !== '' && !/^\.+$/.test(plain)) out.name = plain
  if (typeof o.text === 'string') out.content = { text: o.text }
  else if (typeof o.base64 === 'string') {
    if (!isBase64(o.base64)) return bad('base64', 'is not base64')
    out.content = { base64: o.base64 }
  } else if (o.text !== undefined || o.base64 !== undefined) return bad('text', 'must be text')
  return out
}

/** An artifact as an action is told of it. */
export function slotArtifact(found: FoundVersion): { title: string; type: string } {
  const canvas = found.files.some((file) => file.path === CANVAS_FILE)
  return {
    title: found.artifact.title,
    type: slotArtifactType(found.type?.name ?? null, canvas),
  }
}
