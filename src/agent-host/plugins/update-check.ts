// Eligibility and cheap upstream change probes for installed plugin update checks.

import type { CommunityListing } from '@shared/market-community'
import { branchHead, githubSource } from '../marketplace/tarball'
import type { PluginRecord } from './store'

/**
 * Whether `record` should be checked in this update pass.
 * Development folders are never auto-checked, and batch passes (`only === undefined`) skip
 * disabled plugins so they neither auto-update nor trigger sidebar badges.
 */
export function shouldCheckPluginUpdate(
  record: Pick<PluginRecord, 'development' | 'enabled'>,
  only: string | undefined,
): boolean {
  if (record.development) return false
  if (only === undefined && !record.enabled) return false
  return true
}

/** Whether a plugin's upstream source may have a version other than the one in place, asked cheaply. */
export async function hasPluginSourceMoved(
  record: Pick<PluginRecord, 'source' | 'revision' | 'declined'>,
  deps: {
    listing(id: string): Promise<CommunityListing>
    fetch?: typeof globalThis.fetch
  },
): Promise<boolean> {
  const { source } = record
  if (source.kind === 'kettu') {
    const found = await deps.listing(source.id)
    if (found.state !== 'listed') return false
    return found.listing.version !== record.revision && found.listing.version !== record.declined
  }
  if (source.kind !== 'github') return false
  const github = githubSource(source.url)
  if (!github) return false
  const head = await branchHead(
    { owner: github.owner, repo: github.repo, branch: github.ref ?? 'HEAD' },
    deps.fetch,
  )
  if (head.kind !== 'commit') return true
  return head.commit !== record.revision && head.commit !== record.declined
}
