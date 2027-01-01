// Mistral Vibe's usage from each session's `meta.json` under its session log folder,
// `<VIBE_HOME|~/.vibe>/logs/session`: `unified/<id>/meta.json` holds the running total of the
// session's committed replies in `token_usage`, and the `session_*` folders older versions wrote
// keep theirs in `stats`. Only totals are stored, so each session is one row rewritten as it grows.
// Vibe counts cache reads inside input and reports no cache writes or reasoning apart.

import { existsSync, type Dirent } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { configLocations } from '../../agent-details'
import { getEnv } from '../../find-command'
import { FailedReads } from '../failed-reads'
import { unchanged } from '../lines'
import { readdir } from '../log-folders'
import {
  normalizeModel,
  type FileCursor,
  type LogReader,
  type ScanContext,
  type UsageRow,
} from '../model'

const AGENT_ID: AgentId = 'mistral-vibe'
const META = 'meta.json'
const UNIFIED = 'unified'
/** Subagents' folders in `unified/` hold no `meta.json`. */
const CHILD_PREFIX = 'child-'
/** A session's metadata is small; a larger file is left unread as damaged. */
const MAX_FILE_BYTES = 16 * 1024 * 1024
/** The cursor state of a file whose row was committed non-empty, so an empty one overwrites it. */
const COMMITTED = 'row'

type JsonRecord = Record<string, unknown>

interface Pending {
  file: string
  folder: string
  cursorId: string
  cursor: FileCursor | null
  size: number
  mtimeNs: bigint
}

function pathModule(platform: Platform): path.PlatformPath {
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
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

/** Vibe's session log folder: `session_logging.save_dir`, by default under its home. */
export function vibeSessionsFolder(
  env: ScanContext['env'],
  home: string,
  platform: Platform = process.platform,
): string {
  const p = pathModule(platform)
  const saveDir = getEnv(env, 'VIBE_SESSION_LOGGING__SAVE_DIR', platform)?.trim()
  if (saveDir) {
    const expanded = /^~(?=$|[\\/])/.test(saveDir) ? p.join(home, saveDir.slice(1)) : saveDir
    return p.resolve(home, expanded)
  }
  const folder = configLocations(
    'mistral-vibe',
    (name) => getEnv(env, name, platform)?.trim(),
    home,
    platform,
  ).find((item) => item.id === 'folder')?.candidates[0]
  return p.join(folder ?? p.join(home, '.vibe'), 'logs', 'session')
}

/** A configured extra path: a session log folder, or a Vibe home holding one. */
function resolveExtraRoot(raw: string, home: string, platform: Platform): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const p = pathModule(platform)
  const resolved = p.resolve(home, trimmed)
  const nested = p.join(resolved, 'logs', 'session')
  return existsSync(nested) ? nested : resolved
}

function roots(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  extraPaths?: readonly string[],
): string[] {
  const list = [vibeSessionsFolder(env, home, platform)]
  for (const extra of extraPaths ?? []) {
    const resolved = resolveExtraRoot(extra, home, platform)
    if (resolved && !list.includes(resolved)) list.push(resolved)
  }
  return list
}

async function listFolders(folder: string): Promise<Dirent[] | null> {
  try {
    return await readdir(folder, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
}

/** Each session's folder: `unified/<id>` and the older `session_*` folders beside it. */
async function sessionFolders(root: string, platform: Platform): Promise<string[] | null> {
  const p = pathModule(platform)
  const entries = await listFolders(root)
  if (!entries) return null
  const folders: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    if (entry.name !== UNIFIED) {
      folders.push(p.join(root, entry.name))
      continue
    }
    for (const session of (await listFolders(p.join(root, UNIFIED))) ?? []) {
      if (!session.isDirectory() && !session.isSymbolicLink()) continue
      if (session.name.startsWith(CHILD_PREFIX)) continue
      folders.push(p.join(root, UNIFIED, session.name))
    }
  }
  return folders
}

/** The session's running total: `token_usage` from the unified runtime, else legacy `stats`. */
function totalsOf(meta: JsonRecord): { input: number; output: number; cached: number } | null {
  const usage = asObject(meta.token_usage)
  if (usage) {
    return {
      input: count(usage.input_tokens),
      output: count(usage.output_tokens),
      cached: count(usage.cached_input_tokens),
    }
  }
  const stats = asObject(meta.stats)
  if (stats) {
    return {
      input: count(stats.session_prompt_tokens),
      output: count(stats.session_completion_tokens),
      cached: count(stats.session_cached_tokens),
    }
  }
  return null
}

async function readSession(
  item: Pending,
  agentId: AgentId,
  platform: Platform,
): Promise<{ row: UsageRow | null; empty: boolean }> {
  const meta = asObject(JSON.parse(await readFile(item.file, 'utf8')))
  const totals = meta ? totalsOf(meta) : null
  if (!meta || !totals) return { row: null, empty: true }
  const cacheRead = Math.min(totals.cached, totals.input)
  const input = totals.input - cacheRead
  const output = totals.output
  const sessionId = nonEmpty(meta.session_id) ?? pathModule(platform).basename(item.folder)
  const config = asObject(meta.config)
  const environment = asObject(meta.environment)
  const started = nonEmpty(meta.start_time)
  const parsed = started ? Date.parse(started) : NaN
  return {
    empty: input + output + cacheRead === 0,
    row: {
      key: `mistral-vibe:${sessionId}`,
      source: 'log',
      agentId,
      sessionId,
      project: nonEmpty(environment?.working_directory) ?? nonEmpty(meta.origin_directory),
      // `model_name` is the provider's name; `active_model` is the alias it was picked by.
      model: normalizeModel(nonEmpty(config?.model_name) ?? nonEmpty(config?.active_model)),
      at: Number.isFinite(parsed) ? parsed : Number(item.mtimeNs / 1_000_000n),
      input,
      output,
      reasoning: null,
      cacheRead,
      cacheWrite: 0,
      cacheWrite1h: 0,
      turn: 0,
    },
  }
}

function cursorIdOf(agentId: AgentId, file: string): string {
  return agentId === AGENT_ID ? file : `${agentId}:${file}`
}

export function createMistralVibeReader(agentId: AgentId = AGENT_ID): LogReader {
  const failed = new FailedReads()
  return {
    agentId,

    locations(env, home, platform = process.platform, extraPaths) {
      return roots(env, home, platform, extraPaths)
    },

    forAgent: (id) => createMistralVibeReader(id),

    async scan(context) {
      const { platform } = context
      const p = pathModule(platform)
      const keyOf = (file: string): string => (platform === 'win32' ? file.toLowerCase() : file)
      const searched = roots(context.env, context.home, platform, context.extraPaths)

      let foundAny = false
      const seen = new Set<string>()
      const folders: string[] = []
      for (const root of searched) {
        let listed: string[] | null
        try {
          listed = await sessionFolders(root, platform)
        } catch (error) {
          context.log('warn', `Could not list ${root}: ${(error as Error).message}`)
          continue
        }
        if (!listed) continue
        foundAny = true
        for (const folder of listed) {
          const key = keyOf(folder)
          if (seen.has(key)) continue
          seen.add(key)
          folders.push(folder)
        }
      }
      if (!foundAny) return false

      const pending: Pending[] = []
      await Promise.all(
        folders.map(async (folder) => {
          const file = p.join(folder, META)
          let info
          try {
            info = await stat(file, { bigint: true })
          } catch (error) {
            if (!isMissing(error)) {
              context.log('warn', `Could not check ${file}: ${(error as Error).message}`)
            }
            return
          }
          if (!info.isFile()) return
          const size = Number(info.size)
          if (size > MAX_FILE_BYTES) {
            context.log('warn', `Skipping oversized Mistral Vibe session file ${file}`)
            return
          }
          const cursorId = cursorIdOf(agentId, file)
          const rawCursor = context.cursor(cursorId)
          const cursor = rawCursor && rawCursor.agentId === agentId ? rawCursor : null
          if (unchanged(cursor, size, info.mtimeNs)) return
          if (failed.waits(file, info)) return
          pending.push({ file, folder, cursorId, cursor, size, mtimeNs: info.mtimeNs })
        }),
      )

      context.plan(
        pending.length,
        pending.reduce((sum, item) => sum + item.size, 0),
      )

      for (const item of pending) {
        context.signal.throwIfAborted()
        try {
          const { row, empty } = await readSession(item, agentId, platform)
          const committed = item.cursor?.state === COMMITTED
          // An empty total is written only over a row committed before, so the total stays right.
          const rows = row && (!empty || committed) ? [row] : []
          context.commit(rows, {
            id: item.cursorId,
            agentId,
            size: item.size,
            mtimeNs: item.mtimeNs,
            offset: item.size,
            tail: null,
            state: row && !empty ? COMMITTED : null,
          })
        } catch (error) {
          if (context.signal.aborted) throw error
          await failed.add(item.file, error)
          context.log('warn', `Could not read ${item.file}: ${(error as Error).message}`)
        }
        context.done(item.size)
      }

      return true
    },
  }
}

export const mistralVibeReader: LogReader = createMistralVibeReader()
