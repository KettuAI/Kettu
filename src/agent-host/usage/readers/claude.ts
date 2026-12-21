// Claude Code's usage from its session logs: one row per API message, taken from the assistant
// lines that carry the message's usage.
// Ported from cc-switch, https://github.com/farion1231/cc-switch/blob/7da2553/src-tauri/src/services/session_usage.rs
// Copyright (c) 2025 Jason Young. MIT License.

import { existsSync, type Dirent } from 'node:fs'
import { readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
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
import { discoverExtraClaudeHomes } from './discovery'

const AGENT_ID = 'claude-code'
/** Lines without it cannot carry a message's usage, so they are never parsed. */
const NEEDLE = '"usage"'

/** The fields read from a log line; any of them may be missing or of another type. */
interface Line {
  type?: unknown
  timestamp?: unknown
  sessionId?: unknown
  cwd?: unknown
  message?: {
    id?: unknown
    model?: unknown
    stop_reason?: unknown
    usage?: {
      input_tokens?: unknown
      output_tokens?: unknown
      cache_read_input_tokens?: unknown
      cache_creation_input_tokens?: unknown
      cache_creation?: {
        ephemeral_1h_input_tokens?: unknown
      } | null
    } | null
  } | null
}

/** A message's best line so far in one read. */
interface Message {
  row: UsageRow
  stopped: boolean
}

interface Pending {
  file: string
  cursor: FileCursor | null
  /** What `plan` counted for it. */
  bytes: number
}

/** `chosen` is an agent's own configuration folder, which wins over the environment's. */
function configFolder(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  chosen: string | null = null,
): string {
  const config = configLocations(
    AGENT_ID,
    (name) => getEnv(env, name, platform)?.trim(),
    home,
    platform,
    chosen,
  ).find((item) => item.id === 'folder')?.candidates[0]
  if (!config) throw new Error('Claude Code has no configuration folder')
  return config
}

/** `chosen` is an agent's own configuration folder, which wins over the environment's. */
export function projectsFolder(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  chosen: string | null = null,
): string {
  const config = configFolder(env, home, platform, chosen)
  return (platform === 'win32' ? path.win32 : path.posix).join(config, 'projects')
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

// Symlinks are kept as candidates, since cc-switch follows them; stat and readdir sort them out.
const isLog = (entry: Dirent): boolean => entry.name.endsWith('.jsonl') && !entry.isDirectory()
const mayBeFolder = (entry: Dirent): boolean => entry.isDirectory() || entry.isSymbolicLink()

async function entries(folder: string, log: ScanContext['log']): Promise<Dirent[]> {
  try {
    return await readdir(folder, { withFileTypes: true })
  } catch (error) {
    if (!isMissing(error)) log('warn', `Could not list ${folder}: ${(error as Error).message}`)
    return []
  }
}

/** A project's sessions, their subagents and workflow subagents, at cc-switch's fixed depths. */
async function projectLogs(project: string, log: ScanContext['log']): Promise<string[]> {
  const files: string[] = []
  for (const entry of await entries(project, log)) {
    const session = path.join(project, entry.name)
    if (isLog(entry)) {
      files.push(session)
      continue
    }
    if (!mayBeFolder(entry)) continue
    const subagents = path.join(session, 'subagents')
    for (const child of await entries(subagents, log)) {
      const childPath = path.join(subagents, child.name)
      if (isLog(child)) files.push(childPath)
      else if (child.name === 'workflows' && mayBeFolder(child)) {
        for (const workflow of await entries(childPath, log)) {
          if (!mayBeFolder(workflow)) continue
          const workflowPath = path.join(childPath, workflow.name)
          for (const file of await entries(workflowPath, log)) {
            if (isLog(file)) files.push(path.join(workflowPath, file.name))
          }
        }
      }
    }
  }
  return files
}

/** Every log under `root`, or null when there is no such folder. */
async function listLogs(root: string, log: ScanContext['log']): Promise<string[] | null> {
  let projects: Dirent[]
  try {
    projects = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
  const found = await Promise.all(
    projects.filter(mayBeFolder).map((project) => projectLogs(path.join(root, project.name), log)),
  )
  return found.flat()
}

/** The files that changed since their cursors, with the bytes left to read in each. */
async function changedLogs(
  files: string[],
  context: ScanContext,
  agentId: AgentId,
): Promise<Pending[]> {
  const pending = await Promise.all(
    files.map(async (file): Promise<Pending | null> => {
      let info
      try {
        info = await stat(file, { bigint: true })
      } catch (error) {
        if (!isMissing(error)) {
          context.log('warn', `Could not check ${file}: ${(error as Error).message}`)
        }
        return null
      }
      if (!info.isFile()) return null
      const size = Number(info.size)
      const rawCursor = context.cursor(file)
      // Ignore a cursor committed under a different agentId so ownership transfers re-attribute rows.
      const cursor = rawCursor && rawCursor.agentId === agentId ? rawCursor : null
      if (unchanged(cursor, size, info.mtimeNs)) return null
      const bytes = cursor && cursor.offset <= size ? size - cursor.offset : size
      return { file, cursor, bytes }
    }),
  )
  return pending.filter((item) => item !== null)
}

/** Anything but a non-negative integer counts as 0, as in cc-switch. */
function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

/** cc-switch's choice among a message's lines: one with a stop_reason, then the most output. */
function replaces(
  known: Message | undefined,
  stopped: boolean,
  output: number,
  cacheWrite1h: number,
): boolean {
  if (!known) return true
  if (stopped !== known.stopped) return stopped
  if (output !== known.row.output) return output > known.row.output
  return cacheWrite1h > known.row.cacheWrite1h
}

function readLine(
  json: string,
  messages: Map<string, Message>,
  fallbackAt: number,
  agentId: AgentId,
): void {
  let line: Line | null
  try {
    line = JSON.parse(json) as Line | null
  } catch {
    return
  }
  const message = line?.message
  const usage = message?.usage
  if (line?.type !== 'assistant' || typeof message?.id !== 'string' || usage == null) return
  const id = message.id
  const stopped = typeof message.stop_reason === 'string'
  const output = count(usage.output_tokens)
  const cacheWrite1h = count(usage.cache_creation?.ephemeral_1h_input_tokens)
  if (!replaces(messages.get(id), stopped, output, cacheWrite1h)) return
  const at = typeof line.timestamp === 'string' ? Date.parse(line.timestamp) : NaN
  messages.set(id, {
    stopped,
    row: {
      key: `claude:${id}`,
      source: 'log',
      agentId,
      sessionId: text(line.sessionId),
      project: text(line.cwd),
      model: normalizeModel(text(message.model)),
      at: Number.isFinite(at) ? at : fallbackAt,
      input: count(usage.input_tokens),
      output,
      reasoning: null,
      cacheRead: count(usage.cache_read_input_tokens),
      cacheWrite: count(usage.cache_creation_input_tokens),
      // Read apart only here; the total still includes it.
      cacheWrite1h,
      turn: 0,
    },
  })
}

async function readLog(
  file: string,
  cursor: FileCursor | null,
  signal: AbortSignal,
  agentId: AgentId,
): Promise<{ rows: UsageRow[]; cursor: FileCursor }> {
  const log = await openLog(file)
  const start = await resumeOffset(log.source, cursor)
  const messages = new Map<string, Message>()
  // For a line without a usable timestamp, which no Claude Code log seen so far has.
  const fallbackAt = Number(log.mtimeNs / 1_000_000n)
  const offset = await eachLine(
    log.source,
    start,
    (json) => readLine(json, messages, fallbackAt, agentId),
    {
      contains: NEEDLE,
      signal,
    },
  )
  const rows: UsageRow[] = []
  for (const { row } of messages.values()) {
    // Requests that end without a stop_reason still count when they used anything.
    if (row.input > 0 || row.output > 0 || row.cacheRead > 0 || row.cacheWrite > 0) rows.push(row)
  }
  return {
    rows,
    cursor: {
      id: file,
      agentId,
      size: log.size,
      mtimeNs: log.mtimeNs,
      offset,
      tail: await tailHash(log.source, offset),
      state: null,
    },
  }
}

function resolveExtraClaudeRoot(raw: string, home: string, platform: Platform): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const p = platform === 'win32' ? path.win32 : path.posix
  const resolved = p.resolve(home, trimmed)
  if (p.basename(resolved) === 'projects') return resolved
  const nested = p.join(resolved, 'projects')
  return existsSync(nested) ? nested : resolved
}

function claudeProjectRoots(
  agentId: AgentId,
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  extraPaths?: readonly string[],
  excludePaths?: readonly string[],
): string[] {
  const p = platform === 'win32' ? path.win32 : path.posix
  const primaryConfig = configFolder(env, home, platform)
  const roots = [p.join(primaryConfig, 'projects')]
  if (agentId === AGENT_ID) {
    for (const extraHome of discoverExtraClaudeHomes(
      primaryConfig,
      env,
      home,
      platform,
      excludePaths,
    )) {
      const candidate = p.join(extraHome, 'projects')
      if (!roots.includes(candidate)) roots.push(candidate)
    }
  }
  for (const extra of extraPaths ?? []) {
    const resolved = resolveExtraClaudeRoot(extra, home, platform)
    if (resolved && !roots.includes(resolved)) roots.push(resolved)
  }
  return roots
}

export function createClaudeReader(agentId: AgentId = AGENT_ID): LogReader {
  return {
    agentId,

    locations(env, home, platform = process.platform, extraPaths, excludePaths) {
      return claudeProjectRoots(agentId, env, home, platform, extraPaths, excludePaths)
    },

    forAgent: (id) => createClaudeReader(id),

    async scan(context) {
      const roots = claudeProjectRoots(
        agentId,
        context.env,
        context.home,
        context.platform,
        context.extraPaths,
        context.excludePaths,
      )
      let foundAny = false
      const seenFiles = new Set<string>()
      const files: string[] = []
      const keyOf = (file: string): string =>
        context.platform === 'win32' ? file.toLowerCase() : file
      for (const root of roots) {
        const listed = await listLogs(root, context.log)
        if (!listed) continue
        foundAny = true
        for (const file of listed) {
          const real = await realpath(file).catch(() => path.resolve(file))
          const key = keyOf(real)
          if (seenFiles.has(key)) continue
          seenFiles.add(key)
          files.push(file)
        }
      }
      if (!foundAny) return false
      const pending = await changedLogs(files, context, agentId)
      context.plan(
        pending.length,
        pending.reduce((sum, item) => sum + item.bytes, 0),
      )
      for (const item of pending) {
        context.signal.throwIfAborted()
        let read
        try {
          read = await readLog(item.file, item.cursor, context.signal, agentId)
        } catch (error) {
          if (context.signal.aborted) throw error
          // Not committed, so the next scan tries the file again.
          context.log('warn', `Could not read ${item.file}: ${(error as Error).message}`)
        }
        if (read) context.commit(read.rows, read.cursor)
        context.done(item.bytes)
      }
      return true
    },
  }
}

export const claudeReader: LogReader = createClaudeReader()
