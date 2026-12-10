// Canonicalization and cross-instance deduplication for local usage log folders.

import { realpath as fsRealpath } from 'node:fs/promises'
import path from 'node:path'
import { harnessOf } from '@shared/agents'
import type { Platform } from '@shared/platform'
import type { AgentId, HarnessId } from '@shared/thread'
import { pathKey } from '../paths'

export type RealpathFn = (value: string) => Promise<string>

function pathApi(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

/**
 * Resolves symlinks on the deepest existing ancestor of `resolved`, then re-joins any missing
 * trailing segments so a symlinked config folder matches even before its logs subfolder exists.
 */
async function resolveExistingAncestor(
  resolved: string,
  p: path.PlatformPath,
  resolveRealpath: RealpathFn,
): Promise<string> {
  const tail: string[] = []
  let current = resolved
  for (;;) {
    try {
      const real = await resolveRealpath(current)
      return tail.length === 0 ? real : p.join(real, ...tail.reverse())
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return resolved
      const parent = p.dirname(current)
      if (parent === current) return resolved
      tail.push(p.basename(current))
      current = parent
    }
  }
}

/**
 * Normalizes a log folder path for cross-instance comparison: resolves relative paths against
 * `home`, follows symlinks on the deepest existing ancestor, and applies platform case rules.
 */
export async function canonicalLocationKey(
  rawPath: string,
  home: string,
  platform: Platform,
  resolveRealpath?: RealpathFn,
): Promise<string> {
  const p = pathApi(platform)
  const resolved = p.resolve(home, rawPath.trim())
  const useRealpath = resolveRealpath ?? (platform === process.platform ? fsRealpath : undefined)
  const canonical = useRealpath ? await resolveExistingAncestor(resolved, p, useRealpath) : resolved
  return pathKey(canonical, platform)
}

export interface ReaderLocationInput {
  agentId: AgentId
  locations: readonly string[]
}

export interface DedupeResult {
  /** Maps a deduplicated instance to the earlier instance of the same harness that owns its logs. */
  sharedWith: Map<AgentId, AgentId>
  /** Canonical location keys computed for each instance. */
  canonicalKeys: Map<AgentId, string[]>
}

/**
 * Deduplicates log locations across instances of the same harness in priority order (default
 * instance first, then added instances in settings order). An instance whose log folders are all
 * already claimed by an earlier instance of the same harness is marked `sharedWith` that owner.
 */
export async function deduplicateReaderLocations(
  entries: readonly ReaderLocationInput[],
  home: string,
  platform: Platform,
  resolveRealpath?: RealpathFn,
): Promise<DedupeResult> {
  const sharedWith = new Map<AgentId, AgentId>()
  const canonicalKeys = new Map<AgentId, string[]>()
  const claimedByHarness = new Map<HarnessId, Map<string, AgentId>>()

  const resolvedKeys = await Promise.all(
    entries.map((entry) =>
      Promise.all(
        entry.locations.map((loc) => canonicalLocationKey(loc, home, platform, resolveRealpath)),
      ),
    ),
  )

  for (let i = 0; i < entries.length; i++) {
    const { agentId } = entries[i]!
    const keys = resolvedKeys[i]!
    canonicalKeys.set(agentId, keys)
    if (keys.length === 0) continue

    const harness = harnessOf(agentId)
    let claimed = claimedByHarness.get(harness)
    if (!claimed) {
      claimed = new Map<string, AgentId>()
      claimedByHarness.set(harness, claimed)
    }

    const owners = keys
      .map((key) => claimed.get(key))
      .filter((owner): owner is AgentId => owner !== undefined)
    if (owners.length === keys.length) {
      sharedWith.set(agentId, owners[0]!)
      continue
    }
    for (const key of keys) {
      if (!claimed.has(key)) claimed.set(key, agentId)
    }
  }

  return { sharedWith, canonicalKeys }
}
