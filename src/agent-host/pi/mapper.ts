// Turns what `pi --mode rpc` sends into the patches and effects every protocol's mapper produces:
// the events of a running turn, and the entries of a session's tree when its history is replayed.

import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { crlfToLf, encodeOldEol } from '@shared/diff-hunks'
import type { LastRequest } from '@shared/model-requests'
import { addSpeedSample, latestTime, timeRequest } from '@shared/output-speed'
import type { Platform } from '@shared/platform'
import {
  cutToolOutput,
  trimToolOutputDelta,
  type DiffContent,
  type SessionUsage,
  type SessionUsageCost,
  type ThreadEntry,
  type TokenTotals,
  type ToolContent,
  type ToolEntry,
  type ToolKind,
  type UserContent,
} from '@shared/thread'
import type { AutoCompactPolicy } from '../auto-compact/effective-window'
import {
  createPiAutoCompactState,
  pendingCompactionUsage,
  withPiAutoCompact,
  type PiAutoCompactState,
} from './auto-compact'
import { diffHunks, fenced } from '../codex/mapper'
import type { RewindPoint } from '../connection'
import { t } from '../i18n'
import { isClaudeRowlessCall, isClaudeRowWhenFailed } from '../plan-tool'
import {
  appendContent,
  base64Size,
  imageCount,
  attachmentCount,
  parseReplayedText,
  replayedAttachment,
} from '../replayed-content'
import {
  addEntry,
  addTokenTotals,
  commandDescription,
  compactionEntryId,
  findActiveToolEntryId,
  findMessageEntryId,
  messageEntryId,
  titleWithoutAhead,
  sanitizeModelRetryError,
  toLf,
  toolEffects,
  toolEntryId,
  withoutAhead,
  taskNotification,
  type MapperContext,
  type MapperOutput,
} from '../session-updates'
import { estimateRowCost, normalizeModel } from '../usage/model'
import {
  SUBAGENT_NOTIFY_CUSTOM_TYPE,
  type PiContent,
  type PiEntry,
  type PiEvent,
  type PiMessage,
  type PiMessageDelta,
  type PiStats,
  type PiToolResult,
  type PiUiRequest,
  type PiUsage,
} from './protocol'
import { confirmedPiCost, nonNegInt, nonNegNum, parsePiTimes, piModelName } from './usage'

/** A running command's output reaches the thread at most this often. */
const OUTPUT_EVERY_MS = 150
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g
const SHELL_TOOLS: ReadonlySet<string> = new Set(['bash', 'powershell'])
const FILE_WRITES: ReadonlySet<string> = new Set(['edit', 'write'])

function output(): MapperOutput {
  return { patches: [], effects: [] }
}

const cut = cutToolOutput

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

function normalizeWindowsShellPath(filePath: string): string {
  if (!filePath.startsWith('/') || filePath.startsWith('//') || filePath.includes('\\')) {
    return filePath
  }
  const match = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(filePath)
  if (!match) return filePath
  const suffix = match[2]?.replaceAll('/', '\\')
  return `${match[1]!.toUpperCase()}:\\${suffix ?? ''}`
}

/**
 * Candidate lexical paths Pi may open for one tool argument:
 * - `primary`: direct paths in Pi 1.11+ literal-first order, followed by legacy Pi <= 1.10
 *   normalized forms (leading `@` stripped and/or Unicode spaces folded to ASCII).
 * - `variants`: macOS / Unicode spelling fallbacks Pi's `resolveReadPath` tries when the literal
 *   path does not exist (narrow no-break space before AM/PM, NFD/NFC, curly/straight apostrophe,
 *   and combinations).
 */
export interface PiPathCandidates {
  primary: string[]
  variants: string[]
}

function resolveSinglePiPath(
  input: string,
  cwd: string,
  platform: Platform,
  home: string,
): string | null {
  if (input === '' || input.includes('\0')) return null
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  let target = input
  if (platform === 'win32') target = normalizeWindowsShellPath(target)

  if (target === '~') {
    target = home
  } else if (target.startsWith('~/') || (platform === 'win32' && target.startsWith('~\\'))) {
    target = pathApi.join(home, target.slice(2))
  } else if (/^file:\/\//i.test(target)) {
    try {
      target = fileURLToPath(target)
    } catch {
      return null
    }
  }

  return pathApi.isAbsolute(target) ? pathApi.resolve(target) : pathApi.resolve(cwd, target)
}

/**
 * Resolves a path literally as written, matching Pi 1.11+ `resolveToCwd`:
 * - preserves literal leading `@` and Unicode spaces (for example `@types/global.d.ts`)
 * - converts Git Bash / MSYS / Cygwin / WSL drive paths on Windows
 * - expands `~` and `~/` (and `~\` on Windows) against `homeDir`
 * - decodes `file://` URLs via `fileURLToPath`
 * - resolves relative paths against `cwd`
 *
 * Returns `null` when the input is empty, contains a NUL byte, or has an invalid `file://` URL.
 */
export function resolvePiPath(
  raw: string,
  cwd: string,
  options: { homeDir?: string; platform?: Platform } = {},
): string | null {
  if (raw === '' || raw.includes('\0')) return null
  const platform = options.platform ?? (process.platform as Platform)
  const home = options.homeDir ?? os.homedir()
  return resolveSinglePiPath(raw, cwd, platform, home)
}

/**
 * Expands a raw Pi tool path into every direct and macOS/Unicode spelling candidate that Pi
 * (both 1.11+ literal-first and <= 1.10 normalized) may open. Fails closed (`null`) if the input
 * or any direct interpretation is empty, contains NUL, or has a malformed `file://` URL.
 */
export function resolvePiPathCandidates(
  raw: string,
  cwd: string,
  options: { homeDir?: string; platform?: Platform } = {},
): PiPathCandidates | null {
  if (raw === '' || raw.includes('\0')) return null
  const platform = options.platform ?? (process.platform as Platform)
  const home = options.homeDir ?? os.homedir()

  const rawForms: string[] = [raw]
  const foldedSpaces = raw.replace(UNICODE_SPACES, ' ')
  const strippedAt = raw.startsWith('@') ? raw.slice(1) : raw
  const legacyNormalized = foldedSpaces.startsWith('@') ? foldedSpaces.slice(1) : foldedSpaces

  for (const form of [legacyNormalized, strippedAt, foldedSpaces]) {
    if (!rawForms.includes(form)) rawForms.push(form)
  }

  const primarySet = new Set<string>()
  const primary: string[] = []
  for (const form of rawForms) {
    const resolved = resolveSinglePiPath(form, cwd, platform, home)
    if (resolved === null) return null
    if (!primarySet.has(resolved)) {
      primarySet.add(resolved)
      primary.push(resolved)
    }
  }

  const variantSet = new Set<string>()
  const addVariant = (candidate: string): void => {
    if (candidate !== '' && !primarySet.has(candidate)) variantSet.add(candidate)
  }
  for (const base of primary) {
    const seeds = new Set<string>([base])
    const asciiSpaces = base.replace(UNICODE_SPACES, ' ')
    if (asciiSpaces !== base) {
      seeds.add(asciiSpaces)
      addVariant(asciiSpaces)
    }
    const nfd = base.normalize('NFD')
    const nfc = base.normalize('NFC')
    if (nfd !== base) {
      seeds.add(nfd)
      addVariant(nfd)
    }
    if (nfc !== base) {
      seeds.add(nfc)
      addVariant(nfc)
    }
    for (const seed of [...seeds]) {
      const nnbspDot = seed.replace(/ (AM|PM)\./g, '\u202F$1.')
      const nnbspWord = seed.replace(/ (AM|PM)(?=[.\s_-]|$)/g, '\u202F$1')
      const nbspDot = seed.replace(/ (AM|PM)\./g, '\u00A0$1.')
      for (const spaceVariant of [nnbspDot, nnbspWord, nbspDot]) {
        if (spaceVariant !== seed) {
          seeds.add(spaceVariant)
          addVariant(spaceVariant)
        }
      }
    }
    for (const seed of seeds) {
      const curly = seed.replace(/'/g, '\u2019')
      if (curly !== seed) addVariant(curly)
      const straight = seed.replace(/[\u2018\u2019]/g, "'")
      if (straight !== seed) addVariant(straight)
    }
  }

  return { primary, variants: [...variantSet] }
}

/** Whether a tool call changes the file its `path` names. */
export function writesFile(name: string): boolean {
  return FILE_WRITES.has(name)
}

/** The file a call of pi's file tools names, as an absolute path. */
export function toolPath(args: unknown, cwd: string): string | null {
  const input = record(args)
  const file = str(input.path) ?? str(input.file_path)
  return file ? resolvePiPath(file, cwd) : null
}

/** A tool's MCP name `mcp__<server>__<tool>` as its parts, or null for one of pi's own. */
export function mcpTool(name: string): { server: string; tool: string } | null {
  const match = /^mcp__(.+?)__(.+)$/.exec(name)
  return match ? { server: match[1]!, tool: match[2]! } : null
}

/** Each replacement an `edit` call asks for: in `edits`, or alone in older calls. */
function editsOf(args: Record<string, unknown>): { oldText: string; newText: string }[] {
  const edits: { oldText: string; newText: string }[] = []
  const take = (value: unknown): void => {
    const edit = record(value)
    if (typeof edit.oldText === 'string' && typeof edit.newText === 'string') {
      edits.push({ oldText: edit.oldText, newText: edit.newText })
    }
  }
  take(args)
  let list: unknown = args.edits
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list)
    } catch {
      list = null
    }
  }
  if (Array.isArray(list)) list.forEach(take)
  return edits
}

type ToolFacts = Pick<ToolEntry, 'title' | 'toolKind' | 'locations' | 'content'> &
  Pick<Partial<ToolEntry>, 'rawInput' | 'description'>

function shortOneLine(text: string, limit = 80): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed === '') return ''
  const chars = [...collapsed]
  return chars.length > limit
    ? `${chars
        .slice(0, Math.max(0, limit - 1))
        .join('')
        .trimEnd()}…`
    : collapsed
}

function listStepNames(items: unknown): string[] {
  if (!Array.isArray(items)) return []
  const names: string[] = []
  for (const item of items) {
    const obj = record(item)
    const label = str(obj.label) ?? str(obj.agent) ?? str(obj.key)
    if (label) names.push(shortOneLine(label, 32))
  }
  return names
}

function subagentToolFacts(
  name: string,
  input: Record<string, unknown>,
  raw: string | null,
): ToolFacts {
  const withRaw = raw ? { rawInput: raw } : {}
  switch (name) {
    case 'subagent': {
      const workflow = str(input.workflow)
      const label = str(input.label)
      const agent = str(input.agent)
      const task = str(input.task)
      const tasks = Array.isArray(input.tasks) ? input.tasks : null
      const chain = Array.isArray(input.chain) ? input.chain : null
      let title = 'Subagent'
      if (workflow) {
        title = label
          ? `Subagent workflow (${workflow}): ${shortOneLine(label, 60)}`
          : `Subagent workflow: ${shortOneLine(workflow, 60)}`
      } else if (tasks && tasks.length > 0) {
        const names = listStepNames(tasks)
        const shown = names.slice(0, 3).join(', ')
        const more = names.length > 3 ? ` +${names.length - 3}` : ''
        title = shown
          ? `Subagents (${tasks.length}): ${shown}${more}`
          : `Subagents (${tasks.length})`
      } else if (chain && chain.length > 0) {
        const names = listStepNames(chain)
        const shown = names.slice(0, 3).join(' -> ')
        const more = names.length > 3 ? ` +${names.length - 3}` : ''
        title = shown
          ? `Subagent chain (${chain.length}): ${shown}${more}`
          : `Subagent chain (${chain.length})`
      } else if (label && agent && label.toLowerCase() !== agent.toLowerCase()) {
        title = `Subagent (${agent}): ${shortOneLine(label, 70)}`
      } else if (label) {
        title = `Subagent: ${shortOneLine(label, 80)}`
      } else if (agent) {
        title = `Subagent: ${shortOneLine(agent, 80)}`
      } else if (task) {
        title = `Subagent: ${shortOneLine(task, 80)}`
      }
      const description =
        task && !title.includes(shortOneLine(task, 40)) ? shortOneLine(task, 160) : undefined
      return {
        title,
        toolKind: 'other',
        locations: [],
        content: [],
        ...withRaw,
        ...(description ? { description } : {}),
      }
    }
    case 'bg_wait': {
      const ids = Array.isArray(input.ids)
        ? input.ids.filter((id): id is string => typeof id === 'string' && id.trim() !== '')
        : []
      const single = str(input.asyncId) ?? str(input.runId) ?? str(input.id)
      let title = 'Wait for background subagents'
      if (ids.length === 1) title = `Wait for subagent: ${shortOneLine(ids[0]!, 60)}`
      else if (ids.length > 1) title = `Wait for ${ids.length} subagents`
      else if (single) title = `Wait for subagent: ${shortOneLine(single, 60)}`
      return { title, toolKind: 'other', locations: [], content: [], ...withRaw }
    }
    case 'subagent_supervisor': {
      const action = str(input.action)
      const target = str(input.asyncId) ?? str(input.runId) ?? str(input.target) ?? str(input.agent)
      const title = action
        ? target
          ? `Subagent supervisor: ${action} (${shortOneLine(target, 50)})`
          : `Subagent supervisor: ${action}`
        : 'Subagent supervisor'
      return { title, toolKind: 'other', locations: [], content: [], ...withRaw }
    }
    default: {
      // `subagents_enable`
      const action = str(input.action)
      const title =
        typeof input.enabled === 'boolean'
          ? input.enabled
            ? 'Enable subagents'
            : 'Disable subagents'
          : action
            ? `Subagents: ${shortOneLine(action, 60)}`
            : 'Configure subagents'
      return { title, toolKind: 'other', locations: [], content: [], ...withRaw }
    }
  }
}

/** What the thread shows of a call before its result: its title, kind, files and input. */
export function toolFacts(name: string, args: unknown, cwd: string): ToolFacts {
  const input = record(args)
  const file = toolPath(input, cwd)
  const shown = str(input.path) ?? str(input.file_path)
  const at = (kind: ToolKind, title: string, line?: number): ToolFacts => ({
    title,
    toolKind: kind,
    locations: file ? [line === undefined ? { path: file } : { path: file, line }] : [],
    content: [],
  })
  if (SHELL_TOOLS.has(name)) {
    const command = toLf(str(input.command) ?? '')
    const description = commandDescription(input)
    return {
      title: command || t('codex.tool.runCommand'),
      toolKind: 'execute',
      locations: [],
      content: [],
      ...(command ? { rawInput: command } : {}),
      ...(description ? { description } : {}),
    }
  }
  switch (name) {
    case 'read': {
      const line = typeof input.offset === 'number' && input.offset > 0 ? input.offset : undefined
      return at(
        'read',
        shown ? t('codex.tool.readFile', { path: shown }) : t('dsh.tool.read'),
        line,
      )
    }
    case 'write': {
      const facts = at('edit', shown ? t('dsh.tool.write', { path: shown }) : t('dsh.tool.edit'))
      if (file && typeof input.content === 'string') {
        facts.content = [
          {
            type: 'diff',
            path: file,
            oldText: null,
            newText: crlfToLf(input.content),
            beforeUnknown: true,
          },
        ]
      }
      return facts
    }
    case 'edit': {
      const facts = at('edit', shown ? t('dsh.tool.editFile', { path: shown }) : t('dsh.tool.edit'))
      if (file) {
        facts.content = editsOf(input).map((edit) => {
          const oldEol = encodeOldEol(edit.oldText)
          return {
            type: 'diff',
            path: file,
            oldText: crlfToLf(edit.oldText),
            newText: crlfToLf(edit.newText),
            ...(oldEol ? { oldEol } : {}),
          }
        })
      }
      return facts
    }
    case 'grep':
    case 'find': {
      const pattern = str(input.pattern) ?? str(input.query) ?? ''
      const where = shown ?? str(input.glob)
      return {
        title: where
          ? t('codex.tool.searchIn', { query: pattern, path: where })
          : pattern
            ? t('codex.tool.search', { query: pattern })
            : t('codex.tool.searchAll'),
        toolKind: 'search',
        locations: [],
        content: [],
      }
    }
    case 'ls':
      return {
        title: shown ? t('codex.tool.listFilesIn', { path: shown }) : t('codex.tool.listFiles'),
        toolKind: 'search',
        locations: [],
        content: [],
      }
    case 'tool_search': {
      const query = str(input.query)
      return {
        title: query ? t('pi.tool.toolSearch', { query }) : t('pi.tool.toolSearchAll'),
        toolKind: 'search',
        locations: [],
        content: [],
      }
    }
    case 'codemode': {
      const code = str(input.code)
      return {
        title: t('pi.tool.script'),
        toolKind: 'execute',
        locations: [],
        content: [],
        ...(code ? { rawInput: toLf(code) } : {}),
      }
    }
    case 'exit_plan_mode': {
      const plan = str(input.plan)
      return {
        title: t('pi.plan.title'),
        toolKind: 'switch_mode',
        locations: [],
        content: plan ? [{ type: 'markdown', markdown: toLf(plan) }] : [],
      }
    }
    case 'subagent':
    case 'bg_wait':
    case 'subagent_supervisor':
    case 'subagents_enable': {
      const raw = Object.keys(input).length > 0 ? JSON.stringify(input, null, 2) : null
      return subagentToolFacts(name, input, raw)
    }
  }
  const mcp = mcpTool(name)
  const raw = Object.keys(input).length > 0 ? JSON.stringify(input, null, 2) : null
  return {
    title: mcp ? t('codex.tool.mcp', mcp) : name,
    toolKind: 'other',
    locations: [],
    content: [],
    ...(raw ? { rawInput: raw } : {}),
  }
}

/** The text of a message's or a result's blocks of text, joined. */
export function blockText(content: PiMessage['content'] | undefined): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
}

function images(content: readonly PiContent[] | undefined): ToolContent[] {
  return (content ?? []).flatMap((block): ToolContent[] =>
    block.type === 'image'
      ? [{ type: 'ref', ref: { kind: 'image', mimeType: block.mimeType, data: block.data } }]
      : [],
  )
}

/** What a result shows: an edit's patch as diffs, a shell's or a file's text fenced, else as is. */
function resultContent(
  name: string,
  result: PiToolResult | PiMessage | undefined,
  failed: boolean,
  shown: readonly ToolContent[],
  cwd: string,
  args: unknown,
  before?: string | null,
): ToolContent[] {
  const blocks = Array.isArray(result?.content) ? result.content : []
  const text = toLf(blockText(blocks))
  if (name === 'exit_plan_mode') {
    const base: ToolContent[] =
      shown.length > 0
        ? [...shown]
        : (() => {
            const plan = str(record(args).plan)
            return plan ? [{ type: 'markdown', markdown: toLf(plan) }] : []
          })()
    return failed && text ? [...base, { type: 'markdown', markdown: cut(text) }] : base
  }
  if (failed) return text ? [{ type: 'markdown', markdown: cut(text) }] : []
  const file = toolPath(args, cwd)
  if (name === 'edit' && file) {
    const patch = str(record(result?.details).patch)
    const hunks = patch ? diffHunks(patch) : null
    if (hunks) return hunks.map((hunk) => ({ type: 'diff', path: file, ...hunk }))
    return shown.some((item) => item.type === 'diff') ? [...shown] : []
  }
  if (name === 'write' && file) {
    const content = record(args).content
    if (typeof content !== 'string') return [...shown]
    return [writeDiff(file, before, content)]
  }
  const pictures = images(blocks)
  if (text === '') return pictures
  const fence = SHELL_TOOLS.has(name) || name === 'read' || name === 'codemode'
  return [{ type: 'markdown', markdown: fence ? fenced(cut(text)) : cut(text) }, ...pictures]
}

/** A reply's tokens in Kettu's totals, which count cached input apart from `input` as pi does. */
export function tokenTotals(usage: PiUsage | undefined): TokenTotals | null {
  if (!usage) return null
  const input = nonNegInt(usage.input) ?? 0
  const output = nonNegInt(usage.output) ?? 0
  const cacheRead = nonNegInt(usage.cacheRead)
  const cacheWrite = nonNegInt(usage.cacheWrite)
  const thought = nonNegInt(usage.reasoning)
  // pi takes some providers' own total and reports 0 when one leaves it out.
  const rawTotal = nonNegInt(usage.totalTokens) ?? 0
  const total = rawTotal > 0 ? rawTotal : input + output + (cacheRead ?? 0) + (cacheWrite ?? 0)
  if (!(total > 0)) return null
  return {
    total,
    input,
    output,
    thought,
    cacheRead,
    cacheWrite,
  }
}

/**
 * Builds the `LastRequest` cache and token summary for a completed Pi assistant message,
 * or null when the message was aborted, errored, or reported no usable token counts.
 */
export function piLastRequest(
  message: PiMessage,
  at: number,
  ms: number | null,
): LastRequest | null {
  if (message.stopReason === 'aborted' || message.stopReason === 'error') return null
  const usage = message.usage
  const tokens = tokenTotals(usage)
  if (!tokens || !usage) return null
  return {
    at,
    input: nonNegInt(usage.input),
    cacheRead: nonNegInt(usage.cacheRead),
    cacheWrite: nonNegInt(usage.cacheWrite),
    output: tokens.output,
    ms,
  }
}

const SKILL = /^<skill name="([^"]+)" location="[^"]*">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]*))?$/

/** A stored prompt as the user typed it: a skill pi expanded goes back to its command. */
export function typedText(text: string): string {
  const skill = SKILL.exec(text)
  if (!skill) return text
  const rest = skill[2]?.trim()
  return rest ? `/skill:${skill[1]} ${rest}` : `/skill:${skill[1]}`
}

interface Call {
  name: string
  args: unknown
  /** When its running output last reached the thread. */
  shownAt: number
  /** 已下发给线程的规范化累计输出文本，用于计算增量补丁。 */
  shownText: string
}

interface Reply {
  /** The message's own time, which names its entries. */
  key: string
  startedAt: number
  firstOutputAt: number | null
  /** Whether it streamed its thinking. */
  thought: boolean
  /** The tool calls its blocks start, by block. */
  calls: Map<number, string>
}

/** Optional callbacks invoked by `SessionMapper` for extension-driven Pi subagent events. */
export interface PiMapperHooks {
  onSubagentNotify?(payload: { content: string; details: unknown; replaying: boolean }): void
  onSubagentToolUpdate?(payload: {
    toolCallId: string
    args: unknown
    partialResult: PiToolResult | undefined
  }): void
  onSubagentToolEnd?(payload: {
    toolCallId: string
    args: unknown
    result: PiToolResult | PiMessage | undefined
    isError: boolean
    replaying: boolean
  }): void
}

const MACHINE_SUBAGENT_TITLE = /^subagent-[a-z0-9_.-]+-[0-9a-f]{8}-/i

/**
 * Returns true when a title matches `pi-subagents`'s internal `subagent-<agent>-<uuid>` naming
 * scheme, which should never replace a clean human-readable subagent title.
 */
export function isMachineSubagentTitle(title: string | null | undefined): boolean {
  if (!title) return false
  return MACHINE_SUBAGENT_TITLE.test(title.trim())
}

/** Optional behavioral overrides for `SessionMapper`. */
export interface PiMapperOptions {
  /** Skip `session_info` / `session_info_changed` title updates (used for Pi subagents). */
  ignoreSessionInfo?: boolean
  /** Optional model name fallback for cost estimation when an assistant entry omits `model`. */
  fallbackModel?: string | null
}

function cleanPricingModel(raw: string | null | undefined): string | null {
  const named = piModelName(raw)
  if (!named) return null
  return piModelName(named.replace(/\s*\([^)]*\)$/, ''))
}

/**
 * Instance-scoped cumulative usage accumulator for stored/replayed Pi `.jsonl` entries.
 * Accumulates from zero per mapper/replay instance so reopening a subagent whose prior usage was
 * already persisted never double-counts tokens or cost, while live incremental `.jsonl` tailing
 * accumulates cleanly across appends.
 */
export class PiStoredUsageAccumulator {
  private used = 0
  private pending = false
  private tokensTotal: TokenTotals | null = null
  private costTotal = 0
  private pricedCount = 0
  private usedEstimate = false
  private hasUnpriced = false
  private currentModel: string | null

  constructor(initialModel?: string | null) {
    this.currentModel = cleanPricingModel(initialModel)
  }

  observeEntry(entry: PiEntry): void {
    if (entry.type === 'model_change') {
      const rec = entry as unknown as Record<string, unknown>
      const model = cleanPricingModel(
        typeof rec.modelId === 'string'
          ? rec.modelId
          : typeof rec.model === 'string'
            ? rec.model
            : null,
      )
      if (model) this.currentModel = model
      return
    }
    if (entry.type === 'compaction') {
      this.used = 0
      this.pending = true
      return
    }
    if (entry.type === 'message' && entry.message?.role === 'assistant') {
      this.observeAssistantMessage(entry.message)
    }
  }

  observeAssistantMessage(message: PiMessage): TokenTotals | null {
    const tokens = tokenTotals(message.usage)
    const reportedCost = confirmedPiCost(message.usage)
    const model = cleanPricingModel(message.model) ?? this.currentModel
    if (tokens) {
      this.used = tokens.total
      this.pending = false
      this.tokensTotal = addTokenTotals(this.tokensTotal, tokens)
      if (reportedCost !== null) {
        this.costTotal += reportedCost
        this.pricedCount++
      } else if (model) {
        const estimated = estimateRowCost({
          model: normalizeModel(model),
          input: tokens.input,
          output: tokens.output,
          // Pi's output already includes reasoning tokens; keep reasoning null to avoid double counting.
          reasoning: null,
          cacheRead: tokens.cacheRead ?? 0,
          cacheWrite: tokens.cacheWrite ?? 0,
          cacheWrite1h: 0,
          cost: null,
        })
        if (estimated.costUsd !== null) {
          this.costTotal += estimated.costUsd
          this.pricedCount++
          this.usedEstimate = true
        } else {
          this.hasUnpriced = true
        }
      } else {
        this.hasUnpriced = true
      }
      return tokens
    }
    if (reportedCost !== null) {
      this.costTotal += reportedCost
      this.pricedCount++
    }
    return null
  }

  get tokens(): TokenTotals | null {
    return this.tokensTotal
  }

  get cost(): SessionUsageCost | null {
    if (this.pricedCount === 0) return null
    if (!this.usedEstimate && !this.hasUnpriced) {
      return { amount: this.costTotal, currency: 'USD' }
    }
    return {
      amount: this.costTotal,
      currency: 'USD',
      source: 'estimated',
      ...(this.hasUnpriced ? { partial: true as const } : {}),
    }
  }

  usage(size = 0): SessionUsage | null {
    const cost = this.cost
    if (this.tokensTotal === null && cost === null) return null
    return {
      used: this.used,
      size,
      cost,
      tokens: this.tokensTotal,
      ...(this.pending ? { pending: true } : {}),
    }
  }
}

/** One pi session's mapper: what Kettu shows of its events and of its stored entries. */
export class SessionMapper {
  private readonly calls = new Map<string, Call>()
  private reply: Reply | null = null
  /** Whether the agent's last message was its reply, rather than a step with calls to come. */
  private answered = false
  /** When Pi last sent the model a request: its `turn_start`, which comes before each one. */
  private sentAt: number | null = null
  private contextWindow: number | null = null
  private autoCompact: PiAutoCompactState = createPiAutoCompactState()
  private compaction: string | null = null
  private compactions = 0
  private compactedPending = false
  private readonly storedUsage: PiStoredUsageAccumulator

  constructor(
    private readonly cwd: string,
    private readonly hooks?: PiMapperHooks,
    private readonly options?: PiMapperOptions,
  ) {
    this.storedUsage = new PiStoredUsageAccumulator(options?.fallbackModel)
  }

  /** The context window of the session's model, which the usage names as its size. */
  setContextWindow(size: number | null | undefined): void {
    this.contextWindow = typeof size === 'number' && size > 0 ? size : null
  }

  /** Sets Pi's auto-compact state (policy, active `provider/id` model key, and toggle). */
  setAutoCompact(
    stateOrPolicy: PiAutoCompactState | AutoCompactPolicy | null,
    model: string | null = null,
    enabled = true,
  ): void {
    this.autoCompact =
      stateOrPolicy && 'policy' in stateOrPolicy
        ? { ...stateOrPolicy }
        : { policy: stateOrPolicy, model, enabled }
  }

  /** Whether a parent context compaction is currently in progress. */
  get isCompacting(): boolean {
    return this.compaction !== null
  }

  /** The call `toolCallId` names, once its message named it. */
  call(toolCallId: string): { name: string; args: unknown } | null {
    return this.calls.get(toolCallId) ?? null
  }

  /**
   * Maps one event of a running turn; null for one the thread shows nothing of. `before` is the
   * text a `write` call's file held before it, when the connection could read it.
   */
  event(event: PiEvent, ctx: MapperContext, before?: string | null): MapperOutput | null {
    const out = output()
    switch (event.type) {
      case 'turn_start':
        this.sentAt = ctx.now
        break
      case 'message_start':
        if (event.message.role === 'assistant') this.startReply(ctx, event.message)
        break
      case 'message_update':
        this.delta(ctx, out, event.assistantMessageEvent)
        break
      case 'message_end':
        this.endMessage(ctx, out, event.message)
        break
      case 'tool_execution_start':
        this.toolStart(ctx, out, event.toolCallId, event.toolName, event.args, before)
        break
      case 'tool_execution_update':
        this.toolUpdate(ctx, out, event.toolCallId, event.partialResult, event.toolName, event.args)
        break
      case 'tool_execution_end':
        this.toolEnd(
          ctx,
          out,
          event.toolCallId,
          event.toolName,
          event.result,
          !!event.isError,
          before,
        )
        break
      case 'compaction_start':
        this.compactionStart(ctx, out)
        break
      case 'compaction_end':
        this.compactionEnd(ctx, out, event)
        break
      case 'auto_retry_start': {
        addEntry(ctx, out, {
          kind: 'notice',
          id: ctx.nextId(),
          severity: 'warning',
          title: t('dsh.notice.retry', { retry: event.attempt, max: event.maxAttempts }),
          ...(event.errorMessage ? { description: event.errorMessage } : {}),
        })
        const cleaned = event.errorMessage ? sanitizeModelRetryError(event.errorMessage) : ''
        out.effects.push({
          kind: 'modelRetry',
          attempt: event.attempt,
          ...(event.maxAttempts > 0 ? { maxAttempts: event.maxAttempts } : {}),
          ...(cleaned ? { error: cleaned } : {}),
          ...(event.delayMs > 0 ? { nextRetryAt: ctx.now + Math.round(event.delayMs) } : {}),
          observedAt: ctx.now,
        })
        break
      }
      case 'session_info_changed': {
        if (this.options?.ignoreSessionInfo || ctx.thread.session.origin === 'subagent') {
          return null
        }
        const raw = event.name?.trim() ?? ''
        const title = raw === '' ? null : titleWithoutAhead(raw).trim()
        if (title === '') break
        if (title !== null && isMachineSubagentTitle(title)) return null
        out.patches.push({ op: 'session.update', changes: { title, updatedAt: ctx.now } })
        out.effects.push({ kind: 'title', title })
        break
      }
      case 'extension_error':
        addEntry(ctx, out, {
          kind: 'notice',
          id: ctx.nextId(),
          severity: 'warning',
          title: t('pi.notice.extensionError'),
          ...(event.error ? { description: event.error } : {}),
        })
        break
      case 'extension_ui_request':
        if (!this.notify(ctx, out, event)) return null
        break
      default:
        return null
    }
    return out
  }

  /** An extension's notification as a notice; false for any other request of its UI. */
  private notify(ctx: MapperContext, out: MapperOutput, request: PiUiRequest): boolean {
    if (request.method !== 'notify') return false
    const [title = '', ...rest] = toLf(request.message ?? '')
      .trim()
      .split('\n')
    if (title === '') return true
    const severity =
      request.notifyType === 'warning' || request.notifyType === 'error'
        ? request.notifyType
        : 'info'
    // Pi's built-in MCP support names the servers it did not reach, and a command of its terminal.
    const servers = title === 'MCP servers need attention:'
    const lines = servers ? rest.filter((line) => line.trim() !== 'Run /mcp to fix.') : rest
    const description = lines
      .map((line) => (servers ? line.trim() : line))
      .join('\n')
      .trim()
    addEntry(ctx, out, {
      kind: 'notice',
      id: ctx.nextId(),
      severity,
      title: servers ? t('pi.notice.mcpServers') : title,
      ...(description ? { description } : {}),
    })
    return true
  }

  // A reply as it streams.

  private startReply(ctx: MapperContext, message: PiMessage): void {
    this.reply = {
      key: String(message.timestamp ?? ctx.now),
      startedAt: ctx.now,
      firstOutputAt: null,
      thought: false,
      calls: new Map(),
    }
  }

  private blockKey(reply: Reply, index: number): string {
    return `${reply.key}-${index}`
  }

  private delta(ctx: MapperContext, out: MapperOutput, delta: PiMessageDelta): void {
    const reply = this.reply
    const index = delta.contentIndex
    if (!reply || typeof index !== 'number') return
    switch (delta.type) {
      case 'thinking_start':
        // Comes before thinking the provider hides or only sums up later.
        reply.firstOutputAt ??= ctx.now
        reply.thought = true
        return
      case 'text_delta':
      case 'thinking_delta': {
        const text = delta.delta ?? ''
        if (text === '') return
        reply.firstOutputAt ??= ctx.now
        this.append(ctx, out, reply, index, delta.type === 'text_delta' ? 'agent' : 'thought', text)
        return
      }
      case 'text_end':
      case 'thinking_end':
        this.settle(ctx, out, reply, index, delta.type === 'text_end' ? 'agent' : 'thought', delta)
        return
      case 'toolcall_start': {
        // Before 0.84.3 the call was named only in the message so far.
        const block = delta.partial?.content?.[index]
        const partial = block?.type === 'toolCall' ? block : null
        const id = delta.id ?? partial?.id
        const name = delta.toolName ?? partial?.name
        if (!id || !name) return
        reply.firstOutputAt ??= ctx.now
        reply.calls.set(index, id)
        this.announce(ctx, out, id, name, undefined)
        return
      }
      case 'toolcall_end': {
        const call = delta.toolCall
        if (!call?.id || !call.name) return
        reply.calls.set(index, call.id)
        this.announce(ctx, out, call.id, call.name, call.arguments ?? {})
        return
      }
    }
  }

  private append(
    ctx: MapperContext,
    out: MapperOutput,
    reply: Reply,
    index: number,
    kind: 'agent' | 'thought',
    text: string,
  ): void {
    const id = messageEntryId(ctx, kind, this.blockKey(reply, index)) ?? ctx.nextId()
    const existing = ctx.thread.byId[id]
    if (existing?.kind === kind) {
      out.patches.push({ op: 'entry.appendText', id, text })
      return
    }
    if (existing) return
    if (kind === 'agent') {
      addEntry(ctx, out, {
        kind: 'agent',
        id,
        markdown: text,
        attachments: [],
        streaming: true,
        at: ctx.now,
      })
    } else {
      addEntry(ctx, out, { kind: 'thought', id, markdown: text, streaming: true })
      ctx.scope.thoughts.set(id, ctx.now)
    }
  }

  /** A block's end carries its whole text, which stands over what the deltas made of it. */
  private settle(
    ctx: MapperContext,
    out: MapperOutput,
    reply: Reply,
    index: number,
    kind: 'agent' | 'thought',
    delta: PiMessageDelta,
  ): void {
    const id = findMessageEntryId(ctx, kind, this.blockKey(reply, index))
    const existing = id ? ctx.thread.byId[id] : undefined
    const text = delta.content ?? ''
    if (!id || existing?.kind !== kind) {
      if (!existing && text.trim() !== '') this.append(ctx, out, reply, index, kind, text)
      return
    }
    if (text !== '' && text !== existing.markdown) {
      out.patches.push({ op: 'entry.update', id, changes: { markdown: text } })
    }
    if (kind === 'thought') {
      const startedAt = ctx.scope.thoughts.get(id)
      ctx.scope.thoughts.delete(id)
      if (existing.streaming) {
        out.patches.push({
          op: 'entry.update',
          id,
          changes: {
            streaming: false,
            ...(startedAt !== undefined ? { durationMs: Math.max(0, ctx.now - startedAt) } : {}),
          },
        })
      }
    }
  }

  private endMessage(ctx: MapperContext, out: MapperOutput, message: PiMessage): void {
    // The host drew the user's own message when it sent it; an extension can send one as well.
    if (message.role === 'user') {
      this.resumed(out, message.content)
      return
    }
    if (message.role === 'custom') {
      if (message.customType === SUBAGENT_NOTIFY_CUSTOM_TYPE) {
        this.subagentNotify(ctx, out, message.content, message.details, message.display === true)
        return
      }
      this.custom(ctx, out, message.content, message.display !== false)
      return
    }
    if (message.role !== 'assistant') return
    this.answered = message.stopReason === 'stop'
    const reply = this.reply ?? {
      key: String(message.timestamp ?? ctx.now),
      startedAt: ctx.now,
      firstOutputAt: null,
      thought: false,
      calls: new Map<number, string>(),
    }
    this.reply = null
    // The whole message stands over what streamed of it, and fills in what did not stream.
    this.blocks(ctx, out, reply.key, message, false)
    const usage = message.usage
    const tokens = tokenTotals(usage)
    if (!tokens || !usage) return
    this.used(ctx, out, tokens.total, tokens)
    if (ctx.cancelling || message.stopReason === 'aborted' || message.stopReason === 'error') return
    // The reply's start comes with its first token; the request went out at its turn_start.
    const sentAt = latestTime(this.sentAt, ctx.thread.session.turnStartedAt)
    this.sentAt = null
    const hidden = reply.thought ? 0 : tokens.thought
    const sample = timeRequest(tokens.output, sentAt, reply.firstOutputAt, ctx.now, hidden)
    const session = ctx.thread.session
    const speed = sample && addSpeedSample(session.speed, sample, session.turnStartedAt)
    // Without a turn_start the reply's start still dates the request, but is too late to time it.
    const at = sentAt ?? reply.startedAt
    const duration = nonNegNum(message.durationMs)
    const ms = duration !== null ? Math.round(duration) : ctx.now >= at ? ctx.now - at : null
    const lastRequest = piLastRequest(message, at, ms)
    if (speed || lastRequest) {
      out.patches.push({
        op: 'session.update',
        changes: { ...(speed ? { speed } : {}), ...(lastRequest ? { lastRequest } : {}) },
      })
    }
  }

  /** A message's blocks as entries: its text and thoughts, and the calls it makes. */
  private blocks(
    ctx: MapperContext,
    out: MapperOutput,
    key: string,
    message: PiMessage,
    replaying: boolean,
  ): void {
    const content = Array.isArray(message.content) ? message.content : []
    content.forEach((block, index) => {
      if (block.type === 'text' || block.type === 'thinking') {
        const kind = block.type === 'text' ? 'agent' : 'thought'
        const text = block.type === 'text' ? block.text : block.thinking
        const blockKey = `${key}-${index}`
        const existingId = findMessageEntryId(ctx, kind, blockKey)
        const existing = existingId ? ctx.thread.byId[existingId] : undefined
        if (existingId && existing?.kind === kind) {
          const changes: { markdown?: string; streaming?: false } = {}
          if (text !== '' && text !== existing.markdown) changes.markdown = text
          if (existing.streaming) changes.streaming = false
          if (Object.keys(changes).length > 0) {
            out.patches.push({ op: 'entry.update', id: existingId, changes })
          }
          if (kind === 'thought') ctx.scope.thoughts.delete(existingId)
          return
        }
        if (text.trim() === '') return
        const id = messageEntryId(ctx, kind, blockKey) ?? ctx.nextId()
        if (kind === 'agent') {
          addEntry(ctx, out, {
            kind: 'agent',
            id,
            markdown: text,
            attachments: [],
            streaming: false,
            ...(replaying ? {} : { at: ctx.now }),
          })
        } else {
          addEntry(ctx, out, { kind: 'thought', id, markdown: text, streaming: false })
        }
        return
      }
      // A call whose arguments already streamed whole has its row as it is.
      if (
        block.type === 'toolCall' &&
        (replaying || this.calls.get(block.id)?.args === undefined)
      ) {
        this.announce(ctx, out, block.id, block.name, block.arguments ?? {}, replaying)
      }
    })
  }

  private used(
    ctx: MapperContext,
    out: MapperOutput,
    used: number,
    tokens: TokenTotals,
    accumulated?: { tokens: TokenTotals | null; cost: SessionUsageCost | null },
  ): void {
    this.compactedPending = false
    const previous = ctx.thread.session.usage
    const live = !ctx.replaying && !ctx.cancelling
    out.patches.push({
      op: 'session.update',
      changes: {
        usage: withPiAutoCompact(
          {
            used,
            size: this.contextWindow ?? previous?.size ?? 0,
            cost: accumulated
              ? (accumulated.cost ?? previous?.cost ?? null)
              : (previous?.cost ?? null),
            tokens: accumulated
              ? (accumulated.tokens ?? previous?.tokens ?? null)
              : (previous?.tokens ?? null),
            ...(live
              ? { cache: { lastRequestAt: ctx.now, ttl: previous?.cache?.ttl ?? null } }
              : previous?.cache
                ? { cache: previous.cache }
                : {}),
          },
          this.autoCompact,
        ),
      },
    })
    if (live) {
      out.effects.push({
        kind: 'request',
        cache: { read: tokens.cacheRead ?? 0, written: tokens.cacheWrite ?? 0 },
      })
    }
  }

  /**
   * What pi's own count says the context holds and what the session cost, read once a turn has
   * settled; null when it names no context window.
   */
  stats(stats: PiStats, ctx: MapperContext): MapperOutput | null {
    const context = stats.contextUsage
    if (!context || !(context.contextWindow > 0)) return null
    const previous = ctx.thread.session.usage
    if (typeof context.tokens === 'number') this.compactedPending = false
    const pending =
      typeof context.tokens !== 'number' &&
      (this.compactedPending ||
        previous?.pending === true ||
        (previous !== null && previous.used > 0))
    const used =
      typeof context.tokens === 'number' ? context.tokens : pending ? 0 : (previous?.used ?? 0)
    const cache = pending ? undefined : previous?.cache
    const cost =
      typeof stats.cost === 'number' && stats.cost > 0
        ? { amount: stats.cost, currency: 'USD' }
        : (previous?.cost ?? null)
    return {
      patches: [
        {
          op: 'session.update',
          changes: {
            usage: withPiAutoCompact(
              {
                used,
                size: context.contextWindow,
                cost,
                tokens: previous?.tokens ?? null,
                ...(cache ? { cache } : {}),
                ...(pending ? { pending: true } : {}),
              },
              this.autoCompact,
            ),
            ...(pending ? { lastRequest: null } : {}),
          },
        },
      ],
      effects: [],
    }
  }

  // Tool calls.

  private hidden(name: string): boolean {
    return isClaudeRowlessCall(name)
  }

  /** A call a message names: its row once named, its input once the arguments are whole. */
  private announce(
    ctx: MapperContext,
    out: MapperOutput,
    callId: string,
    name: string,
    args: unknown,
    replaying = false,
  ): void {
    const known = this.calls.get(callId)
    this.calls.set(callId, {
      name,
      args: args ?? known?.args,
      shownAt: known?.shownAt ?? 0,
      shownText: known?.shownText ?? '',
    })
    if (this.hidden(name)) return
    const id = toolEntryId(ctx, callId)
    const existing = ctx.thread.byId[id]
    const facts = toolFacts(name, args ?? {}, this.cwd)
    if (existing?.kind === 'tool') {
      if (args === undefined || existing.status !== 'pending') return
      out.patches.push({ op: 'entry.update', id, changes: { ...facts } })
      return
    }
    if (existing) return
    const entry: ToolEntry = {
      kind: 'tool',
      id,
      status: replaying ? 'completed' : 'pending',
      permission: null,
      permissionResult: null,
      ...facts,
    }
    addEntry(ctx, out, entry)
    toolEffects(out, callId, id, null, entry)
  }

  private toolStart(
    ctx: MapperContext,
    out: MapperOutput,
    callId: string,
    name: string,
    args: unknown,
    before?: string | null,
  ): void {
    const known = this.calls.get(callId)
    const input = args ?? known?.args ?? {}
    this.calls.set(callId, { name, args: input, shownAt: 0, shownText: '' })
    if (this.hidden(name)) return
    const id = toolEntryId(ctx, callId)
    const facts = toolFacts(name, input, this.cwd)
    const content = writeBefore(facts.content, before)
    const existing = ctx.thread.byId[id]
    if (existing?.kind === 'tool') {
      const after: ToolEntry = { ...existing, ...facts, content, status: 'in_progress' }
      out.patches.push({
        op: 'entry.update',
        id,
        changes: { ...facts, content, status: 'in_progress' },
      })
      toolEffects(out, callId, id, existing.status, after)
      return
    }
    if (existing) return
    const entry: ToolEntry = {
      kind: 'tool',
      id,
      status: 'in_progress',
      permission: null,
      permissionResult: null,
      ...facts,
      content,
    }
    addEntry(ctx, out, entry)
    toolEffects(out, callId, id, null, entry)
  }

  private toolUpdate(
    ctx: MapperContext,
    out: MapperOutput,
    callId: string,
    partial: PiToolResult | undefined,
    toolName?: string,
    args?: unknown,
  ): void {
    const call = this.calls.get(callId)
    const effectiveName = call?.name ?? toolName ?? ''
    if (effectiveName === 'subagent') {
      this.hooks?.onSubagentToolUpdate?.({
        toolCallId: callId,
        args: call?.args ?? args,
        partialResult: partial,
      })
      return
    }
    const id = findActiveToolEntryId(ctx, callId)
    const existing = id ? ctx.thread.byId[id] : undefined
    if (!call || !id || existing?.kind !== 'tool' || !SHELL_TOOLS.has(call.name)) return
    if (ctx.now - call.shownAt < OUTPUT_EVERY_MS) return
    const text = toLf(blockText(partial?.content))
    if (text === '' || text === call.shownText) return
    call.shownAt = ctx.now
    // 若本次快照在已下发文本末尾继续追加，则仅发增量补丁；若发生覆盖/回写则回退整段更新。
    if (text.startsWith(call.shownText)) {
      const delta = text.slice(call.shownText.length)
      call.shownText = text
      out.patches.push({ op: 'entry.appendOutput', id, text: trimToolOutputDelta(delta) })
      return
    }
    call.shownText = text
    out.patches.push({
      op: 'entry.update',
      id,
      changes: { content: [{ type: 'markdown', markdown: fenced(cut(text)) }] },
    })
  }

  private toolEnd(
    ctx: MapperContext,
    out: MapperOutput,
    callId: string,
    name: string,
    result: PiToolResult | undefined,
    failed: boolean,
    before?: string | null,
  ): void {
    const call = this.calls.get(callId) ?? { name, args: {}, shownAt: 0, shownText: '' }
    this.calls.delete(callId)
    const existingId = findActiveToolEntryId(ctx, callId)
    const existing = existingId ? ctx.thread.byId[existingId] : undefined
    if (this.hidden(call.name)) {
      // A memory write that failed wrote nothing, so its call shows as a failed row.
      if (!failed || !isClaudeRowWhenFailed(call.name) || existing) return
      const id = toolEntryId(ctx, callId)
      const entry: ToolEntry = {
        kind: 'tool',
        id,
        status: 'failed',
        permission: null,
        permissionResult: null,
        ...toolFacts(call.name, call.args, this.cwd),
        content: resultContent(call.name, result, true, [], this.cwd, call.args),
      }
      addEntry(ctx, out, entry)
      toolEffects(out, callId, id, null, entry)
      return
    }
    if (!existingId || existing?.kind !== 'tool') return
    const id = existingId
    const content = resultContent(
      call.name,
      result,
      failed,
      existing.content,
      this.cwd,
      call.args,
      before,
    )
    const line = record(result?.details).firstChangedLine
    const locations =
      !failed && typeof line === 'number' && line > 0 && existing.locations.length === 1
        ? [{ path: existing.locations[0]!.path, line }]
        : existing.locations
    const status = failed ? 'failed' : 'completed'
    const after: ToolEntry = { ...existing, status, content, locations }
    out.patches.push({ op: 'entry.update', id, changes: { status, content, locations } })
    toolEffects(out, callId, id, existing.status, after)
    if (call.name === 'subagent') {
      this.hooks?.onSubagentToolEnd?.({
        toolCallId: callId,
        args: call.args,
        result,
        isError: failed,
        replaying: false,
      })
    }
  }

  // Compaction.

  private compactionStart(ctx: MapperContext, out: MapperOutput): void {
    const id = `c:${ctx.nextId()}`
    this.compaction = id
    addEntry(ctx, out, { kind: 'compaction', id, status: 'in_progress', summary: '' })
  }

  private compactionEnd(
    ctx: MapperContext,
    out: MapperOutput,
    event: Extract<PiEvent, { type: 'compaction_end' }>,
  ): void {
    const status = event.aborted ? 'cancelled' : event.result ? 'completed' : 'failed'
    const summary = event.result?.summary ?? event.errorMessage ?? ''
    const id = this.compaction
    this.compaction = null
    const existing = id ? ctx.thread.byId[id] : undefined
    if (existing?.kind === 'compaction') {
      out.patches.push({ op: 'entry.update', id: existing.id, changes: { status, summary } })
    } else {
      addEntry(ctx, out, { kind: 'compaction', id: `c:${ctx.nextId()}`, status, summary })
    }
    if (status === 'completed') {
      this.compactedPending = true
      const previous = ctx.thread.session.usage
      out.patches.push({
        op: 'session.update',
        changes: {
          context: { key: '', breakdown: null, loading: false, error: null },
          lastRequest: null,
          ...(previous ? { usage: pendingCompactionUsage(previous, this.autoCompact) } : {}),
        },
      })
    }
  }

  /**
   * Handles a `pi-subagents` `subagent-notify` custom message: always forwards structured
   * `details.runs[]` to the connection's subagent tracker even when `display === false`, and
   * renders visible notifications as compact notices instead of raw assistant text.
   */
  private subagentNotify(
    ctx: MapperContext,
    out: MapperOutput,
    content: PiMessage['content'],
    details: unknown,
    display: boolean,
  ): void {
    const text = toLf(blockText(content)).trim()
    this.hooks?.onSubagentNotify?.({ content: text, details, replaying: ctx.replaying })
    out.effects.push({ kind: 'roundResumed', background: true })
    if (!display || text === '') return
    const lines = text.split('\n').map((line) => line.trim())
    const title = (lines[0] ?? '').replaceAll('**', '').trim()
    if (!title) return
    const description = lines.slice(1).join('\n').trim()
    const det = record(details)
    const runs = Array.isArray(det.runs) ? det.runs : []
    const failed = runs.some((item) => {
      const status = str(record(item).status)?.toLowerCase()
      return status === 'failed' || status === 'error' || status === 'rejected'
    })
    addEntry(ctx, out, {
      kind: 'notice',
      id: ctx.nextId(),
      severity: failed ? 'error' : 'info',
      title,
      ...(description ? { description } : {}),
    })
  }

  /** A message that is not the agent's, which it answers in a round of its own after a reply. */
  private resumed(out: MapperOutput, content: PiMessage['content']): void {
    const report = taskNotification(blockText(content))
    if (report) out.effects.push(report)
    else if (this.answered) out.effects.push({ kind: 'roundResumed', background: false })
  }

  /** What an extension put into the conversation, when it means it to be seen. */
  private custom(
    ctx: MapperContext,
    out: MapperOutput,
    content: PiMessage['content'],
    display: boolean,
  ): void {
    const text = blockText(content).trim()
    this.resumed(out, content)
    if (!display || text === '' || taskNotification(text)) return
    addEntry(ctx, out, {
      kind: 'agent',
      id: ctx.nextId(),
      markdown: text,
      attachments: [],
      streaming: false,
      ...(ctx.replaying ? {} : { at: ctx.now }),
    })
  }

  // History.

  /** Maps one stored entry of the session's active branch, in order; null for one not shown. */
  entry(entry: PiEntry, ctx: MapperContext): MapperOutput | null {
    const out = output()
    switch (entry.type) {
      case 'model_change':
        this.storedUsage.observeEntry(entry)
        return null
      case 'message':
        if (!entry.message || !this.stored(ctx, out, entry.message, entry.id, entry.timestamp)) {
          return null
        }
        break
      case 'compaction': {
        this.storedUsage.observeEntry(entry)
        this.compactedPending = true
        addEntry(ctx, out, {
          kind: 'compaction',
          id: compactionEntryId(ctx, `${entry.id}-${++this.compactions}`),
          status: 'completed',
          summary: entry.summary ?? '',
        })
        const previous = ctx.thread.session.usage
        if (previous && (!previous.pending || previous.used > 0 || previous.cache)) {
          out.patches.push({
            op: 'session.update',
            changes: {
              context: { key: '', breakdown: null, loading: false, error: null },
              lastRequest: null,
              usage: pendingCompactionUsage(previous, this.autoCompact),
            },
          })
        } else if (ctx.thread.session.lastRequest) {
          out.patches.push({ op: 'session.update', changes: { lastRequest: null } })
        }
        break
      }
      case 'custom_message':
        if (entry.customType === SUBAGENT_NOTIFY_CUSTOM_TYPE) {
          this.subagentNotify(ctx, out, entry.content, entry.details, entry.display === true)
          break
        }
        this.custom(ctx, out, entry.content, entry.display !== false)
        break
      case 'session_info': {
        if (this.options?.ignoreSessionInfo || ctx.thread.session.origin === 'subagent') {
          return null
        }
        const raw = entry.name?.trim() ?? ''
        const title = raw === '' ? null : titleWithoutAhead(raw).trim()
        if (title === '') break
        if (title !== null && isMachineSubagentTitle(title)) return null
        out.patches.push({ op: 'session.update', changes: { title } })
        out.effects.push({ kind: 'title', title })
        break
      }
      default:
        return null
    }
    return out
  }

  private stored(
    ctx: MapperContext,
    out: MapperOutput,
    message: PiMessage,
    entryId: string,
    entryTimestamp?: string,
  ): boolean {
    switch (message.role) {
      case 'user':
        this.storedPrompt(ctx, out, message, entryId)
        return true
      case 'assistant': {
        this.answered = message.stopReason === 'stop'
        this.blocks(ctx, out, String(message.timestamp ?? ctx.nextId()), message, true)
        const tokens = this.storedUsage.observeAssistantMessage(message)
        const accumulatedCost = this.storedUsage.cost
        if (tokens && message.usage) {
          this.used(ctx, out, tokens.total, tokens, {
            tokens: this.storedUsage.tokens,
            cost: accumulatedCost,
          })
          const times = parsePiTimes(entryTimestamp, message.timestamp, message.durationMs)
          if (times.sentAt !== null) {
            const duration = nonNegNum(message.durationMs)
            const ms =
              duration !== null
                ? Math.round(duration)
                : times.endedAt !== null && times.endedAt >= times.sentAt
                  ? times.endedAt - times.sentAt
                  : null
            const lastRequest = piLastRequest(message, times.sentAt, ms)
            if (lastRequest) {
              out.patches.push({ op: 'session.update', changes: { lastRequest } })
            }
          }
        } else if (accumulatedCost) {
          const previous = ctx.thread.session.usage
          out.patches.push({
            op: 'session.update',
            changes: {
              usage: withPiAutoCompact(
                {
                  used: previous?.used ?? 0,
                  size: this.contextWindow ?? previous?.size ?? 0,
                  cost: accumulatedCost,
                  tokens: this.storedUsage.tokens ?? previous?.tokens ?? null,
                  ...(previous?.cache ? { cache: previous.cache } : {}),
                  ...(previous?.pending ? { pending: true } : {}),
                },
                this.autoCompact,
              ),
            },
          })
        }
        return true
      }
      case 'toolResult':
        if (message.toolCallId) this.storedResult(ctx, out, message.toolCallId, message)
        return true
      case 'bashExecution': {
        const command = toLf(message.command ?? '')
        const text = toLf(message.output ?? '')
        addEntry(ctx, out, {
          kind: 'tool',
          id: `t:${ctx.nextId()}`,
          status:
            typeof message.exitCode === 'number' && message.exitCode !== 0 ? 'failed' : 'completed',
          permission: null,
          permissionResult: null,
          title: command || t('codex.tool.runCommand'),
          toolKind: 'execute',
          locations: [],
          content: text ? [{ type: 'markdown', markdown: fenced(cut(text)) }] : [],
          ...(command ? { rawInput: command } : {}),
        })
        return true
      }
      case 'custom':
        if (message.customType === SUBAGENT_NOTIFY_CUSTOM_TYPE) {
          this.subagentNotify(ctx, out, message.content, message.details, message.display === true)
          return true
        }
        this.custom(ctx, out, message.content, message.display !== false)
        return true
      default:
        return false
    }
  }

  private storedPrompt(
    ctx: MapperContext,
    out: MapperOutput,
    message: PiMessage,
    entryId: string,
  ): void {
    const resumed = taskNotification(blockText(message.content))
    if (resumed) {
      out.effects.push(resumed)
      return
    }
    // Each stored prompt starts a turn, which scopes "current" plans.
    ctx.scope.planId = null
    const id = ctx.nextId()
    const blocks: PiContent[] =
      typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : (message.content ?? [])
    let content: UserContent[] = []
    for (const block of blocks) {
      if (block.type === 'text') {
        const text = typedText(withoutAhead(block.text))
        if (text === '') continue
        const parts = parseReplayedText(text, id, content, out) ?? [{ type: 'text', text }]
        content = appendContent(content, parts)
      } else if (block.type === 'image') {
        const attachment = replayedAttachment(id, attachmentCount(content) + 1, {
          type: 'image',
          name: t('content.image', { number: imageCount(content) + 1 }),
          uri: null,
          mimeType: block.mimeType,
          size: base64Size(block.data),
          sent: 'image',
        })
        out.effects.push({
          kind: 'replayImage',
          entryId: id,
          attachmentId: attachment.id,
          mimeType: block.mimeType,
          data: block.data,
        })
        content = [...content, { type: 'ref', ref: { kind: 'attachment', attachment } }]
      }
    }
    if (content.length === 0) return
    const entry: ThreadEntry = {
      kind: 'user',
      id,
      content,
      ...(entryId ? { agentRef: entryId } : {}),
    }
    addEntry(ctx, out, entry)
  }

  private storedResult(
    ctx: MapperContext,
    out: MapperOutput,
    callId: string,
    message: PiMessage,
  ): void {
    const call = this.calls.get(callId) ?? { name: message.toolName ?? '', args: {}, shownAt: 0 }
    this.calls.delete(callId)
    const failed = message.isError === true
    if (call.name === 'subagent') {
      this.hooks?.onSubagentToolEnd?.({
        toolCallId: callId,
        args: call.args,
        result: message,
        isError: failed,
        replaying: true,
      })
    }
    const existingId = findActiveToolEntryId(ctx, callId)
    const existing = existingId ? ctx.thread.byId[existingId] : undefined
    if (!existingId || existing?.kind !== 'tool') {
      if (this.hidden(call.name) && !(failed && isClaudeRowWhenFailed(call.name))) return
      if (existing) return
      const id = toolEntryId(ctx, callId)
      addEntry(ctx, out, {
        kind: 'tool',
        id,
        status: failed ? 'failed' : 'completed',
        permission: null,
        permissionResult: null,
        ...toolFacts(call.name, call.args, this.cwd),
        content: resultContent(call.name, message, failed, [], this.cwd, call.args),
      })
      return
    }
    const id = existingId
    const content = resultContent(call.name, message, failed, existing.content, this.cwd, call.args)
    const line = record(message.details).firstChangedLine
    const locations =
      !failed && typeof line === 'number' && line > 0 && existing.locations.length === 1
        ? [{ path: existing.locations[0]!.path, line }]
        : existing.locations
    out.patches.push({
      op: 'entry.update',
      id,
      changes: { status: failed ? 'failed' : 'completed', content, locations },
    })
  }
}

/**
 * Builds a `write` call's diff keeping three before-states distinct:
 * - `before === null`: confirmed absent before the call (`oldText: null`, safe to delete on undo);
 * - `before === undefined`: unknown prior state (`oldText: null, beforeUnknown: true`, never delete);
 * - `typeof before === 'string'`: confirmed existing file, retaining its text and original EOL map
 *   even when the written text matches (no-op edit rather than file creation).
 */
function writeDiff(
  filePath: string,
  before: string | null | undefined,
  written: string,
): DiffContent {
  const newText = crlfToLf(written)
  if (before === null) {
    return { type: 'diff', path: filePath, oldText: null, newText }
  }
  if (before === undefined) {
    return { type: 'diff', path: filePath, oldText: null, newText, beforeUnknown: true }
  }
  const oldEol = encodeOldEol(before)
  return {
    type: 'diff',
    path: filePath,
    oldText: crlfToLf(before),
    newText,
    ...(oldEol ? { oldEol } : {}),
  }
}

/** A `write` call's diff with the text its file held before, once that is known. */
function writeBefore(content: ToolContent[], before: string | null | undefined): ToolContent[] {
  return content.map((item) =>
    item.type === 'diff' && item.oldText === null
      ? writeDiff(item.path, before, item.newText)
      : item,
  )
}

/**
 * The entries of the active branch, from its root to `leafId`, which a replay shows: the tree also
 * holds branches the user left.
 */
export function activeBranch(entries: readonly PiEntry[], leafId: string | null): PiEntry[] {
  if (leafId === null) return []
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const branch: PiEntry[] = []
  const seen = new Set<string>()
  for (let id: string | null = leafId; id !== null && !seen.has(id);) {
    const entry = byId.get(id)
    if (!entry) break
    seen.add(id)
    branch.push(entry)
    id = entry.parentId
  }
  return branch.reverse()
}

/**
 * The user message a fork that ends at a reply starts from: the first prompt after that reply on
 * the branch. The reply is found by its entry's time when Kettu named the entry after it, else as
 * the `occurrence`-th reply with that text. Null when no prompt follows it, so the fork takes the
 * whole branch, or when the reply is not on the branch.
 */
export function forkEntry(
  branch: readonly PiEntry[],
  point: { messageId: string; text: string; occurrence: number },
): { found: boolean; entryId: string | null } {
  const time = /^(\d+)-\d+$/.exec(point.messageId)?.[1]
  let at = -1
  if (time) {
    at = branch.findIndex(
      (entry) =>
        entry.type === 'message' &&
        entry.message?.role === 'assistant' &&
        String(entry.message.timestamp) === time,
    )
  }
  if (at === -1) {
    let seen = 0
    at = branch.findIndex((entry) => {
      if (entry.type !== 'message' || entry.message?.role !== 'assistant') return false
      const content = Array.isArray(entry.message.content) ? entry.message.content : []
      for (const block of content) {
        if (block.type === 'text' && block.text === point.text && ++seen === point.occurrence) {
          return true
        }
      }
      return false
    })
  }
  if (at === -1) return { found: false, entryId: null }
  const next = branch
    .slice(at + 1)
    .find((entry) => entry.type === 'message' && entry.message?.role === 'user')
  return { found: true, entryId: next?.id ?? null }
}

/** Prefix for user message references recorded from live stream timestamps. */
export const TIMESTAMP_REF_PREFIX = 'ts:'

const CONVERSATION_ENTRY_TYPES: ReadonlySet<string> = new Set([
  'message',
  'compaction',
  'branch_summary',
  'custom_message',
])

/**
 * The user entry an edit from a message cuts before on the active branch: found by its entry id
 * (from history replay) or live message timestamp (`ts:<ms>`), else as the `occurrence`-th user
 * message matching the prompt's first line. `hasPriorHistory` is false when no conversation entry
 * precedes it on the branch (only metadata such as model or thinking level changes).
 */
export function rewindEntry(
  branch: readonly PiEntry[],
  point: RewindPoint,
): { entry: PiEntry; hasPriorHistory: boolean } | null {
  const isUser = (entry: PiEntry): boolean =>
    entry.type === 'message' && entry.message?.role === 'user'

  let at = -1
  if (point.ref !== null) {
    if (point.ref.startsWith(TIMESTAMP_REF_PREFIX)) {
      const ts = point.ref.slice(TIMESTAMP_REF_PREFIX.length)
      if (ts !== '') {
        at = branch.findIndex((entry) => isUser(entry) && String(entry.message?.timestamp) === ts)
      }
    } else {
      at = branch.findIndex((entry) => isUser(entry) && entry.id === point.ref)
    }
  }
  if (at === -1) {
    const line = point.text.trim()
    let seen = 0
    at = branch.findIndex((entry) => {
      if (!isUser(entry)) return false
      if (line !== '') {
        const raw = blockText(entry.message?.content)
        const shown = typedText(withoutAhead(raw))
        if (!raw.includes(line) && !shown.includes(line)) return false
      }
      return ++seen === point.occurrence
    })
  }
  if (at === -1) return null
  const hasPriorHistory = branch
    .slice(0, at)
    .some((entry) => CONVERSATION_ENTRY_TYPES.has(entry.type))
  return { entry: branch[at]!, hasPriorHistory }
}
