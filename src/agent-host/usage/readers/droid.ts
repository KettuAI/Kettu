// Factory Droid's usage from its session folder: `<FACTORY_HOME_OVERRIDE|HOME>/.factory/sessions`,
// a folder per working directory holding `<id>.jsonl` (the transcript) and `<id>.settings.json`.
// Droid writes no tokens into a transcript; what a session spent is only the running total its
// settings keep (`tokenUsage`: input without the cache, output with the thinking in it, cache read
// and written). So each transcript is one row keyed by its id and rewritten as the total grows,
// dated by its last message. A subagent's transcript keeps its own total and counts under the
// session that called it; a fork's total starts at none, and the messages it copied are skipped.
// Ported from Magpie, https://github.com/yetone/magpie/blob/d6f224b/internal/sessions/calls_droid.go
// Copyright (c) 2026 yetone. MIT License.

import { existsSync, type Dirent } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { parse as parseJsonc } from 'jsonc-parser'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { configLocations } from '../../agent-details'
import { getEnv } from '../../find-command'
import { eachLine, openLog, resumeOffset, tailHash, unchanged } from '../lines'
import {
  normalizeModel,
  type FileCursor,
  type LogReader,
  type ScanContext,
  type UsageRow,
} from '../model'

const AGENT_ID: AgentId = 'droid'
const STATE_VERSION = 1
const TRANSCRIPT_SUFFIX = '.jsonl'
const SETTINGS_SUFFIX = '.settings.json'
/** The session ids droid names its files by. */
const SAFE_ID = /^[0-9A-Za-z_-]+$/
/** What droid appends to a custom model's id made from its name: `custom:Kimi-K2-[Groq]-0`. */
const CUSTOM_SLOT = /(?:-\[[^\]]*\])?-\d+$/
/** Kettu's own launches name their model in a settings file of their own, never in droid's. */
const KETTU_CUSTOM = /^custom:kettu-[0-9a-f]+$/i

type JsonRecord = Record<string, unknown>

interface Root {
  path: string
  /** A single transcript rather than a sessions folder. */
  file: boolean
  /** The `.factory` folder whose settings.json names custom models. */
  factory: string
}

interface Transcript {
  file: string
  factory: string
}

interface Pending extends Transcript {
  id: string
  cursorId: string
  cursor: FileCursor | null
  /** The transcript's and its settings' sizes together, as the cursor keeps them. */
  size: number
  /** The later of the two files' times. */
  mtimeNs: bigint
  bytes: number
}

interface TranscriptState {
  v: typeof STATE_VERSION
  started: boolean
  /** The last message a fork copied from its source, while those copies are being passed. */
  upto: string | null
  cwd: string | null
  calling: string | null
  lastAt: number | null
}

function pathApi(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function asObject(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

function parseObject(text: string): JsonRecord | null {
  try {
    return asObject(JSON.parse(text))
  } catch {
    return null
  }
}

function transcriptId(file: string): string | null {
  const name = path.basename(file)
  if (!name.endsWith(TRANSCRIPT_SUFFIX)) return null
  const id = name.slice(0, -TRANSCRIPT_SUFFIX.length)
  return SAFE_ID.test(id) ? id : null
}

function settingsOf(file: string): string {
  return file.slice(0, -TRANSCRIPT_SUFFIX.length) + SETTINGS_SUFFIX
}

function cursorIdOf(agentId: AgentId, file: string): string {
  return agentId === AGENT_ID ? file : `${agentId}:${file}`
}

/** Droid's own folder: `$FACTORY_HOME_OVERRIDE/.factory`, else `~/.factory`. */
export function droidFactoryFolder(
  env: ScanContext['env'],
  home: string,
  platform: Platform = process.platform,
): string {
  const p = pathApi(platform)
  const override = getEnv(env, 'FACTORY_HOME_OVERRIDE', platform)?.trim()
  if (override) return p.join(p.resolve(home, override), '.factory')
  const folder = configLocations(
    'droid',
    (name) => getEnv(env, name, platform)?.trim(),
    home,
    platform,
  ).find((item) => item.id === 'folder')?.candidates[0]
  return folder ?? p.join(home, '.factory')
}

/** The `.factory` folder a transcript or sessions folder sits in, when its layout shows one. */
function factoryAbove(target: string, platform: Platform): string | null {
  const p = pathApi(platform)
  let dir = target
  for (let i = 0; i < 3; i++) {
    if (p.basename(dir) === 'sessions') return p.dirname(dir)
    const parent = p.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

function resolveExtraRoot(
  raw: string,
  home: string,
  platform: Platform,
  fallbackFactory: string,
): Root | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const p = pathApi(platform)
  const resolved = p.resolve(home, trimmed)
  const factory = (target: string): string => factoryAbove(target, platform) ?? fallbackFactory
  if (resolved.endsWith(SETTINGS_SUFFIX)) {
    const file = resolved.slice(0, -SETTINGS_SUFFIX.length) + TRANSCRIPT_SUFFIX
    return { path: file, file: true, factory: factory(file) }
  }
  if (resolved.endsWith(TRANSCRIPT_SUFFIX)) {
    return { path: resolved, file: true, factory: factory(resolved) }
  }
  if (p.basename(resolved) === 'sessions') {
    return { path: resolved, file: false, factory: p.dirname(resolved) }
  }
  const own = p.join(resolved, 'sessions')
  if (existsSync(own)) return { path: own, file: false, factory: resolved }
  const nested = p.join(resolved, '.factory', 'sessions')
  if (existsSync(nested)) return { path: nested, file: false, factory: p.dirname(nested) }
  return { path: resolved, file: false, factory: factory(resolved) }
}

function droidRoots(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  extraPaths?: readonly string[],
): Root[] {
  const p = pathApi(platform)
  const factory = droidFactoryFolder(env, home, platform)
  const roots: Root[] = [{ path: p.join(factory, 'sessions'), file: false, factory }]
  const keyOf = (value: string): string => (platform === 'win32' ? value.toLowerCase() : value)
  const seen = new Set(roots.map((root) => keyOf(root.path)))
  for (const extra of extraPaths ?? []) {
    const root = resolveExtraRoot(extra, home, platform, factory)
    if (!root || seen.has(keyOf(root.path))) continue
    seen.add(keyOf(root.path))
    roots.push(root)
  }
  return roots
}

/** The transcripts in a sessions folder and the folders in it; null when it is not there. */
async function listTranscripts(root: Root, log: ScanContext['log']): Promise<Transcript[] | null> {
  if (root.file) {
    try {
      const info = await stat(root.path)
      return info.isFile() && transcriptId(root.path)
        ? [{ file: root.path, factory: root.factory }]
        : []
    } catch (error) {
      if (isMissing(error)) return null
      log('warn', `Could not check ${root.path}: ${(error as Error).message}`)
      return []
    }
  }
  let entries: Dirent[]
  try {
    entries = await readdir(root.path, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return null
    log('warn', `Could not list ${root.path}: ${(error as Error).message}`)
    return []
  }
  const out: Transcript[] = []
  for (const entry of entries) {
    const full = path.join(root.path, entry.name)
    if (entry.isFile()) {
      if (transcriptId(full)) out.push({ file: full, factory: root.factory })
      continue
    }
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    let inner: Dirent[]
    try {
      inner = await readdir(full, { withFileTypes: true })
    } catch (error) {
      if (!isMissing(error)) log('warn', `Could not list ${full}: ${(error as Error).message}`)
      continue
    }
    for (const child of inner) {
      const file = path.join(full, child.name)
      if (child.isFile() && transcriptId(file)) out.push({ file, factory: root.factory })
    }
  }
  return out
}

/** The ids of droid's custom models (`custom:<id>`) and the model each asks for. */
async function readCustomModels(factory: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  let raw: string
  try {
    raw = await readFile(path.join(factory, 'settings.json'), 'utf8')
  } catch {
    return out
  }
  const settings = asObject(parseJsonc(raw, [], { allowTrailingComma: true }))
  const list = settings?.customModels
  if (!Array.isArray(list)) return out
  for (const item of list) {
    const entry = asObject(item)
    const id = nonEmpty(entry?.id)
    const model = nonEmpty(entry?.model)
    if (id && model) out.set(id, model)
  }
  return out
}

/** A session's model as it is priced: a custom one's underlying model, Factory's own as named. */
export function droidModelName(raw: string | null, customs: ReadonlyMap<string, string>): string {
  if (!raw) return ''
  if (!raw.toLowerCase().startsWith('custom:')) return normalizeModel(raw)
  const named = customs.get(raw)
  if (named) return normalizeModel(named)
  if (KETTU_CUSTOM.test(raw)) return ''
  return normalizeModel(raw.slice('custom:'.length).replace(CUSTOM_SLOT, ''))
}

function freshState(): TranscriptState {
  return { v: STATE_VERSION, started: false, upto: null, cwd: null, calling: null, lastAt: null }
}

function restoreState(raw: string | null): TranscriptState | null {
  if (!raw) return null
  const parsed = parseObject(raw)
  if (!parsed || parsed.v !== STATE_VERSION) return null
  return {
    v: STATE_VERSION,
    started: parsed.started === true,
    upto: nonEmpty(parsed.upto),
    cwd: nonEmpty(parsed.cwd),
    calling: nonEmpty(parsed.calling),
    lastAt:
      typeof parsed.lastAt === 'number' && Number.isFinite(parsed.lastAt) ? parsed.lastAt : null,
  }
}

function readLine(text: string, state: TranscriptState): void {
  if (!state.started) {
    state.started = true
    const start = parseObject(text)
    if (start?.type === 'session_start') {
      state.cwd = nonEmpty(start.lastCwd) ?? nonEmpty(start.cwd)
      const calling = nonEmpty(start.callingSessionId)
      state.calling = calling && SAFE_ID.test(calling) ? calling : null
      state.upto = nonEmpty(start.forkedAtMessageId)
      return
    }
  }
  if (!text.includes('"message"')) return
  const line = parseObject(text)
  if (line?.type !== 'message') return
  if (state.upto !== null) {
    if (line.id === state.upto) state.upto = null
    return
  }
  const at = typeof line.timestamp === 'string' ? Date.parse(line.timestamp) : NaN
  if (Number.isFinite(at) && (state.lastAt === null || at > state.lastAt)) state.lastAt = at
}

/** A settings file, or null when the session has none; one being rewritten throws. */
async function readSettings(file: string): Promise<JsonRecord | null> {
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
  const parsed = asObject(JSON.parse(raw))
  if (!parsed) throw new Error('its settings are not an object')
  return parsed
}

async function readTranscript(
  item: Pending,
  agentId: AgentId,
  customs: ReadonlyMap<string, string>,
  signal: AbortSignal,
): Promise<{ rows: UsageRow[]; cursor: FileCursor }> {
  const settings = await readSettings(settingsOf(item.file))
  const log = await openLog(item.file)
  let start = await resumeOffset(log.source, item.cursor)
  let state = start > 0 ? restoreState(item.cursor?.state ?? null) : null
  if (!state) {
    start = 0
    state = freshState()
  }
  const current = state
  const offset = await eachLine(log.source, start, (text) => readLine(text, current), { signal })

  const rows: UsageRow[] = []
  const usage = asObject(settings?.tokenUsage)
  if (usage) {
    const input = count(usage.inputTokens)
    const output = count(usage.outputTokens)
    const cacheRead = count(usage.cacheReadTokens)
    const cacheWrite = count(usage.cacheCreationTokens)
    if (input > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0) {
      rows.push({
        key: `droid:${item.id}`,
        source: 'log',
        agentId,
        sessionId: current.calling && current.calling !== item.id ? current.calling : item.id,
        project: current.cwd,
        model: droidModelName(nonEmpty(settings?.model), customs),
        at: current.lastAt ?? Number(item.mtimeNs / 1_000_000n),
        input,
        output,
        // Droid counts its thinking inside the output; `thinkingTokens` is a part of it.
        reasoning: null,
        cacheRead,
        cacheWrite,
        cacheWrite1h: 0,
        turn: 0,
      })
    }
  }

  return {
    rows,
    cursor: {
      id: item.cursorId,
      agentId,
      size: item.size,
      mtimeNs: item.mtimeNs,
      offset,
      tail: await tailHash(log.source, offset),
      state: JSON.stringify(current),
    },
  }
}

/** The transcript's and its settings' sizes and the later time; null when it is gone. */
async function fingerprintOf(
  file: string,
): Promise<{ size: number; mtimeNs: bigint; transcript: number; settings: number } | null> {
  const info = await stat(file, { bigint: true })
  if (!info.isFile()) return null
  let settings: { size: bigint; mtimeNs: bigint } | null = null
  try {
    const found = await stat(settingsOf(file), { bigint: true })
    if (found.isFile()) settings = found
  } catch (error) {
    if (!isMissing(error)) throw error
  }
  const transcript = Number(info.size)
  const settingsSize = settings ? Number(settings.size) : 0
  return {
    size: transcript + settingsSize,
    mtimeNs: settings && settings.mtimeNs > info.mtimeNs ? settings.mtimeNs : info.mtimeNs,
    transcript,
    settings: settingsSize,
  }
}

export function createDroidReader(agentId: AgentId = AGENT_ID): LogReader {
  return {
    agentId,

    locations(env, home, platform = process.platform, extraPaths) {
      return droidRoots(env, home, platform, extraPaths).map((root) => root.path)
    },

    forAgent: (id) => createDroidReader(id),

    async scan(context) {
      const roots = droidRoots(context.env, context.home, context.platform, context.extraPaths)
      let found = false
      const seen = new Set<string>()
      const candidates: Transcript[] = []
      const keyOf = (file: string): string =>
        context.platform === 'win32' ? file.toLowerCase() : file

      for (const root of roots) {
        context.signal.throwIfAborted()
        const listed = await listTranscripts(root, context.log)
        if (!listed) continue
        found = true
        for (const item of listed) {
          const real = await realpath(item.file).catch(() => path.resolve(item.file))
          const key = keyOf(real)
          if (seen.has(key)) continue
          seen.add(key)
          candidates.push(item)
        }
      }
      if (!found) return false

      const checked = await Promise.all(
        candidates.map(async (item): Promise<Pending | null> => {
          const id = transcriptId(item.file)
          if (!id) return null
          let print
          try {
            print = await fingerprintOf(item.file)
          } catch (error) {
            if (!isMissing(error)) {
              context.log('warn', `Could not check ${item.file}: ${(error as Error).message}`)
            }
            return null
          }
          if (!print) return null
          const cursorId = cursorIdOf(agentId, item.file)
          const rawCursor = context.cursor(cursorId)
          const cursor = rawCursor && rawCursor.agentId === agentId ? rawCursor : null
          if (unchanged(cursor, print.size, print.mtimeNs)) return null
          const fromTranscript =
            cursor && cursor.offset <= print.transcript
              ? print.transcript - cursor.offset
              : print.transcript
          return {
            ...item,
            id,
            cursorId,
            cursor,
            size: print.size,
            mtimeNs: print.mtimeNs,
            bytes: fromTranscript + print.settings,
          }
        }),
      )
      const pending = checked.filter((item): item is Pending => item !== null)

      context.plan(
        pending.length,
        pending.reduce((sum, item) => sum + item.bytes, 0),
      )

      const customsByFolder = new Map<string, Promise<Map<string, string>>>()
      const customsOf = (factory: string): Promise<Map<string, string>> => {
        let customs = customsByFolder.get(factory)
        if (!customs) {
          customs = readCustomModels(factory)
          customsByFolder.set(factory, customs)
        }
        return customs
      }

      for (const item of pending) {
        context.signal.throwIfAborted()
        try {
          const read = await readTranscript(
            item,
            agentId,
            await customsOf(item.factory),
            context.signal,
          )
          context.commit(read.rows, read.cursor)
        } catch (error) {
          if (context.signal.aborted) throw error
          context.log('warn', `Could not read ${item.file}: ${(error as Error).message}`)
        }
        context.done(item.bytes)
      }

      return true
    },
  }
}

export const droidReader: LogReader = createDroidReader()
