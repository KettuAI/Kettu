import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { GitStatus, MergeBlocker, MergeOptions, PullRequest } from '@shared/git'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { BranchPopover } from '@renderer/features/git/branch-popover'
import GitPane from '@renderer/features/git/pane/git-pane'
import { i18n } from '@renderer/lib/i18n'
import { setGitPaneTab, useGitStore } from '@renderer/stores/git'
import { mountGuard, seedStores, settle } from './fixtures'

const APP = '/Users/me/code/app'
const HEAD = 'a'.repeat(40)
const REMOTES = {
  github: {
    name: 'origin',
    url: 'https://github.com/me/app.git',
    github: { owner: 'me', repo: 'app' },
  },
  gitlab: {
    name: 'origin',
    url: 'https://gitlab.com/me/app.git',
    github: null,
    gitlab: {
      host: 'gitlab.com',
      webOrigin: 'https://gitlab.com',
      glabHost: 'gitlab.com',
      fullPath: 'me/app',
      namespace: 'me',
      repo: 'app',
    },
  },
} satisfies Record<string, GitStatus['remote']>
type Provider = keyof typeof REMOTES

const status = (provider: Provider, unstaged = 0): GitStatus => ({
  projectPath: APP,
  repo: { root: APP, gitDir: `${APP}/.git` },
  head: { branch: 'work', oid: HEAD, detached: false },
  upstream: { name: 'origin/work', ahead: 0, behind: 0 },
  base: null,
  changes: { staged: 0, unstaged, untracked: 0, conflicted: 0, insertions: 0, deletions: 0 },
  operation: null,
  commits: [],
  remote: REMOTES[provider],
  defaultBranch: 'main',
  push: {
    kind: 'remote',
    remote: 'origin',
    github: REMOTES[provider].github,
    branch: 'work',
    setUpstream: false,
  },
  lastFetchedAt: null,
  updatedAt: 1,
  stale: false,
})

const pullRequest = (provider: Provider, change: Partial<PullRequest> = {}): PullRequest => ({
  provider,
  url:
    provider === 'gitlab'
      ? 'https://gitlab.com/me/app/-/merge_requests/39'
      : 'https://github.com/me/app/pull/39',
  owner: 'me',
  repo: 'app',
  number: 39,
  title: 'Work',
  state: 'open',
  head: 'work',
  base: 'main',
  headOid: HEAD,
  checks: { state: 'passing', passed: 2, failed: 0, pending: 0, runs: [] },
  review: null,
  mergeable: 'clean',
  updatedAt: 1,
  author: null,
  createdAt: 1,
  mergedAt: null,
  closedAt: null,
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  ...change,
})

let blocker: MergeBlocker | null = null
let answers = true
Object.assign(window.kettu, {
  agents: {
    request: (method: string, params?: { url: string }) =>
      method === 'git.mergeOptions' && answers
        ? Promise.resolve<MergeOptions>({
            url: params!.url,
            headOid: HEAD,
            base: 'main',
            methods: ['squash'],
            defaultMethod: 'squash',
            blocker,
          })
        : new Promise(() => {}),
    onEvent: () => () => {},
    onConnection: () => () => {},
  },
})

afterEach(() => {
  cleanup()
  answers = true
})

/** Whether the progress line, the card under it and the Git pane's card each call it ready. */
async function readyIn(shown: GitStatus, pr: PullRequest) {
  seedStores()
  useGitStore.setState({ status: { [APP]: shown }, currentPr: { [APP]: pr }, merges: {} })
  setGitPaneTab('panel', 'pr')
  const guard = mountGuard()
  const none = (): void => {}
  try {
    const popover = render(
      <TooltipProvider delay={0}>
        <BranchPopover
          status={shown}
          pr={pr}
          onClose={none}
          onSwitch={none}
          onHandOff={none}
          onOpenPane={none}
        />
      </TooltipProvider>,
      guard.rootOptions,
    )
    const pane = render(
      <TooltipProvider delay={0}>
        <GitPane projectPath={APP} panel="panel" />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('merge state')
    const title = i18n.t('git:next.merge.title')
    const mergeLabel = i18n.t('git:merge.method.squash')
    const steps = popover.container.querySelector('ol')!
    return {
      line: steps.lastElementChild!.textContent.includes(i18n.t('git:journey.note.ready')),
      card: steps.nextElementSibling!.textContent.includes(title),
      pane: pane.container.textContent.includes(mergeLabel),
    }
  } finally {
    guard.restore()
  }
}

const NOWHERE = { line: false, card: false, pane: false }

describe.each(['github', 'gitlab'] as const)('a merge on %s', (provider) => {
  it('is ready everywhere when nothing blocks it', async () => {
    blocker = null
    expect(await readyIn(status(provider), pullRequest(provider))).toEqual({
      line: true,
      card: true,
      pane: true,
    })
  })

  // Only the platform's answer tells these; the pull request itself looks ready.
  it.each<MergeBlocker>([
    'queue',
    'queued',
    'permission',
    'methods',
    'behind',
    'discussions',
    'blocked',
    'unknown',
  ])('is ready nowhere when the platform answers %s', async (answer) => {
    blocker = answer
    expect(await readyIn(status(provider), pullRequest(provider))).toEqual(NOWHERE)
  })

  it('is ready nowhere with changes to commit first', async () => {
    blocker = 'queue'
    expect(await readyIn(status(provider, 1), pullRequest(provider))).toEqual(NOWHERE)
  })

  it('asks again once the pull request changed, and keeps the last answer meanwhile', async () => {
    seedStores()
    blocker = 'queue'
    const pane = (
      <TooltipProvider delay={0}>
        <GitPane projectPath={APP} panel="panel" />
      </TooltipProvider>
    )
    const show = (updatedAt: number): void =>
      useGitStore.setState({
        status: { [APP]: status(provider) },
        currentPr: { [APP]: pullRequest(provider, { updatedAt }) },
        merges: {},
      })
    show(1)
    setGitPaneTab('panel', 'pr')
    const { container } = render(pane)
    await settle()
    const says = (answer: 'queue' | 'queued'): boolean =>
      container.textContent.includes(i18n.t(`git:pane.pr.blocker.${answer}`))
    expect(says('queue')).toBe(true)

    answers = false
    act(() => show(2))
    await settle()
    expect(says('queue')).toBe(true)

    answers = true
    blocker = 'queued'
    act(() => show(3))
    await settle()
    expect(says('queued')).toBe(true)
  })

  const checks = { passed: 0, failed: 0, pending: 0, runs: [] }
  it.each<[MergeBlocker, Partial<PullRequest>]>([
    ['checksFailed', { checks: { ...checks, state: 'failing', failed: 1 } }],
    ['checksPending', { checks: { ...checks, state: 'pending', pending: 1 } }],
    ['checksUnknown', { checks: { ...checks, state: 'none', unknown: true } }],
    ['conflicts', { mergeable: 'conflicting' }],
    ['reviewRequired', { review: 'review_required', mergeable: 'blocked' }],
    ['changesRequested', { review: 'changes_requested', mergeable: 'blocked' }],
    ['draft', { state: 'draft', mergeable: 'blocked' }],
    ['behind', { mergeable: 'blocked' }],
  ])('is ready nowhere when the pull request shows %s', async (answer, change) => {
    blocker = answer
    expect(await readyIn(status(provider), pullRequest(provider, change))).toEqual(NOWHERE)
  })
})
