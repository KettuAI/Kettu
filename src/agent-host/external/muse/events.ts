// What Muse's chat history means: which events are the user's words, the assistant's answers, its
// notes on the way and its files, and whether an answer is still being written. The rules follow
// mused 0.2.2 (MIT, Copyright (c) 2026 yodeput),
// https://github.com/yodeput/mused/blob/v0.2.2/crates/mused-core/src/media.rs

import {
  list,
  record,
  text,
  time,
  type ExternalFile,
  type ExternalMessage,
  type ExternalRead,
  type Json,
} from '../types'

export const ENDED: ReadonlySet<string> = new Set([
  'completed',
  'complete',
  'done',
  'failed',
  'error',
  'cancelled',
  'canceled',
  'interrupted',
])

const IMAGE_NAMES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
}

/** Where mused puts the paths of images it uploaded with a message. */
const UPLOADED = /\n*\[Attached (?:image|file): [^\]\n]*\]\s*$/
const WIDGET_LINE = /^[ \t]*\[\[hatch_widget:([^\]\r\n]+)\]\][ \t]*$/
const QUOTE = /^(?: {0,3}>[ \t]?)+/
const LIST_ITEM = /^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+/
// Not trim(), which takes other spaces for blank too.
const BLANK = /^[ \t]*$/
const FENCE = /^[ \t]*(`{3,}|~{3,})(.*)$/

const widthOf = (blank: string): number => blank.replaceAll('\t', '    ').length
const indentOf = (line: string): number => widthOf(/^[ \t]*/.exec(line)![0])

/** Tells of a text's lines, asked in order, which belong to a code fence, in lists and quotes too. */
function codeLines(): (line: string) => boolean {
  let fence: { mark: string; quoted: boolean; within: number; most: number } | null = null
  let quoted = false
  // How far in the text of each list item around the line starts, the outermost first.
  let items: number[] = []
  return (line) => {
    const quote = QUOTE.exec(line)?.[0] ?? ''
    if (fence && (quote || !fence.quoted)) {
      const body = fence.quoted ? line.slice(quote.length) : line
      // A line further out than its list item ends the fence unclosed.
      if (BLANK.test(body) || indentOf(body) >= fence.within) {
        const [, mark = '', rest = ''] = FENCE.exec(body) ?? []
        const closes =
          mark.startsWith(fence.mark) && BLANK.test(rest) && indentOf(body) <= fence.most
        if (closes) fence = null
        return true
      }
    }
    fence = null
    if (quoted !== (quote !== '')) items = []
    quoted = quote !== ''
    let rest = line.slice(quote.length)
    if (BLANK.test(rest)) return false
    const indent = indentOf(rest)
    items = items.filter((width) => width <= indent)
    let column = 0
    for (let item = LIST_ITEM.exec(rest); item; item = LIST_ITEM.exec(rest)) {
      column += widthOf(item[0])
      items.push(column)
      rest = rest.slice(item[0].length)
    }
    column += indentOf(rest)
    const [, mark, info = ''] = FENCE.exec(rest) ?? []
    // Four spaces make a line code by itself, except further down in a list item.
    if (!mark || (items.length === 0 && column > 3)) return false
    if (mark.startsWith('`') && info.includes('`')) return false
    const within = items.at(-1) ?? 0
    fence = { mark, quoted, within, most: Math.max(within + 3, column) }
    return true
  }
}

function isOptionWidget(widget: Json): boolean {
  const kind = (text(widget.kind) ?? text(widget.type))?.trim().toLowerCase()
  return kind === undefined || kind.includes('option') || kind.includes('choice')
}

function widgetOptions(widget: Json): string[] {
  const data = record(widget.data)
  const items = [data.options, data.choices, widget.options, widget.choices].find(
    (value): value is unknown[] => Array.isArray(value) && value.length > 0,
  )
  if (!items) return []
  return items.flatMap((item) => {
    const o = record(item)
    const label = [item, o.label, o.text, o.title, o.name, o.value].map(text).find(Boolean)
    const clean = label?.replace(/[\r\n]+/g, ' ').trim()
    return clean ? [clean] : []
  })
}

function safeFence(body: string): string {
  let len = 3
  for (const m of body.matchAll(/`+/g)) {
    if (m[0].length + 1 > len) len = m[0].length + 1
  }
  return '`'.repeat(len)
}

function renderWidget(widget: Json): string {
  if (isOptionWidget(widget)) {
    const options = widgetOptions(widget)
    if (options.length > 0) {
      const rows = options.map((o) => `| ${o.replaceAll('|', '\\|')} |`).join('\n')
      const fence = safeFence(rows)
      return `${fence}ui choice\nliteral: true\n| Option |\n| --- |\n${rows}\n${fence}`
    }
  }
  return text(widget.fallback_text) ?? text(widget.display_text) ?? ''
}

function resolveWidgets(raw: string, event: Json, payload: Json): string {
  if (!raw.includes('[[hatch_widget:')) return raw
  const byId = new Map<string, Json>()
  for (const w of [...list(event.widgets), ...list(payload.widgets)]) {
    const id = text(w.widget_id) ?? text(w.id)
    if (id) byId.set(id.trim(), w)
  }
  const lines = raw.split(/\r?\n/)
  const out: string[] = []
  const isCode = codeLines()
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (isCode(line)) {
      out.push(line)
      continue
    }
    const match = WIDGET_LINE.exec(line)
    if (!match) {
      out.push(line)
      continue
    }
    const widget = byId.get(match[1]!.trim())
    const rendered = widget ? renderWidget(widget) : ''
    if (rendered) {
      out.push(rendered)
    } else if (out.at(-1)?.trim() === '' && lines[i + 1]?.trim() === '') {
      i++
    }
  }
  return out.join('\n')
}

const metadataOf = (payload: Json): Json => {
  const { metadata } = payload
  if (typeof metadata !== 'string') return record(metadata)
  try {
    return record(JSON.parse(metadata))
  } catch {
    return {}
  }
}

const eventText = (event: Json): string => {
  const payload = record(event.payload)
  const found = [payload.display_text, payload.content, event.display_text, event.text]
  return found.find((value): value is string => typeof value === 'string') ?? ''
}

function isCommentary(payload: Json): boolean {
  const places = [payload, metadataOf(payload), record(record(payload.message).metadata)]
  return places.some(
    (place) =>
      place.public_commentary === true ||
      [place.message_kind, place.recipient, place.channel].some(
        (value) => typeof value === 'string' && value.trim().toLowerCase() === 'commentary',
      ),
  )
}

function isStreaming(event: Json, payload: Json): boolean {
  if (metadataOf(payload).streaming === true) return true
  if (payload.streaming === true || event.streaming === true) return true
  if (payload.display_text_ready === false) return true
  const status = text(payload.status)
  return status !== null && !ENDED.has(status.trim().toLowerCase())
}

/** The session an event names, by which the main conversation's own id is learned. */
export function eventSession(event: Json): string | null {
  const payload = record(event.payload)
  for (const place of [payload, record(payload.chat_context), event]) {
    const id = text(place.session_id) ?? text(place.chat_id)
    if (id) return id
  }
  return null
}

/** A path on the assistant's computer, or nothing when it leads out of its own folder. */
function remotePath(value: unknown): string | null {
  const given = text(value)?.trim()
  if (!given) return null
  let path = given.replace(/^(?:file|sandbox):\/\//, '')
  path = path.replace(/^\/home\/hatch\//, '')
  if (/^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith('/')) return null
  return path.split('/').some((part) => part === '..' || part === '') ? null : path
}

export function eventFiles(event: Json): ExternalFile[] {
  const payload = record(event.payload)
  if (payload.kind === 'browser_task') return []
  const data = record(payload.data)
  const raw = [
    ...list(event.resources),
    ...list(payload.resources),
    ...list(data.images).map((item): Json => ({ kind: 'image', ...item })),
    ...list(data.files),
    ...list(data.videos),
    ...[data.image].flatMap((item): Json[] =>
      list([item]).map((one) => ({ kind: 'image', ...one })),
    ),
    ...list([data.file]),
  ]
  const files = new Map<string, ExternalFile>()
  for (const item of raw) {
    if (item.missing === true) continue
    const meta = metadataOf(item)
    const source = [meta.path, item.path, item.uri, item.url]
      .map(remotePath)
      .find((path) => path !== null)
    // Its browser's own snapshots are no part of the answer.
    if (source?.includes('.hatch-browser/')) continue
    const name =
      source?.split('/').at(-1) ?? text(item.label) ?? text(item.name) ?? text(meta.name) ?? 'file'
    const ending = name.split('.').at(-1)?.toLowerCase() ?? ''
    const given = [item.mime_type, item.mime, meta.mime_type, meta.mime].map(text).find(Boolean)
    const mimeType =
      given ??
      IMAGE_NAMES[ending] ??
      (item.kind === 'image' ? 'image/png' : 'application/octet-stream')
    files.set(source ?? name, { name, mimeType, source: source ?? null })
  }
  return [...files.values()]
}

const seqOf = (event: Json): number => (typeof event.seq === 'number' ? event.seq : 0)

function eventId(event: Json): string {
  const payload = record(event.payload)
  const named = text(payload.message_id) ?? text(event.message_id) ?? text(event.id)
  return named ?? `seq:${seqOf(event)}`
}

/** Whether an event belongs to work the assistant gave a helper, which is none of the answer. */
function isAside(payload: Json): boolean {
  if (payload.stream_lane === 'subagent' || payload.transcript_surface === 'subagent') return true
  // A reply under a message is a remark in the app, unless the conversation is a thread itself.
  return payload.reply_to_message_id != null && payload.is_thread !== true && !isUnasked(payload)
}

/**
 * Whether the assistant wrote it by itself, such as what a scheduled task found: Muse has it reply
 * to the run it came from rather than to a message.
 */
function isUnasked(payload: Json): boolean {
  const metadata = metadataOf(payload)
  if (metadata.proactive === true) return true
  const replied = text(payload.reply_to_message_id)
  return replied !== null && replied === text(metadata.root_message_execution_id)
}

function dedupeFiles(files: readonly ExternalFile[], seen: Set<string>): ExternalFile[] {
  return files.filter((file) => {
    if (file.source === null) return true
    if (seen.has(file.source)) return false
    seen.add(file.source)
    return true
  })
}

export interface MuseRead extends ExternalRead {
  /**
   * Replies to the user's last message that show nothing, since all they said was a widget there
   * is no text for: no messages, but they tell that the assistant answered, and whether it still
   * writes.
   */
  unshown: string[]
}

/** The messages in `events`, the oldest first, and whether the last one is still answered. */
export function readEvents(events: readonly Json[]): MuseRead {
  const ordered = [...events].sort((a, b) => seqOf(a) - seqOf(b))
  const messages: ExternalMessage[] = []
  const seenSources = new Set<string>()
  let unshown: string[] = []
  // Null until the user's last message is in sight: an older one may lie before these events.
  let working: boolean | null = null
  for (const event of ordered) {
    const payload = record(event.payload)
    const name = event.event_name
    const at = [event.occurred_at_ms, event.created_at, payload.created_at, event.timestamp]
      .map(time)
      .reduce((first, value) => first ?? value)
    if (name === 'message.user') {
      seenSources.clear()
      unshown = []
      const words = eventText(event).replace(UPLOADED, '')
      const ref = text(payload.request_id) ?? text(payload.client_message_id)
      const own = eventFiles(event)
      working = true
      if (words.trim() || own.length > 0) {
        messages.push({ id: eventId(event), at, kind: 'user', text: words, files: own, ref })
      }
      continue
    }
    if (name === 'delta.presentation') {
      if (isAside(payload)) continue
      // It comes before or after the words it belongs to, so it is a message of its own.
      const files = dedupeFiles(eventFiles(event), seenSources)
      if (files.length === 0) continue
      const shown = { text: '', files, streaming: false, proactive: isUnasked(payload) }
      messages.push({ id: eventId(event), at, kind: 'agent', ...shown })
      continue
    }
    if (name !== 'message.assistant' || isAside(payload)) continue
    const rawWords = eventText(event)
    if (isCommentary(payload)) {
      if (rawWords.trim())
        messages.push({ id: eventId(event), at, kind: 'thought', text: rawWords.trim() })
      continue
    }
    const words = resolveWidgets(rawWords, event, payload)
    const streaming = isStreaming(event, payload)
    const proactive = isUnasked(payload)
    const rawFiles = eventFiles(event)
    const own = dedupeFiles(rawFiles, seenSources)
    if (!words.trim() && own.length === 0) {
      if (proactive) continue
      if (rawWords.trim()) unshown.push(`${eventId(event)}\0${rawWords}`)
      if (streaming) working = true
      else if (rawFiles.length > 0 || rawWords.trim()) working = false
      continue
    }
    if (!proactive) working = streaming
    messages.push({
      id: eventId(event),
      at,
      kind: 'agent',
      text: streaming ? words.trimStart() : words.trim(),
      files: own,
      streaming,
      proactive,
    })
  }
  return { messages, working, asks: [], unshown }
}
