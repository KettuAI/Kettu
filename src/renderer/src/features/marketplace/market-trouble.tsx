// The one line that says a part of the Marketplace could not be read. Whatever failed, it is a
// single bar with one way to try again, so trouble never pushes the page away.

import { useState } from 'react'
import { Alert02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { mediumAgo } from '@renderer/lib/format'
import { useHostScope } from '@renderer/stores/host-scope'
import { communityScopeKey, type CommunityScope } from '@renderer/stores/marketplace'
import type { DiscoverKind, DiscoverSources } from './discover-model'
import { MarketButton } from './market-ui'
import { retryWorkflows, useWorkflows } from './workflow-actions'

interface Failure {
  line: string
  retry: () => Promise<unknown> | void
}

export function MarketTrouble({
  kind,
  home = false,
  registry = null,
  community,
  src,
}: {
  kind: DiscoverKind
  /** On Discover, which lists little of each kind, only what empties it is worth a line. */
  home?: boolean
  /** What the MCP Registry was asked for, on the page of a search. */
  registry?: string | null
  community: CommunityScope | readonly CommunityScope[]
  src: DiscoverSources
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { useMarketplaceStore } = scope
  const catalogError = useMarketplaceStore((s) => s.catalogError)
  const skillsError = useMarketplaceStore((s) => s.skillsError)
  const workflows = useWorkflows()
  const [busy, setBusy] = useState(false)
  const store = useMarketplaceStore.getState

  const failures: Failure[] = []
  const scopes = Array.isArray(community) ? community : [community]
  const failedScopes = scopes.flatMap((target) => {
    const error = src.communityPages[communityScopeKey(target)]?.error ?? null
    return error ? [{ scope: target, error }] : []
  })
  const down = failedScopes[0]?.error ?? null
  if (down) {
    failures.push({
      line: down,
      retry: () =>
        Promise.all(failedScopes.map(({ scope: target }) => store().loadCommunity(target, true))),
    })
  }

  if (!home && (kind === 'all' || kind === 'skills')) {
    const { skills } = src
    if ((skillsError && !skills) || (skills?.error && !skills.repositories)) {
      failures.push({
        line: t('notes.skills', { error: skillsError ?? skills?.error }),
        retry: () => store().loadSkills(true),
      })
    }
    const failed = (skills?.repositories ?? []).filter((r) => r.error !== null)
    const [first] = failed
    if (first) {
      failures.push({
        line:
          failed.length > 1
            ? t('notes.skillRepositories', { count: failed.length, error: first.error })
            : t(first.read ? 'notes.skillRepositoryStale' : 'notes.skillRepository', {
                repository: first.id,
                error: first.error,
              }),
        retry: () => Promise.all(failed.map((r) => store().loadSkillRepository(r.id, true))),
      })
    }
  }
  if (!home && (kind === 'all' || kind === 'mcp') && (catalogError || src.catalog?.error)) {
    const at = src.catalog?.fetchedAt ?? null
    failures.push({
      line: !src.catalog?.sections.length
        ? t('notes.catalog', { error: catalogError ?? src.catalog?.error })
        : at === null
          ? t('catalog.stale')
          : t('catalog.staleSince', { ago: mediumAgo(at) }),
      retry: () => store().loadCatalog(true),
    })
  }
  if (
    !home &&
    (kind === 'all' || kind === 'workflow') &&
    workflows.error &&
    workflows.entries.length === 0
  ) {
    failures.push({
      line: t('workflow.readFailed', { error: workflows.error }),
      retry: () => retryWorkflows(scope),
    })
  }
  const search = registry !== null && src.search?.query === registry ? src.search : null
  const searchError = search?.error ?? search?.result?.error ?? null
  if (registry !== null && searchError) {
    failures.push({
      line: t('notes.search', { error: searchError }),
      retry: () => store().find(registry),
    })
  }

  const [first] = failures
  if (!first) return null
  const retry = () => {
    setBusy(true)
    void Promise.allSettled(failures.map((failure) => failure.retry())).finally(() =>
      setBusy(false),
    )
  }
  return (
    <div
      className="k-alert mkt-alert"
      data-tone="amber"
      role="status"
      title={failures.map((failure) => failure.line).join('\n')}
    >
      <Icon icon={Alert02Icon} size={16} />
      <div className="k-alert__body">
        <b>{t(down ? 'market.failed.title' : 'market.failed.some')}</b>
        <small>{down ? t('market.failed.line') : first.line}</small>
      </div>
      <MarketButton busy={busy} onClick={retry}>
        {t('market.failed.retry')}
      </MarketButton>
    </div>
  )
}
