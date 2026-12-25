// Which tool calls make pictures, and what their results say of them. Tools differ: some carry the
// picture in the result, some name a file or a web address, and some give an id to ask for the
// picture with later. The host follows a call with these (agent-host/sessions/drawings.ts).

import { displayMcpCallsOf, KETTU_SERVER, parseJsonToolInput } from './mcp-call'
import { mediaKindOfName } from './media'
import type { ToolEntry } from './thread'

/** A picture a tool call makes, kept on the call by the host from its start to the picture. */
export interface ToolDrawing {
  /**
   * `drawing` until the picture is there, also past the call's own end when it said to ask again;
   * `left` when the turn ended, or the call did, without one.
   */
  state: 'drawing' | 'done' | 'failed' | 'left'
  prompt?: string
  /** Width over height as asked for, which holds the picture's place. */
  ratio?: number
  /** How many were asked for, when more than one. */
  count?: number
  model?: string
  /** The MCP server; absent for a tool of the agent's own. */
  server?: string
  /** Why there is none, in the tool's words. */
  reason?: string
  /** From the call to the picture. */
  ms?: number
}

const STATES: ReadonlySet<unknown> = new Set(['drawing', 'done', 'failed', 'left'])

export function isToolDrawing(value: unknown): value is ToolDrawing {
  if (typeof value !== 'object' || value === null) return false
  const drawing = value as Record<string, unknown>
  const texts = [drawing.prompt, drawing.model, drawing.server, drawing.reason]
  const numbers = [drawing.ratio, drawing.count, drawing.ms]
  return (
    STATES.has(drawing.state) &&
    texts.every((text) => text === undefined || typeof text === 'string') &&
    numbers.every((n) => n === undefined || (typeof n === 'number' && Number.isFinite(n)))
  )
}

const PROMPT_CHARS = 2000
const REASON_CHARS = 200
/** The most places held for one call, and pictures taken from one result. */
export const MAX_DRAWN = 8
const MIN_RATIO = 1 / 4
const MAX_RATIO = 4

// The titles the hosts give the agents' own image tools.
const OWN_TITLES: ReadonlySet<string> = new Set(['generate image', '生成图片'])
const PICTURE = /^(?:images?|img|imgs|pictures?|photos?|illustrations?|artworks?|logos?|posters?)$/
const DRAWS =
  /^(?:generat\w*|gen|creat\w*|mak(?:e|es|ing)|draw\w*|paint\w*|edit\w*|modify|remix|compos\w*|combin\w*|blend|inpaint\w*|outpaint\w*|upscale\w*|variations?|design|render|text|txt)$/
const WHOLE = /^(?:imagegen|imagine|text2im(?:age|g)|txt2img|t2i|im(?:age|g)2im(?:age|g)|i2i)$/
// Words of tools that look for, read or shoot pictures, or make something else out of them.
const OTHER =
  /^(?:screenshots?|snapshots?|capture|search|find|list|get|read|fetch|describe|analy[sz]e|recogni[sz]e|ocr|delete|remove|upload|containers?|docker|video|videos|audio|speech|music)$/

const TITLE = /^(\S+)\s*[:：]\s*(\S+)$/

interface NamedTool {
  server: string | null
  tool: string
  args: Record<string, unknown> | null
}

/** The tool a call runs, by its title; null for one that is none of an MCP server's. */
function namedTool(entry: Pick<ToolEntry, 'title' | 'rawInput'>): NamedTool | null {
  const args = parseJsonToolInput(entry.rawInput)
  const shown = displayMcpCallsOf(entry.title, entry.rawInput)
  if (shown) {
    const call = shown.calls.length === 1 ? shown.calls[0]! : null
    if (!call?.direct || call.server === KETTU_SERVER) return null
    return { server: call.server, tool: call.tool, args: shown.unwrappedArgs ?? args }
  }
  const title = entry.title.trim()
  const parts = TITLE.exec(title)
  if (parts) return { server: parts[1]!, tool: parts[2]!, args }
  return /^\S+$/.test(title) ? { server: null, tool: title, args } : null
}

const wordsOf = (name: string): string[] =>
  name
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z\d]+/)
    .filter(Boolean)

function drawsByName(words: readonly string[]): boolean {
  if (words.some((word) => OTHER.test(word))) return false
  if (words.some((word) => WHOLE.test(word))) return true
  return words.some((word) => PICTURE.test(word)) && words.some((word) => DRAWS.test(word))
}

const textOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

function firstText(args: Record<string, unknown>, names: readonly string[]): string | undefined {
  for (const name of names) {
    const text = textOf(args[name])
    if (text !== undefined) return text
  }
  return undefined
}

const PROMPTS = ['prompt', 'instruction', 'instructions', 'description', 'text', 'input']
const SIZES = ['size', 'aspect_ratio', 'aspectRatio', 'ratio', 'image_size', 'resolution']
const COUNTS = ['n', 'count', 'num_images', 'numImages', 'number_of_images', 'num_outputs']

function ratioOf(args: Record<string, unknown>): number | undefined {
  const pairs: [unknown, unknown][] = [[args.width, args.height]]
  for (const name of SIZES) {
    const match = /^(\d+(?:\.\d+)?)\s*[x*:/]\s*(\d+(?:\.\d+)?)$/i.exec(textOf(args[name]) ?? '')
    if (match) pairs.push([match[1], match[2]])
  }
  for (const [width, height] of pairs) {
    const ratio = Number(width) / Number(height)
    if (Number.isFinite(ratio) && ratio > 0) return clampRatio(ratio)
  }
  return undefined
}

/** A width over height that a place in the thread can have. */
export const clampRatio = (ratio: number): number => Math.min(MAX_RATIO, Math.max(MIN_RATIO, ratio))

// An input too long to store is cut, and no longer reads as JSON.
function promptOfCut(raw: string | undefined): string | undefined {
  const match = /"prompt"\s*:\s*"((?:[^"\\]|\\.)+)/.exec(raw ?? '')
  return match ? textOf(match[1]!.replace(/\\n/g, '\n').replace(/\\(["\\/])/g, '$1')) : undefined
}

export interface DrawingCall {
  /** False for a call that may make a picture by its input alone, which only its result can tell. */
  certain: boolean
  facts: Omit<ToolDrawing, 'state' | 'reason' | 'ms'>
}

/** What a tool call says of the picture it makes; null for a call that makes none. */
export function drawingCall(
  entry: Pick<ToolEntry, 'title' | 'toolKind' | 'rawInput' | 'description'>,
): DrawingCall | null {
  if (OWN_TITLES.has(entry.title.trim().toLowerCase())) {
    const prompt = textOf(entry.description) ?? promptOfCut(entry.rawInput)
    return { certain: true, facts: prompt ? { prompt: prompt.slice(0, PROMPT_CHARS) } : {} }
  }
  const named = mayDraw(entry) ? namedTool(entry) : null
  if (!named) return null
  const words = wordsOf(named.tool)
  const certain = drawsByName(words)
  const args = named.args ?? {}
  const prompt =
    firstText(args, certain ? PROMPTS : PROMPTS.slice(0, 1)) ?? promptOfCut(entry.rawInput)
  if (!certain && (prompt === undefined || words.some((word) => OTHER.test(word)))) return null
  const ratio = ratioOf(args)
  const count = COUNTS.map((name) => Number(args[name])).find((n) => Number.isInteger(n) && n > 1)
  const model = textOf(args.model)
  return {
    certain,
    facts: {
      ...(prompt !== undefined ? { prompt: prompt.slice(0, PROMPT_CHARS) } : {}),
      ...(ratio !== undefined ? { ratio } : {}),
      ...(count !== undefined ? { count: Math.min(count, MAX_DRAWN) } : {}),
      ...(model !== undefined ? { model: model.slice(0, 120) } : {}),
      ...(named.server !== null ? { server: named.server } : {}),
    },
  }
}

/** Whether a call is of a kind whose result may bring a picture: an MCP server's tool. */
export function mayDraw(entry: Pick<ToolEntry, 'title' | 'toolKind' | 'rawInput'>): boolean {
  if (entry.toolKind === 'other') return true
  return entry.toolKind === 'execute' && displayMcpCallsOf(entry.title, entry.rawInput) !== null
}

/** The server a call goes to, to tell whether two calls go to the same; null when not known. */
export const drawingServer = (entry: Pick<ToolEntry, 'title' | 'rawInput'>): string | null =>
  namedTool(entry)?.server ?? null

const JOB =
  /(?:^|[^a-z\d])(?:id|job|task|request|prediction|generation|ticket)["'`]?\s*(?:[:=]|is\b)?\s*["'`]?([a-z\d][\w.:-]{4,127})/gi

/** The ids a result gives to ask for its picture with; each has a digit, as a plain word has not. */
export function jobIdsOf(text: string): string[] {
  const ids = new Set<string>()
  for (const match of text.matchAll(JOB)) {
    const id = match[1]!.replace(/[.:-]+$/, '')
    if (/\d/.test(id) && id.length >= 5) ids.add(id)
    if (ids.size >= MAX_DRAWN) break
  }
  return [...ids]
}

/** The texts in a value of JSON, a few levels deep. */
function stringsIn(value: unknown, depth = 6, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value)
  else if (typeof value === 'object' && value !== null && depth > 0) {
    for (const item of Object.values(value)) stringsIn(item, depth - 1, out)
  }
  return out
}

/** Whether a call's input passes on one of `ids` as it was given. */
export function asksFor(rawInput: string | undefined, ids: ReadonlySet<string>): string | null {
  const input = ids.size > 0 ? parseJsonToolInput(rawInput) : null
  return (
    (input &&
      stringsIn(input)
        .find((text) => ids.has(text.trim()))
        ?.trim()) ??
    null
  )
}

const RESULT_CHARS = 64 * 1024
const FOUND_MAX = 32
const URL_TEXT = /https?:\/\/[^\s"'`<>()[\]{}\\]+/gi
const QUOTED = /(["'`])((?:(?!\1)[^\n])+)\1/g
const LINKED = /\]\(\s*<?([^)\n>]+)>?\s*\)/g
// From where a path starts, so that a folder's name may hold spaces.
const STARTED =
  /(?:^|[\s:(=])((?:file:\/\/|~|[a-z]:)?[\\/][^\n"'`]*?\.(?:png|jpe?g|jfif|webp|gif|avif|bmp|svg))(?=$|[\s,;)\]"'`.])/gim

/** The text of a result that shows as a code block, without the block's fences. */
export const unfenced = (text: string): string =>
  text.replace(/^(`{3,})[^\n]*\n([\s\S]*?)\n?\1\s*$/, '$2')

export interface NamedPictures {
  /** Paths as written. Whether such a file is there, and new, is for the host to check. */
  files: string[]
  /** Web addresses, those that end like a picture first. */
  urls: string[]
}

/** The picture files and web addresses that a tool's result names. */
export function namedPictures(text: string): NamedPictures {
  const cut = unfenced(text).slice(0, RESULT_CHARS)
  let texts = [cut]
  if (/^\s*[[{]/.test(cut)) {
    try {
      texts = stringsIn(JSON.parse(cut))
    } catch {
      // Not JSON after all, as a list written by Python: read as text.
    }
  }
  const files = new Set<string>()
  const urls = new Set<string>()
  const file = (written: string): void => {
    const path = written.trim()
    if (path === '' || path.length > 1024 || files.size >= FOUND_MAX) return
    if (/^[a-z][a-z\d+.-]+:/i.test(path) && !/^file:/i.test(path)) return
    if (mediaKindOfName(path) === 'image') files.add(path)
  }
  for (const part of texts) {
    for (const [found] of part.matchAll(URL_TEXT)) {
      if (urls.size < FOUND_MAX) urls.add(found.replace(/[.,;:!?]+$/, ''))
    }
    const rest = part.replace(URL_TEXT, ' ')
    file(rest)
    for (const match of rest.matchAll(QUOTED)) file(match[2]!)
    for (const match of rest.matchAll(LINKED)) file(match[1]!)
    for (const match of rest.matchAll(STARTED)) file(match[1]!)
    for (const word of rest.split(/\s+/)) {
      file(word.replace(/^[([{<"'`]+/, '').replace(/[)\]}>"'`.,;:]+$/, ''))
    }
  }
  const named = (url: string): boolean => mediaKindOfName(url.replace(/[?#].*$/, '')) === 'image'
  const all = [...urls]
  return { files: [...files], urls: [...all.filter(named), ...all.filter((url) => !named(url))] }
}

/** Whether a web address ends like a picture's, or says in its query that it is one. */
export const pictureAddress = (url: string): boolean =>
  mediaKindOfName(url.replace(/[?#].*$/, '')) === 'image' ||
  /[?&][^=&]+=[^&]*\.(?:png|jpe?g|webp|gif)(?:&|$)/i.test(url)

/** Why a call failed, in one line of its own words. */
export function failureOf(text: string): string | undefined {
  const body = unfenced(text).trim()
  let words = body
  if (/^[[{]/.test(body)) {
    try {
      const parsed = JSON.parse(body) as { error?: unknown; message?: unknown }
      const error = parsed.error as { message?: unknown } | string | undefined
      words =
        textOf(typeof error === 'object' ? error?.message : error) ?? textOf(parsed.message) ?? body
    } catch {
      // As written.
    }
  }
  const line = words
    .split('\n')
    .map((one) => one.replace(/^\s*(?:error\s*:\s*)+/i, '').trim())
    .find((one) => one !== '')
  if (line === undefined) return undefined
  return line.length > REASON_CHARS ? `${line.slice(0, REASON_CHARS - 1)}…` : line
}
