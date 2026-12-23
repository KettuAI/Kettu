import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { PublishPlan } from '@shared/agent-host'
import type { MarketPublishAsk } from '@shared/thread'
import { applyLanguage } from '@renderer/lib/i18n'
import { endPublishFlow, openPublishReview } from '@renderer/features/marketplace/publish-flow'
import { PublishReviewPage } from '@renderer/features/marketplace/publish-review'
import { LOCAL_SCOPE } from '@renderer/stores/host-scope'
import { publishedStore } from '@renderer/stores/market-published'
import { mountGuard, seedStores, settle } from './fixtures'

afterEach(() => cleanup())

const FOLDER = '/Users/me/skills/pr-description'

function ask(listingId: string | null): MarketPublishAsk {
  return {
    action: 'publish',
    item: {
      name: 'PR description',
      slug: 'pr-description',
      kind: 'skill',
      harness: null,
      description: 'Writes a pull request description from the branch diff',
    },
    listingId,
    version: listingId ? '1.1.0' : '1.0.0',
    previous: listingId ? '1.0.0' : null,
    installs: listingId ? 42 : 0,
    visibility: 'public',
    notes: listingId ? 'Reads the issue the branch names' : null,
    adds: [{ label: 'Skills', items: ['pr-description'] }],
    runs: [],
    manifest: 'SKILL.md',
    folder: '~/skills/pr-description',
    path: FOLDER,
    files: [
      { path: 'SKILL.md', size: 2048 },
      { path: 'README.md', size: 1024 },
    ],
    bytes: 3072,
    changes: listingId ? [{ path: 'SKILL.md', status: 'changed', added: 4, removed: 1 }] : null,
    publisher: listingId ? null : { suggested: 'me' },
  }
}

function plan(listingId: string | null): PublishPlan {
  return { ask: ask(listingId), about: 'Reads the diff and writes the description.', problems: [] }
}

/** A refused draft of the folder, as the host lists it after the service said no. */
function seedRefused(): void {
  const store = publishedStore(LOCAL_SCOPE.hostId, LOCAL_SCOPE.request)
  store.setState({
    account: { name: 'Me', email: 'me@example.com' },
    published: {
      account: { name: 'Me', email: 'me@example.com' },
      mine: null,
      error: null,
      drafts: [
        {
          id: 'draft-1',
          path: FOLDER,
          manifest: {
            slug: 'pr-description',
            name: 'PR description',
            kind: 'skill',
            description: 'Writes a pull request description from the branch diff',
            version: '1.0.0',
          },
          listingId: null,
          sessionId: null,
          sessionTitle: null,
          agentId: null,
          createdAt: 1_770_000_000_000,
          error: 'The skill asks for a token it never uses',
          problems: [],
        },
      ],
      origins: {},
    },
  })
}

const CASES = [
  { name: 'a first publish', listingId: null, refused: false },
  { name: 'a new version', listingId: 'listing-1', refused: false },
  { name: 'a refused publish', listingId: null, refused: true },
] as const

describe.each(['en', 'zh-CN'] as const)('The publish page mounts (%s)', (locale) => {
  it.each(CASES)('opens $name in edit and preview', async ({ name, listingId, refused }) => {
    applyLanguage(locale)
    seedStores()
    if (refused) seedRefused()
    const id = openPublishReview({
      folder: FOLDER,
      label: '~/skills/pr-description',
      draftId: refused ? 'draft-1' : null,
      plan: plan(listingId),
    })

    const guard = mountGuard()
    try {
      render(<PublishReviewPage id={id} back={() => {}} />, guard.rootOptions)
      await settle()
      guard.expectNoCrash(`publish page › ${name} › edit`)

      const preview = screen.getByRole('radio', { name: locale === 'en' ? 'Preview' : '预览' })
      act(() => preview.click())
      await settle()
      guard.expectNoCrash(`publish page › ${name} › preview`)
    } finally {
      guard.restore()
      endPublishFlow(id)
      publishedStore(LOCAL_SCOPE.hostId, LOCAL_SCOPE.request).setState({
        account: undefined,
        published: null,
      })
    }
  })
})

describe('The publish page names the kind', () => {
  it('calls a folder with an avatars.json a Bot avatar pack (#9771)', async () => {
    applyLanguage('en')
    seedStores()
    const first = ask(null)
    const id = openPublishReview({
      folder: FOLDER,
      label: '~/packs/faces',
      draftId: null,
      plan: {
        ask: { ...first, item: { ...first.item, kind: 'avatar-pack' }, manifest: 'avatars.json' },
        about: '',
        problems: [],
      },
    })
    try {
      render(<PublishReviewPage id={id} back={() => {}} />)
      await settle()
      expect(screen.getAllByText('Bot avatar pack').length).toBeGreaterThan(0)
      expect(screen.queryByText('Plugin')).toBeNull()
    } finally {
      endPublishFlow(id)
    }
  })
})
