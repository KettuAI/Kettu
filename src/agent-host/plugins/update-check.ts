// Eligibility and cheap upstream change probes for installed plugin update checks.

import type { CommunityListing } from '@shared/market-community'
import { branchHead, githubSource } from '../marketplace/tarball'
import { HostError } from '../errors'
import { t } from '../i18n'
import { gitPackage, readGit, type Fetched } from './repository'
import type { PluginsDeps } from './service'
import type { PluginRecord } from './store'

/** Commits elsewhere in a monorepo don't change the plugin's tree. */
export function sameGitTree(a: string | null, b: string | null): boolean {
  const tree = a?.split(':')[1]
  return !!tree && tree === b?.split(':')[1]
}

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

/** Fetch without holding the mutation queue; recheck the user's choice inside it. */
export async function reviewedGitUpdate(record: PluginRecord, revision: string, deps: PluginsDeps) {
  if (record.source.kind !== 'git') return
  const { dir, source } = record
  const local = !!record.held?.local
  const check = (current: PluginRecord) => {
    const pending = current.held ?? current.availableUpdate
    if (!pending) throw new HostError('conflict', t('plugins.noUpdate'))
    if (
      current !== record ||
      current.dir !== dir ||
      pending.revision !== revision ||
      !!current.held?.local !== local
    )
      throw new HostError('conflict', t('plugins.gitChanged'))
  }
  check(record)
  const fetched = local ? undefined : await gitPackage(source, deps.appVersion, deps.exec)
  return (current: PluginRecord) => {
    check(current)
    return fetched
  }
}

// Remember a checked monorepo commit without changing the installed or rollback revisions.
const checkedTrees = new WeakMap<PluginRecord, string>()

/** Probe outside the mutation queue. Discard a slow response after uninstall or a newer decision. */
export async function checkGitUpdates(
  records: PluginRecord[],
  deps: PluginsDeps,
  queued: (run: () => Promise<void>) => Promise<void>,
  current: (record: PluginRecord) => boolean,
  update: (record: PluginRecord, fetched: Fetched) => Promise<void>,
  failed: (record: PluginRecord, error: unknown) => void,
  save: () => void,
) {
  for (const record of records) {
    const { source, dir, held, availableUpdate, declined } = record
    if (source.kind !== 'git' || held?.local || !current(record)) continue
    const last = checkedTrees.get(record)
    const unchanged = last && sameGitTree(last, record.revision) ? last : record.revision
    const known = held?.revision ?? availableUpdate?.revision ?? declined ?? unchanged
    const result = await readGit(source, deps.appVersion, deps.exec, known).then(
      (fetched) => ({ fetched }),
      (error: unknown) => ({ error }),
    )
    await queued(async () => {
      if (
        !current(record) ||
        checkedTrees.get(record) !== last ||
        record.dir !== dir ||
        record.held !== held ||
        record.availableUpdate !== availableUpdate ||
        record.declined !== declined
      )
        return
      const { updateError, skippedUpdate, accessDigests } = record
      try {
        if ('error' in result) throw result.error
        if (result.fetched) {
          await update(record, result.fetched)
          if (sameGitTree(result.fetched.revision, record.revision))
            checkedTrees.set(record, result.fetched.revision)
        }
        record.updateError = null
      } catch (error) {
        failed(record, error)
      }
      if (
        record.updateError !== updateError ||
        record.held !== held ||
        record.availableUpdate !== availableUpdate ||
        record.skippedUpdate !== skippedUpdate ||
        record.accessDigests !== accessDigests
      )
        save()
    })
  }
}
