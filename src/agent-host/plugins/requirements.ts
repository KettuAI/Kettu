// What names each installed plugin to another one, and the plugins a package needs: which are
// here, and what would be installed for the ones that are not.

import {
  parsePluginAddress,
  pluginAddress,
  type PluginAddressParts,
  type PluginRequirement,
} from '@shared/plugin-names'
import type { PluginPlan, PluginRequiredPlan, PluginSource } from '@shared/plugins'
import type { CommunityDirectory } from '@shared/market-community'
import { githubOriginUrl, githubSource } from '../marketplace/tarball'
import type { PluginRecord } from './store'

/** The most plugins one install may bring with it, those of its requirements included. */
const MAX_REQUIRED = 8
/** How many pages of a publisher's listings are looked through for a name. */
const MAX_PAGES = 5

type Named = Pick<PluginRecord, 'source' | 'origin'> & { contents: { name: string } }

/** What other plugins call a plugin by; null for a listing whose publisher is not known. */
export function addressOf({ source, origin, contents }: Named): string | null {
  if (source.kind === 'git') return null
  if (source.kind === 'local') return pluginAddress({ kind: 'local', name: contents.name })
  if (source.kind === 'kettu') {
    const parts = parsePluginAddress(origin)
    return parts?.kind === 'kettu' ? pluginAddress(parts) : null
  }
  const github = githubSource(source.url)
  const parts = github && parsePluginAddress(pluginAddress({ kind: 'github', ...github }))
  return parts ? pluginAddress(parts) : null
}

/** The installed plugin of a name; of two folders with one name, the one added first. */
export function pluginNamed<T extends Named & { installedAt: number }>(
  records: readonly T[],
  name: string,
): T | null {
  return (
    records
      .filter((record) => addressOf(record) === name)
      .sort((a, b) => a.installedAt - b.installedAt)[0] ?? null
  )
}

function requirement(name: string, found: PluginRecord | null): PluginRequirement {
  return {
    plugin: name,
    state: found ? (found.enabled ? 'installed' : 'off') : 'missing',
    title: found?.contents.title ?? null,
    pluginId: found?.id ?? null,
  }
}

/** The plugins an installed one needs, as they stand. */
export function requirementsOf(
  record: PluginRecord,
  records: readonly PluginRecord[],
): PluginRequirement[] {
  return (record.contents.requires ?? []).map((name) =>
    requirement(name, pluginNamed(records, name)),
  )
}

/** The id of the listing a publisher has under a name; null when there is none. */
export async function findListing(
  directory: (query: {
    kind: 'agent-plugin'
    publisher: string
    cursor?: string
  }) => Promise<CommunityDirectory>,
  publisher: string,
  name: string,
): Promise<string | null> {
  let cursor: string | undefined
  for (let page = 0; page < MAX_PAGES; page++) {
    const found = await directory({
      kind: 'agent-plugin',
      publisher,
      ...(cursor === undefined ? {} : { cursor }),
    })
    const listing = [...found.items, ...found.yours].find(
      (item) => item.kind === 'agent-plugin' && item.handle === publisher && item.slug === name,
    )
    if (listing) return listing.id
    if (found.next === null) return null
    cursor = found.next
  }
  return null
}

export interface RequirementReader {
  records: readonly PluginRecord[]
  /** The id of a Marketplace listing by its publisher and name. */
  listing(publisher: string, name: string): Promise<string | null>
  /** Reads a package that would be installed, and holds it. */
  read(source: PluginSource): Promise<PluginPlan>
  failed(name: string, error: Error): void
}

async function sourceOf(
  parts: PluginAddressParts,
  reader: RequirementReader,
): Promise<PluginSource | null> {
  if (parts.kind === 'kettu') {
    const id = await reader.listing(parts.publisher, parts.name)
    return id === null ? null : { kind: 'kettu', id }
  }
  // A folder is on one computer: nothing says where to get it.
  if (parts.kind === 'local') return null
  return {
    kind: 'github',
    url: githubOriginUrl({ owner: parts.owner, repo: parts.repo, ref: null, path: parts.path }),
  }
}

/**
 * Every plugin a package needs, those its requirements need too, each once and after the one that
 * needs it, with what would be installed for the ones that are missing.
 */
export async function requiredPlans(
  own: string | null,
  requires: readonly string[],
  reader: RequirementReader,
): Promise<PluginRequiredPlan[]> {
  const out: PluginRequiredPlan[] = []
  const seen = new Set<string | null>([own])
  const waiting = [...requires]
  for (let name = waiting.shift(); name !== undefined; name = waiting.shift()) {
    if (seen.has(name)) continue
    seen.add(name)
    const found = pluginNamed(reader.records, name)
    if (found) {
      out.push({ ...requirement(name, found), plan: null })
      // One that is here may have been installed without those it needs.
      waiting.push(...(found.contents.requires ?? []))
      continue
    }
    let plan: PluginPlan | null = null
    try {
      const parts = parsePluginAddress(name)
      const source =
        parts && out.filter((item) => item.plan).length < MAX_REQUIRED
          ? await sourceOf(parts, reader)
          : null
      plan = source && (await reader.read(source))
    } catch (error) {
      reader.failed(name, error as Error)
    }
    out.push({
      plugin: name,
      state: plan ? 'missing' : 'unavailable',
      title: plan?.contents.title ?? null,
      pluginId: null,
      plan,
    })
    waiting.push(...(plan?.contents.requires ?? []))
  }
  return out
}
