import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MarketInspectGithubResult, MarketInspectLocalResult } from '@shared/market-inspect'
import type { CatalogSkill, MarketSkill } from '@shared/marketplace'
import { BotToolsAddDialog } from '@renderer/features/bots/bot-tools-add-dialog'
import { SmartAddDialog } from '@renderer/features/marketplace/add-dialogs'
import { PluginInstallHost } from '@renderer/features/marketplace/plugin-install-host'
import {
  buildSearchBuckets,
  searchFailedEmpty,
  type DiscoverSources,
} from '@renderer/features/marketplace/discover-model'
import { matchesText, skillMatches } from '@renderer/features/marketplace/model'
import { SearchFailed } from '@renderer/features/marketplace/search-empty'
import { useInstalledSearchMatches } from '@renderer/features/marketplace/search-installed-hooks'
import { applyLanguage } from '@renderer/lib/i18n'
import type { HostRequest } from '@renderer/lib/host'
import { HostScopeContext, LOCAL_SCOPE, type HostScope } from '@renderer/stores/host-scope'
import { communityScopeKey, createMarketplaceStore } from '@renderer/stores/marketplace'
import { useSettingsStore } from '@renderer/stores/settings'
import { seedStores, settle } from './fixtures'

afterEach(() => cleanup())

function makeScope(
  request: HostRequest,
  overrides: {
    chooseExtensionFile?: () => Promise<string | null>
    openProject?: () => Promise<string | null>
    marketplaceStore?: ReturnType<typeof createMarketplaceStore>
  } = {},
): HostScope {
  const baseDialogs = LOCAL_SCOPE.api.dialogs
  return {
    ...LOCAL_SCOPE,
    request,
    api: {
      ...LOCAL_SCOPE.api,
      dialogs: {
        ...baseDialogs,
        chooseExtensionFile: overrides.chooseExtensionFile ?? (() => Promise.resolve(null)),
        openProject: overrides.openProject ?? (() => Promise.resolve(null)),
      },
    },
    ...(overrides.marketplaceStore ? { useMarketplaceStore: overrides.marketplaceStore } : {}),
  }
}

function githubResult(owner: string, repo: string, name: string): MarketInspectGithubResult {
  const canonicalUrl = `https://github.com/${owner}/${repo}`
  return {
    owner,
    repo,
    ref: 'main',
    commit: '1234567890abcdef1234567890abcdef12345678',
    rootPath: '',
    canonicalUrl,
    items: [
      {
        key: `skill:${name}`,
        kind: 'skill',
        name,
        slug: name,
        version: null,
        description: `Skill from ${owner}/${repo}`,
        subpath: `skills/${name}`,
        githubUrl: `${canonicalUrl}/tree/main/skills/${name}`,
        valid: true,
      },
    ],
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

it('previews Git plugins only after an explicit HTTPS or SSH request', async () => {
  await applyLanguage('en')
  seedStores()
  const request = vi.fn(async () => {
    throw new Error('Offline')
  })
  const close = vi.fn()
  render(
    <HostScopeContext.Provider value={makeScope(request)}>
      <PluginInstallHost />
      <SmartAddDialog
        open
        onOpenChange={close}
        onInstallGithubItems={vi.fn()}
        onInstallLocalItems={vi.fn()}
        onOpenMcpPaste={vi.fn()}
      />
    </HostScopeContext.Provider>,
  )
  await settle()
  fireEvent.click(screen.getByText('Git plugin'))
  const url = screen.getByPlaceholderText('HTTPS or SSH clone URL')
  const preview = screen.getByRole('button', { name: 'Preview plugin' })
  fireEvent.change(url, { target: { value: 'http://forge.example.org/repo' } })
  fireEvent.click(preview)
  expect(screen.getByRole('alert').textContent).toContain('HTTPS or SSH')
  expect(close).not.toHaveBeenCalled()
  fireEvent.change(url, { target: { value: 'git@forge:team/repo.git' } })
  fireEvent.change(screen.getByLabelText(/Branch or tag/), { target: { value: 'release/v1' } })
  fireEvent.change(screen.getByLabelText(/Plugin subfolder/), { target: { value: 'tools/review' } })
  expect(request).not.toHaveBeenCalled()
  fireEvent.click(preview)
  await settle()
  expect(request).toHaveBeenCalledExactlyOnceWith('plugins.inspect', {
    source: {
      kind: 'git',
      url: 'git@forge:team/repo.git',
      ref: 'release/v1',
      path: 'tools/review',
    },
  })
  expect(close).not.toHaveBeenCalled()
  expect(screen.getByRole('alert').textContent).toContain('Offline')
  expect(screen.getByDisplayValue('git@forge:team/repo.git')).toBe(url)
  expect(screen.getByDisplayValue('release/v1')).toBeTruthy()
  expect(screen.getByDisplayValue('tools/review')).toBeTruthy()
  fireEvent.click(preview)
  await settle()
  expect(request).toHaveBeenCalledTimes(2)
})

describe('SmartAddDialog GitHub URL binding (#11429)', () => {
  it('invalidates previous scan results, selection, and errors when the URL changes or clears', async () => {
    applyLanguage('en')
    seedStores()
    const repoA = githubResult('acme', 'repo-a', 'skill-a')
    const repoB = githubResult('acme', 'repo-b', 'skill-b')
    const onInstallGithubItems = vi.fn()
    const request = vi.fn(async (method: string, params: { url?: string }) => {
      if (method === 'market.inspectGithub') {
        if (params.url === 'acme/repo-a') return repoA
        if (params.url === 'acme/repo-b') return repoB
        throw new Error('Repo not found')
      }
      return undefined
    }) as unknown as HostRequest

    render(
      <HostScopeContext.Provider value={makeScope(request)}>
        <SmartAddDialog
          open
          initialTab="github"
          onOpenChange={() => {}}
          onInstallGithubItems={onInstallGithubItems}
          onInstallLocalItems={() => {}}
          onOpenMcpPaste={() => {}}
        />
      </HostScopeContext.Provider>,
    )
    await settle()

    const input = screen.getByPlaceholderText(/owner\/repo/i) as HTMLInputElement
    const scanButton = screen.getByRole('button', { name: 'Look' })

    fireEvent.change(input, { target: { value: 'acme/repo-a' } })
    fireEvent.click(scanButton)
    await settle()

    expect(screen.getByText('skill-a')).toBeTruthy()
    const continueBtn = screen.getByRole('button', { name: /^install/i })
    expect((continueBtn as HTMLButtonElement).disabled).toBe(false)

    // Editing to repo B without looking again clears old results and leaves nothing to install.
    fireEvent.change(input, { target: { value: 'acme/repo-b' } })
    expect(screen.queryByText('skill-a')).toBeNull()
    expect(screen.queryByRole('button', { name: /^install/i })).toBeNull()

    // Scanning an unknown repo shows an error, which clears immediately when the URL is cleared.
    fireEvent.change(input, { target: { value: 'acme/missing' } })
    fireEvent.click(screen.getByRole('button', { name: 'Look' }))
    await settle()
    expect(screen.getByRole('alert').textContent).toContain('Repo not found')
    fireEvent.change(input, { target: { value: '' } })
    expect(screen.queryByRole('alert')).toBeNull()

    // Re-scanning repo B allows submitting only repo B.
    fireEvent.change(input, { target: { value: 'acme/repo-b' } })
    fireEvent.click(screen.getByRole('button', { name: 'Look' }))
    await settle()
    expect(screen.getByText('skill-b')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /^install/i }))
    expect(onInstallGithubItems).toHaveBeenCalledTimes(1)
    expect(onInstallGithubItems).toHaveBeenCalledWith(repoB.items, repoB.canonicalUrl)
  })

  it('ignores late rejections and preserves multi-select submission when URL is unchanged', async () => {
    applyLanguage('en')
    seedStores()
    const scanA = deferred<MarketInspectGithubResult>()
    const subpathUrl = 'https://github.com/acme/kit/tree/main/skills'
    const multi: MarketInspectGithubResult = {
      owner: 'acme',
      repo: 'kit',
      ref: 'main',
      commit: 'abcdef1234567890abcdef1234567890abcdef12',
      rootPath: 'skills',
      canonicalUrl: subpathUrl,
      items: [
        {
          key: 'skill:alpha',
          kind: 'skill',
          name: 'alpha',
          slug: 'alpha',
          version: null,
          description: 'Alpha skill',
          subpath: 'skills/alpha',
          githubUrl: `${subpathUrl}/alpha`,
          valid: true,
        },
        {
          key: 'skill:beta',
          kind: 'skill',
          name: 'beta',
          slug: 'beta',
          version: null,
          description: 'Beta skill',
          subpath: 'skills/beta',
          githubUrl: `${subpathUrl}/beta`,
          valid: true,
        },
      ],
    }
    const onInstallGithubItems = vi.fn()
    const request = vi.fn((method: string, params: { url?: string }) => {
      if (method === 'market.inspectGithub') {
        if (params.url === 'acme/repo-a') return scanA.promise
        if (params.url === subpathUrl) return Promise.resolve(multi)
      }
      return Promise.resolve(undefined)
    }) as unknown as HostRequest

    render(
      <HostScopeContext.Provider value={makeScope(request)}>
        <SmartAddDialog
          open
          initialTab="github"
          onOpenChange={() => {}}
          onInstallGithubItems={onInstallGithubItems}
          onInstallLocalItems={() => {}}
          onOpenMcpPaste={() => {}}
        />
      </HostScopeContext.Provider>,
    )
    await settle()

    const input = screen.getByPlaceholderText(/owner\/repo/i) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'acme/repo-a' } })
    fireEvent.click(screen.getByRole('button', { name: 'Look' }))

    // Change to subpath URL while A is in flight, then reject A — stale error must not show.
    fireEvent.change(input, { target: { value: subpathUrl } })
    await act(async () => {
      scanA.reject(new Error('Network timeout on A'))
      await Promise.resolve()
    })
    expect(screen.queryByRole('alert')).toBeNull()

    // Scan subpath URL, toggle Select all, and submit both items.
    fireEvent.click(screen.getByRole('button', { name: 'Look' }))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: /select all/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Install 2' }))
    expect(onInstallGithubItems).toHaveBeenCalledTimes(1)
    expect(onInstallGithubItems).toHaveBeenCalledWith(multi.items, subpathUrl)
  })

  it('ignores late responses from an earlier GitHub scan after the input changes', async () => {
    applyLanguage('en')
    seedStores()
    const scanA = deferred<MarketInspectGithubResult>()
    const scanB = deferred<MarketInspectGithubResult>()
    const repoA = githubResult('acme', 'repo-a', 'skill-a')
    const repoB = githubResult('acme', 'repo-b', 'skill-b')
    const onInstallGithubItems = vi.fn()
    const request = vi.fn((method: string, params: { url?: string }) => {
      if (method === 'market.inspectGithub') {
        if (params.url === 'acme/repo-a') return scanA.promise
        if (params.url === 'acme/repo-b') return scanB.promise
      }
      return Promise.resolve(undefined)
    }) as unknown as HostRequest

    render(
      <HostScopeContext.Provider value={makeScope(request)}>
        <SmartAddDialog
          open
          initialTab="github"
          onOpenChange={() => {}}
          onInstallGithubItems={onInstallGithubItems}
          onInstallLocalItems={() => {}}
          onOpenMcpPaste={() => {}}
        />
      </HostScopeContext.Provider>,
    )
    await settle()

    const input = screen.getByPlaceholderText(/owner\/repo/i) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'acme/repo-a' } })
    fireEvent.click(screen.getByRole('button', { name: 'Look' }))

    // Edit to repo B while repo A is still scanning.
    fireEvent.change(input, { target: { value: 'acme/repo-b' } })
    const scanButton = screen.getByRole('button', { name: 'Look' }) as HTMLButtonElement
    expect(scanButton.disabled).toBe(false)

    // Start scanning repo B, then resolve stale scan A first.
    fireEvent.click(scanButton)
    await act(async () => {
      scanA.resolve(repoA)
      await Promise.resolve()
    })
    expect(screen.queryByText('skill-a')).toBeNull()

    // Now resolve scan B: only B appears and submits.
    await act(async () => {
      scanB.resolve(repoB)
      await Promise.resolve()
    })
    expect(screen.getByText('skill-b')).toBeTruthy()
    expect(screen.queryByText('skill-a')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /^install/i }))
    expect(onInstallGithubItems).toHaveBeenCalledTimes(1)
    expect(onInstallGithubItems).toHaveBeenCalledWith(repoB.items, repoB.canonicalUrl)
  })
})

describe('SmartAddDialog local file errors and cancel (#11364)', () => {
  it('shows readable errors inside the dialog and treats picker cancellation as non-error', async () => {
    applyLanguage('en')
    seedStores()
    let nextPick: () => Promise<string | null> = () => Promise.resolve(null)
    const request = vi.fn(async (method: string): Promise<MarketInspectLocalResult | undefined> => {
      if (method === 'market.inspectLocal') {
        return {
          path: '/tmp/broken.json',
          isFile: true,
          items: [],
          problem: 'Could not parse broken.json as JSON (line 1).',
        }
      }
      return undefined
    }) as unknown as HostRequest

    render(
      <HostScopeContext.Provider
        value={makeScope(request, {
          chooseExtensionFile: () => nextPick(),
        })}
      >
        <SmartAddDialog
          open
          initialTab="local"
          onOpenChange={() => {}}
          onInstallGithubItems={() => {}}
          onInstallLocalItems={() => {}}
          onOpenMcpPaste={() => {}}
        />
      </HostScopeContext.Provider>,
    )
    await settle()

    const chooseFileBtn = screen.getByRole('button', { name: 'Choose' })

    // Cancelling the file picker shows no error.
    nextPick = () => Promise.resolve(null)
    fireEvent.click(chooseFileBtn)
    await settle()
    expect(screen.queryByRole('alert')).toBeNull()

    // Selecting an invalid JSON file surfaces a readable alert inside the Add dialog.
    nextPick = () => Promise.resolve('/tmp/broken.json')
    fireEvent.click(chooseFileBtn)
    await settle()
    expect(screen.getByRole('alert').textContent).toContain('JSON')

    // Picker rejection is also caught and shown inside the Add dialog.
    nextPick = () => Promise.reject(new Error('File picker unavailable'))
    fireEvent.click(chooseFileBtn)
    await settle()
    expect(screen.getByRole('alert').textContent).toContain('File picker unavailable')
  })
})

describe('Marketplace category search Retry (#11472)', () => {
  it('retries the failed category scope instead of only reloading All', async () => {
    applyLanguage('en')
    seedStores()

    let failTheme = true
    const calls: Record<string, unknown>[] = []
    const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'market.community') {
        calls.push(params)
        if (params.kind === 'theme' && failTheme) {
          return {
            signedIn: true,
            items: [],
            yours: [],
            next: null,
            total: 0,
            error: 'timeout',
          }
        }
        return {
          signedIn: true,
          items: [],
          yours: [],
          next: null,
          total: 0,
          error: null,
        }
      }
      return undefined
    }) as unknown as HostRequest

    const store = createMarketplaceStore(request, vi.fn().mockResolvedValue({}))
    await Promise.all([
      store.getState().loadCommunity({ q: 'zebra-no-results' }),
      store.getState().loadCommunity({ kind: 'theme', q: 'zebra-no-results' }),
    ])
    calls.length = 0

    const build = () => {
      const state = store.getState()
      const src: DiscoverSources = {
        catalog: null,
        catalogPending: false,
        skills: null,
        skillsPending: false,
        workflows: [],
        workflowsPending: false,
        nativePlugins: [],
        search: state.search,
        communityPages: state.communityPages,
      }
      return buildSearchBuckets(src, 'zebra-no-results', null, 'en', 'themes')
    }

    const failedBuckets = build()
    expect(searchFailedEmpty(failedBuckets, 0)).toBe(true)
    expect(failedBuckets.communityError).toBe('timeout')

    failTheme = false
    render(
      <HostScopeContext.Provider value={makeScope(request, { marketplaceStore: store })}>
        <SearchFailed query="zebra-no-results" buckets={failedBuckets} />
      </HostScopeContext.Provider>,
    )

    fireEvent.click(screen.getByRole('button', { name: /retry/i }))
    await settle()

    expect(calls).toEqual([{ kind: 'theme', q: 'zebra-no-results', refresh: true, textOnly: true }])
    const after = build()
    expect(after.communityError).toBeNull()
    expect(searchFailedEmpty(after, 0)).toBe(false)
    expect(
      store.getState().communityPages[communityScopeKey({ kind: 'theme', q: 'zebra-no-results' })]
        ?.error,
    ).toBeNull()
  })

  it('retries both scopes when both All and the category scope failed', async () => {
    applyLanguage('en')
    seedStores()

    let failAll = true
    let failTheme = true
    const calls: Record<string, unknown>[] = []
    const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'market.community') {
        calls.push(params)
        const shouldFail = params.kind === 'theme' ? failTheme : failAll
        return {
          signedIn: true,
          items: [],
          yours: [],
          next: null,
          total: 0,
          error: shouldFail ? 'timeout' : null,
        }
      }
      return undefined
    }) as unknown as HostRequest

    const store = createMarketplaceStore(request, vi.fn().mockResolvedValue({}))
    await Promise.all([
      store.getState().loadCommunity({ q: 'zebra-no-results' }),
      store.getState().loadCommunity({ kind: 'theme', q: 'zebra-no-results' }),
    ])
    calls.length = 0

    const build = () => {
      const state = store.getState()
      const src: DiscoverSources = {
        catalog: null,
        catalogPending: false,
        skills: null,
        skillsPending: false,
        workflows: [],
        workflowsPending: false,
        nativePlugins: [],
        search: state.search,
        communityPages: state.communityPages,
      }
      return buildSearchBuckets(src, 'zebra-no-results', null, 'en', 'themes')
    }

    const failedBuckets = build()
    expect(searchFailedEmpty(failedBuckets, 0)).toBe(true)

    failAll = false
    failTheme = false
    render(
      <HostScopeContext.Provider value={makeScope(request, { marketplaceStore: store })}>
        <SearchFailed query="zebra-no-results" buckets={failedBuckets} />
      </HostScopeContext.Provider>,
    )

    fireEvent.click(screen.getByRole('button', { name: /retry/i }))
    await settle()

    expect(calls).toEqual([
      { kind: 'theme', q: 'zebra-no-results', refresh: true, textOnly: true },
      { q: 'zebra-no-results', refresh: true, textOnly: true },
    ])
    const after = build()
    expect(after.communityError).toBeNull()
    expect(searchFailedEmpty(after, 0)).toBe(false)
  })
})

describe('Marketplace skill search by displayed title and multi-word query (#11080)', () => {
  const canvasSkill: CatalogSkill = {
    id: 'anthropics/skills:canvas-design',
    name: 'canvas-design',
    description: 'Create visual posters and artwork.',
    publisher: 'Anthropic',
    official: true,
    repository: 'https://github.com/anthropics/skills',
    path: 'skills/canvas-design',
    version: 'abc1234',
    license: 'MIT',
    allowedTools: [],
  }

  const nextjsSkill: CatalogSkill = {
    ...canvasSkill,
    id: 'example/skills:nextjs-patterns',
    name: 'nextjs-patterns',
    description: 'Routing and server components.',
    publisher: 'Example',
  }

  const installedSkill: MarketSkill = {
    id: 'anthropics/skills:canvas-design',
    name: 'canvas-design',
    description: 'Create visual posters and artwork.',
    source: 'catalog',
    origin: 'anthropics/skills',
    version: 'abc1234',
    on: true,
    agents: 'all',
  }

  it('matches catalog and installed skills by displayed card title, raw slug, and multi-word queries', () => {
    expect(skillMatches(canvasSkill, 'canvas design')).toBe(true)
    expect(skillMatches(canvasSkill, 'Canvas Design')).toBe(true)
    expect(skillMatches(canvasSkill, 'canvas-design')).toBe(true)
    expect(skillMatches(canvasSkill, 'design canvas')).toBe(true)
    expect(skillMatches(canvasSkill, 'anthropic canvas')).toBe(true)
    expect(skillMatches(nextjsSkill, 'next.js patterns')).toBe(true)
    expect(skillMatches(nextjsSkill, 'nextjs-patterns')).toBe(true)
    expect(skillMatches(installedSkill, 'canvas design')).toBe(true)
    expect(skillMatches(installedSkill, 'canvas-design')).toBe(true)
    expect(matchesText(['Canvas design', 'Anthropic'], 'anthropic   canvas')).toBe(true)
    expect(matchesText(['Canvas design', 'Anthropic'], 'canvas missing')).toBe(false)
  })

  it('finds hyphenated catalog skills in buildSearchBuckets by spaced display title', () => {
    const src: DiscoverSources = {
      catalog: null,
      catalogPending: false,
      skills: { catalog: [canvasSkill, nextjsSkill], own: [], error: null },
      skillsPending: false,
      workflows: [],
      workflowsPending: false,
      nativePlugins: [],
      search: null,
      communityPages: {},
    }

    const bySpacedTitle = buildSearchBuckets(src, 'canvas design', null, 'en')
    expect(bySpacedTitle.byKind.skills.map((entry) => entry.title)).toEqual(['Canvas design'])

    const byDisplayNameSpecial = buildSearchBuckets(src, 'next.js patterns', null, 'en')
    expect(byDisplayNameSpecial.byKind.skills.map((entry) => entry.title)).toEqual([
      'Next.js patterns',
    ])

    const byRawSlug = buildSearchBuckets(src, 'canvas-design', null, 'en')
    expect(byRawSlug.byKind.skills.map((entry) => entry.title)).toEqual(['Canvas design'])
  })

  it('matches installed skills by displayed title and raw slug in Marketplace and Bot Add dialog', async () => {
    applyLanguage('en')
    seedStores()
    useSettingsStore.setState((s) => ({
      settings: {
        ...s.settings,
        marketplace: {
          ...s.settings.marketplace,
          skills: [installedSkill],
        },
      },
    }))

    function InstalledProbe({ query }: { query: string }) {
      const matches = useInstalledSearchMatches(query)
      return <div data-testid="installed-names">{matches.items.map((i) => i.name).join(',')}</div>
    }

    const view = render(<InstalledProbe query="canvas design" />)
    expect(screen.getByTestId('installed-names').textContent).toBe('Canvas design')
    view.rerender(<InstalledProbe query="canvas-design" />)
    expect(screen.getByTestId('installed-names').textContent).toBe('Canvas design')
    view.rerender(<InstalledProbe query="design canvas" />)
    expect(screen.getByTestId('installed-names').textContent).toBe('Canvas design')
    view.unmount()

    const request = vi.fn(async () => undefined) as unknown as HostRequest
    const store = createMarketplaceStore(request, vi.fn().mockResolvedValue({}))
    store.setState({
      skills: { catalog: [nextjsSkill], own: [], error: null },
      catalog: { sections: [], fetchedAt: 1, error: null },
    })

    const bot = {
      id: 'bot-1',
      name: 'Helper',
      agentId: 'claude-code' as const,
      model: null,
      effort: null,
      serviceTier: null,
      instructions: '',
      workspace: '/tmp/bot',
      grants: [],
      ownTools: [],
      installedTools: false as const,
      createdAt: 1,
      updatedAt: 1,
    } as unknown as Parameters<typeof BotToolsAddDialog>[0]['bot']

    const botView = render(
      <HostScopeContext.Provider value={makeScope(request, { marketplaceStore: store })}>
        <BotToolsAddDialog bot={bot} initialQuery="canvas-design" onClose={() => {}} />
      </HostScopeContext.Provider>,
    )
    await settle()
    expect(screen.getByText('Canvas design')).toBeTruthy()
    botView.unmount()

    render(
      <HostScopeContext.Provider value={makeScope(request, { marketplaceStore: store })}>
        <BotToolsAddDialog bot={bot} initialQuery="next.js patterns" onClose={() => {}} />
      </HostScopeContext.Provider>,
    )
    await settle()
    expect(screen.getByText('Next.js patterns')).toBeTruthy()
  })
})
