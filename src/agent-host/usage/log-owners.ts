// Which harness a session log belongs to where Pi and Oh My Pi, whose logs share a format, read the
// same folders. Changing the folders can pass a file from one to the other; the rows the earlier
// owner stored from it are removed here, or its usage would count twice.

import { stat } from 'node:fs/promises'
import path from 'node:path'
import { harnessOf } from '@shared/agents'
import type { AgentId } from '@shared/thread'
import type { UsageDb } from './db'
import type { FailedReads } from './failed-reads'
import { canonicalLocationKey } from './locations'
import { realpath, withLogFolders, type LogFolders } from './log-folders'
import type { LogReader, ScanContext } from './model'
import type { ScanRequest } from './protocol'
import { listsLog, logPathKey, opensWithOmpTitleSlot } from './readers/omp'

type Owner = 'pi' | 'omp'

/**
 * Removes the rows each harness stored from files on disk that now belong to the other, and returns
 * how many. A file neither lists any more, or that is gone, keeps its rows.
 */
export async function releasePeerLogs(
  store: UsageDb,
  request: Pick<ScanRequest, 'agents' | 'peerFolders' | 'home' | 'platform'>,
  readerFor: (agentId: AgentId) => LogReader | null,
  context: Pick<ScanContext, 'signal' | 'log'>,
  failed: FailedReads,
  logFolders: ReadonlyMap<AgentId, LogFolders>,
): Promise<number> {
  const { agents, peerFolders, home, platform } = request
  if (!peerFolders) return 0
  const rootsOf = async (folders: readonly string[]): Promise<string[]> => {
    const canonical = await Promise.all(
      folders.map((folder) => canonicalLocationKey(folder, home, platform)),
    )
    return [...new Set([...folders, ...canonical].map((root) => logPathKey(root, platform)))]
  }
  const roots = { pi: await rootsOf(peerFolders.pi), omp: await rootsOf(peerFolders.omp) }

  const ownerOf = async (file: string, reader: Owner): Promise<Owner | null> => {
    let paths: Set<string>
    try {
      const folder = await realpath(path.dirname(file))
      paths = new Set([file, path.join(folder, path.basename(file)), await realpath(file)])
    } catch {
      return null
    }
    const listed = (owner: Owner): boolean =>
      [...paths].some((name) => listsLog(roots[owner], logPathKey(name, platform), platform))
    const peer = reader === 'pi' ? 'omp' : 'pi'
    if (!listed(peer)) return null
    if (!listed(reader)) return peer
    return opensWithOmpTitleSlot(file) ? 'omp' : 'pi'
  }

  const passed = new Map<AgentId, string[]>()
  for (const harness of ['pi', 'omp'] as const) {
    for (const { id, agentId } of store.cursorsOf(harness)) {
      context.signal.throwIfAborted()
      // What is known of an agent's folders is current only for a scan that reads its logs.
      const folders = agents.includes(agentId) ? logFolders.get(agentId) : undefined
      const owner = await withLogFolders(folders, () => ownerOf(id, harness))
      if (owner === null || owner === harness) continue
      const files = passed.get(agentId)
      if (files) files.push(id)
      else passed.set(agentId, [id])
    }
  }

  let removed = 0
  for (const [agentId, files] of passed) {
    const reader = readerFor(agentId)
    if (!reader?.rowKeys || harnessOf(reader.agentId) !== harnessOf(agentId)) continue
    const keys = new Set<string>()
    const unread = new Set<string>()
    for (const file of files) {
      context.signal.throwIfAborted()
      const info = await stat(file, { bigint: true }).catch(() => null)
      if (info && failed.waits(file, info)) {
        unread.add(file)
        continue
      }
      try {
        for (const key of await reader.rowKeys(file, context.signal)) keys.add(key)
      } catch (error) {
        if (context.signal.aborted) throw error
        unread.add(file)
        await failed.add(file, error)
        context.log('warn', `Could not read ${file}: ${(error as Error).message}`)
      }
    }
    removed += store.releaseLogs(
      agentId,
      files.filter((file) => !unread.has(file)),
      keys,
      unread,
    )
  }
  return removed
}
