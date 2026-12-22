// What a repository needs before it can be published, read from a refusal or asked up front.

import type { GithubAccess, MarketFailure } from '@shared/market-publish'

/** Where GitHub lists the apps an account installed, for when the service names no better page. */
export const INSTALLATIONS_URL = 'https://github.com/settings/installations'

export type GithubNeed = Pick<MarketFailure, 'code' | 'installUrl' | 'listing' | 'claim'>

const NEEDS = new Set([
  'github_app_not_installed',
  'github_revoked',
  'github_not_linked',
  'github_permission',
  'source_taken',
])

/** What a refused publish needs, when it is something the publisher can do about GitHub. */
export function githubNeedOf(error: unknown): GithubNeed | null {
  const data = (error as { data?: GithubNeed } | null)?.data
  return data && NEEDS.has(data.code) ? data : null
}

/** The same, of what the service said of a repository before anything was published. */
export function githubNeedOfAccess({ state, installUrl }: GithubAccess): GithubNeed | null {
  if (state === 'install') return { code: 'github_app_not_installed', installUrl }
  if (state === 'connect') return { code: 'github_not_linked' }
  return state === 'only-you' ? { code: 'github_permission' } : null
}

export const openPage = (url: string) => window.open(url, '_blank', 'noreferrer')
