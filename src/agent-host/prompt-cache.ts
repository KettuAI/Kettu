// How long a Claude Code session's prompt cache lasts, from the end of the session's own
// transcript. Claude Code splits each request's cache writes by lifetime, five minutes or an
// hour; only those fields of the main thread's API messages are used.

import { open, readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { harnessOf, type AgentId } from '@shared/thread'
import { projectsFolder } from './usage/readers/claude'

const MINUTE = 60_000
/** At most this much of a transcript's end is read for its latest cache write. */
export const TAIL_LIMIT = 1 << 20
const CHUNK = 1 << 16
const NEWLINE = 0x0a
/** Lines without it cannot say how long a cache lasts, so they are never parsed. */
const NEEDLE = 'ephemeral_'
/** Claude Code cuts a project's folder name to this length and adds a hash of the path. */
const FOLDER_LIMIT = 200
// Claude Code's session ids are UUIDs; anything else must not reach a path.
const SESSION_ID = /^[A-Za-z0-9_-]+$/
const REMEMBERED = 1_000

/**
 * How long a session's cache lasts, in ms, when the agent's own records say; else null.
 * `configDir` is the configuration folder the session was created with, null for the default.
 */
export type CacheTtlReader = (
  agentId: AgentId,
  projectPath: string,
  acpSessionId: string,
  configDir: string | null,
) => Promise<number | null>

interface WrittenUsage {
  cache_creation?: {
    ephemeral_5m_input_tokens?: unknown
    ephemeral_1h_input_tokens?: unknown
  } | null
}

interface Line {
  type?: unknown
  isSidechain?: unknown
  message?: { usage?: WrittenUsage | null } | null
}

const tokenCount = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0

/**
 * The lifetime of what one transcript line's message wrote to the cache. When a request writes
 * both 5-minute and 1-hour breakpoints, the majority share determines the effective lifetime so
 * a tiny 5m tail write does not mask a large 1h prefix cache. Null for any other line: one that
 * wrote nothing, a subagent's, or one that does not parse.
 */
export function cacheTtlOfLine(json: string): number | null {
  if (!json.includes(NEEDLE)) return null
  let line: Line | null
  try {
    line = JSON.parse(json) as Line | null
  } catch {
    return null
  }
  if (line?.type !== 'assistant' || line.isSidechain === true) return null
  return cacheTtlOfUsage(line.message?.usage)
}

/** The lifetime of what a message with this usage wrote to the cache; null when it tells none. */
export function cacheTtlOfUsage(usage: WrittenUsage | null | undefined): number | null {
  const split = usage?.cache_creation
  if (typeof split !== 'object' || split === null) return null
  const tokens5m = tokenCount(split.ephemeral_5m_input_tokens)
  const tokens1h = tokenCount(split.ephemeral_1h_input_tokens)
  if (tokens5m === 0 && tokens1h === 0) return null
  return tokens1h > tokens5m ? 60 * MINUTE : 5 * MINUTE
}

function ttlOf(line: Buffer): number | null {
  return line.includes(NEEDLE) ? cacheTtlOfLine(line.toString('utf8')) : null
}

/**
 * Visits a transcript's lines from its end backwards, at most `limit` bytes, until `visit` says it
 * has what it wants, so a long session costs no more than a short one. A line cut at the limit is
 * never visited.
 */
export async function scanBackwards(
  file: string,
  visit: (line: Buffer, endOffset: number) => boolean,
  { limit = TAIL_LIMIT, chunk = CHUNK }: { limit?: number; chunk?: number } = {},
): Promise<void> {
  const handle = await open(file, 'r')
  try {
    const { size } = await handle.stat()
    const floor = Math.max(0, size - limit)
    let end = size
    // The start of a line that began before the bytes read so far.
    let rest = Buffer.alloc(0)
    while (end > floor) {
      const start = Math.max(floor, end - chunk)
      const buffer = Buffer.alloc(end - start)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start)
      const data =
        bytesRead === buffer.length ? Buffer.concat([buffer, rest]) : buffer.subarray(0, bytesRead)
      let stop = data.length
      while (stop > 0) {
        const newline = data.lastIndexOf(NEWLINE, stop - 1)
        if (newline === -1) break
        if (visit(data.subarray(newline + 1, stop), start + stop)) return
        stop = newline
      }
      rest = data.subarray(0, stop)
      end = start
    }
    // Whole only when it is the file's first line; otherwise it was cut at the limit.
    if (floor === 0) visit(rest, rest.length)
  } finally {
    await handle.close()
  }
}

/** The lifetime of the latest cache write in a transcript, read backwards from its end. */
export async function readCacheTtl(
  file: string,
  options: { limit?: number; chunk?: number } = {},
): Promise<number | null> {
  let found: number | null = null
  await scanBackwards(
    file,
    (line) => {
      found = ttlOf(line)
      return found !== null
    },
    options,
  )
  return found
}

/** The 32-bit string hash Claude Code names long project folders with. */
function pathHash(value: string): string {
  let hash = 0
  for (let i = 0; i < value.length; i++) hash = ((hash << 5) - hash + value.charCodeAt(i)) | 0
  return Math.abs(hash).toString(36)
}

/** The name of a project's folder under Claude Code's `projects`, as Claude Code makes it. */
export function claudeProjectFolder(cwd: string): string {
  const name = cwd.replace(/[^a-zA-Z0-9]/g, '-')
  return name.length <= FOLDER_LIMIT ? name : `${name.slice(0, FOLDER_LIMIT)}-${pathHash(cwd)}`
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile()
  } catch {
    return false
  }
}

/**
 * A session's transcript: in its project's folder, named from the real path of its working
 * folder in NFC form, or else in any folder, since a setting can rename the project's.
 */
export async function findClaudeTranscript(
  root: string,
  cwd: string,
  sessionId: string,
): Promise<string | null> {
  if (!SESSION_ID.test(sessionId)) return null
  const name = `${sessionId}.jsonl`
  const real = await realpath(cwd).catch(() => cwd)
  const direct = path.join(root, claudeProjectFolder(real.normalize('NFC')), name)
  if (await isFile(direct)) return direct
  const folders = await readdir(root, { withFileTypes: true }).catch(() => [])
  const found = await Promise.all(
    folders
      .filter((folder) => folder.isDirectory())
      .map(async (folder) => {
        const file = path.join(root, folder.name, name)
        return (await isFile(file)) ? file : null
      }),
  )
  return found.find((file) => file !== null) ?? null
}

/** Bounded LRU cache of resolved Claude Code transcript file paths, verified on hit. */
export interface ClaudeTranscriptPathCache {
  resolve(
    root: () => Promise<string>,
    projectPath: string,
    acpSessionId: string,
    configDir: string | null,
  ): Promise<string | null>
}

export function createClaudeTranscriptPathCache(): ClaudeTranscriptPathCache {
  const found = new Map<string, string>()
  return {
    async resolve(root, projectPath, acpSessionId, configDir) {
      const key = configDir ? `${configDir}\0${acpSessionId}` : acpSessionId
      let file = found.get(key)
      if (!file || !(await isFile(file))) {
        if (file) found.delete(key)
        file = (await findClaudeTranscript(await root(), projectPath, acpSessionId)) ?? undefined
        if (!file) return null
        found.delete(key)
        found.set(key, file)
        if (found.size > REMEMBERED) found.delete(found.keys().next().value!)
      }
      return file
    },
  }
}

export function claudeCacheTtl(deps: {
  platform: Platform
  home: string
  env(): Promise<Record<string, string | undefined>>
  transcriptCache?: ClaudeTranscriptPathCache
  log(level: 'info' | 'warn' | 'error', message: string): void
}): CacheTtlReader {
  const cache = deps.transcriptCache ?? createClaudeTranscriptPathCache()
  const root = async (configDir: string | null): Promise<string> =>
    projectsFolder(await deps.env(), deps.home, deps.platform, configDir)
  return async (agentId, projectPath, acpSessionId, configDir) => {
    if (harnessOf(agentId) !== 'claude-code') return null
    const file = await cache.resolve(() => root(configDir), projectPath, acpSessionId, configDir)
    if (!file) return null
    try {
      return await readCacheTtl(file)
    } catch (error) {
      deps.log('warn', `Could not read ${file}: ${(error as Error).message}`)
      return null
    }
  }
}
