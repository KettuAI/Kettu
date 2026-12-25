// What the publish page writes, checked by the requests it makes: a README draft goes only to the
// language it was written for, and the folder's draft keeps only what is not on the listing yet.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PublishPlan } from '@shared/agent-host'
import {
  LISTING_LINE_CHARS,
  type MarketPublished,
  type MineListing,
  type PublishDraftEdits,
} from '@shared/market-publish'
import { applyLanguage } from '@renderer/lib/i18n'
import type { HostRequest } from '@renderer/lib/host'
import { endPublishFlow, openPublishReview } from '@renderer/features/marketplace/publish-flow'
import { PublishReviewPage } from '@renderer/features/marketplace/publish-review'
import { HostScopeContext, LOCAL_SCOPE } from '@renderer/stores/host-scope'
import { publishedStore } from '@renderer/stores/market-published'
import { seedStores, settle } from './fixtures'

const FOLDER = '/Users/me/skills/pr-description'
const LISTING = 'abcdefghij'
const ACCOUNT = { name: 'Me', email: 'me@example.com' }

const listing: MineListing = {
  id: LISTING,
  handle: 'me',
  slug: 'pr-description',
  name: 'PR description',
  kind: 'skill',
  description: 'Writes a pull request description',
  about: 'The README on the listing',
  language: 'en',
  locales: { 'zh-CN': { name: 'PR 描述', description: '写 PR 描述', readme: '上架的说明' } },
  categories: ['coding'],
  examples: [],
  homepage: null,
  license: null,
  visibility: 'public',
  official: false,
  current: '1.0.0',
  versions: [],
  installs: { total: 0, week: 0, days: [] },
  takenDown: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
}

const plan: PublishPlan = {
  ask: {
    action: 'publish',
    item: {
      name: 'PR description',
      slug: 'pr-description',
      kind: 'skill',
      harness: null,
      description: 'Writes a pull request description',
    },
    listingId: LISTING,
    version: '1.1.0',
    previous: '1.0.0',
    installs: 0,
    visibility: 'public',
    notes: null,
    adds: [],
    runs: [],
    manifest: 'SKILL.md',
    folder: '~/skills/pr-description',
    path: FOLDER,
    files: [{ path: 'SKILL.md', size: 2048 }],
    bytes: 2048,
    changes: null,
    publisher: null,
  },
  about: '',
  problems: [],
}

const oldEdits: PublishDraftEdits = {
  language: 'en',
  name: 'PR description',
  description: 'Writes a pull request description',
  locales: {},
  about: 'A stale README',
  categories: null,
  notes: null,
  visibility: null,
  updatedAt: 1,
}

let answers: Record<string, (params: never) => unknown> = {}
let requests: { method: string; params: unknown }[] = []
let hosts = 0
let flow: string | null = null

const request = ((method: string, params: unknown) => {
  requests.push({ method, params })
  const answer = answers[method]
  // As in the smoke tests' page, what no test answers stays pending.
  return answer ? Promise.resolve().then(() => answer(params as never)) : new Promise(() => {})
}) as HostRequest

const sent = (method: string) =>
  requests.filter((each) => each.method === method).map((each) => each.params)

async function openPage(edits?: PublishDraftEdits, open = plan): Promise<() => void> {
  const published: MarketPublished = {
    account: ACCOUNT,
    mine: { publisher: null, listings: [listing], storage: { bytes: 0, limit: 1 } },
    error: null,
    drafts: edits
      ? [
          {
            id: 'draft-1',
            path: FOLDER,
            manifest: {
              slug: 'pr-description',
              name: 'PR description',
              kind: 'skill',
              description: '',
              version: '1.1.0',
            },
            listingId: LISTING,
            sessionId: null,
            sessionTitle: null,
            agentId: null,
            createdAt: 1,
            error: null,
            problems: [],
            edits,
          },
        ]
      : [],
    origins: {},
  }
  const hostId = `publish-drafts-${++hosts}`
  publishedStore(hostId, request).setState({ account: ACCOUNT, published })
  answers['market.published'] = () => published
  const id = openPublishReview({ folder: FOLDER, label: null, draftId: null, plan: open })
  flow = id
  const page = render(
    <HostScopeContext.Provider value={{ ...LOCAL_SCOPE, hostId, request }}>
      <PublishReviewPage id={id} back={() => {}} />
    </HostScopeContext.Provider>,
  )
  await settle()
  return () => page.unmount()
}

async function click(role: string, name: string | RegExp): Promise<void> {
  const target = screen.getByRole(role, { name })
  await act(async () => fireEvent.click(target))
  await settle()
}

async function pickLanguage(name: RegExp): Promise<void> {
  // The picker is named by the language the page shows.
  await click('button', /^(English|简体中文)$/)
  await click('menuitemradio', name)
}

async function typeReadme(value: string): Promise<void> {
  await click('button', 'README')
  await act(async () => {
    fireEvent.change(screen.getByRole('textbox', { name: 'README' }), { target: { value } })
  })
}

async function typeIn(field: 'Name' | 'One-liner', value: string): Promise<HTMLElement> {
  await click('button', field)
  const input = screen.getByRole('textbox', { name: field })
  await act(async () => fireEvent.change(input, { target: { value } }))
  return input
}

async function press(target: HTMLElement, key: string): Promise<void> {
  await act(async () => fireEvent.keyDown(target, { key }))
  await settle()
}

const lastUnsaved = () =>
  (sent('market.saveDraftEdits').at(-1) as { edits: PublishDraftEdits } | undefined)?.edits.unsaved

/** Past the pause the page waits for before it saves the folder's draft. */
const pause = () => act(() => new Promise((resolve) => setTimeout(resolve, 800)))

beforeEach(() => {
  answers = { 'market.saveDraftEdits': () => null }
  requests = []
  applyLanguage('en')
  seedStores()
})
afterEach(() => {
  cleanup()
  if (flow) endPublishFlow(flow)
  flow = null
})

describe('a README draft an agent wrote', () => {
  it('stays with its language when the language changes while it is written', async () => {
    let finish: (written: { readme: string }) => void = () => {}
    answers['market.writeListing'] = () =>
      new Promise((resolve) => {
        finish = resolve
      })
    answers['market.updateListing'] = () => listing
    const about = listing.about
    listing.about = ''
    try {
      await openPage()
      await click('button', 'Let an agent write the description')
      expect(sent('market.writeListing')).toMatchObject([{ task: 'readme', language: 'en' }])

      await pickLanguage(/简体中文/)
      await act(async () => finish({ readme: 'Written in English' }))
      await settle()
      expect(screen.queryByRole('button', { name: 'Adopt' })).toBeNull()

      await pickLanguage(/English/)
      await click('button', 'Adopt')
      expect(sent('market.updateListing')).toEqual([
        { id: LISTING, change: { about: 'Written in English' } },
      ])
      expect(sent('market.writeListingText')).toEqual([])
    } finally {
      listing.about = about
    }
  })
})

describe('the draft of a listing whose edits save at once', () => {
  it('is not made for a change that is on the listing', async () => {
    answers['market.updateListing'] = () => listing
    await openPage()
    await typeReadme('A better README')
    await click('button', 'Confirm')
    await pause()
    expect(sent('market.updateListing')).toEqual([
      { id: LISTING, change: { about: 'A better README' } },
    ])
    expect(sent('market.saveDraftEdits')).toEqual([])
  })

  it('keeps the notes alone, without the listing’s fields', async () => {
    answers['market.updateListing'] = () => listing
    await openPage()
    await typeReadme('A better README')
    await click('button', 'Confirm')
    await click('button', 'Publish 1.1.0')
    await act(async () => {
      fireEvent.change(screen.getByRole('textbox', { name: 'What changed' }), {
        target: { value: 'Faster' },
      })
    })
    await pause()
    expect(sent('market.saveDraftEdits').at(-1)).toMatchObject({
      edits: { notes: 'Faster', about: null, categories: null, locales: {}, unsaved: {} },
    })
  })

  it('keeps a change whose save fails after the page closed', async () => {
    let fail: (error: Error) => void = () => {}
    answers['market.updateListing'] = () =>
      new Promise((_, reject) => {
        fail = reject
      })
    const close = await openPage()
    await typeReadme('A better README')
    await click('button', 'Confirm')
    close()
    endPublishFlow(flow!)
    fail(new Error('offline'))
    await settle()
    expect(sent('market.saveDraftEdits').at(-1)).toMatchObject({
      path: FOLDER,
      edits: { notes: null, about: null, unsaved: { about: 'A better README' } },
    })
  })

  it('opens again with the listing’s fields, and only a failed change over them', async () => {
    const close = await openPage(oldEdits)
    expect(document.body.textContent).not.toContain('A stale README')
    close()
    endPublishFlow(flow!)
    await openPage({ ...oldEdits, about: null, unsaved: { about: 'A README not saved' } })
    expect(document.body.textContent).toContain('A README not saved')
  })
})

describe('a name or one-liner that is left empty, cancelled or too long', () => {
  it.each([
    ['Name', 'Enter'],
    ['Name', 'Escape'],
    ['One-liner', 'Enter'],
    ['One-liner', 'Escape'],
  ] as const)('%s left empty with %s is the listing’s again', async (field, key) => {
    await openPage()
    const input = await typeIn(field, '')
    await pause()
    await press(input, key)
    await pause()
    expect(screen.queryByRole('textbox', { name: field })).toBeNull()
    expect(document.body.textContent).toContain(listing.name)
    expect(document.body.textContent).toContain(listing.description)
    expect(lastUnsaved() ?? {}).toEqual({})
    expect(sent('market.updateListing')).toEqual([])
  })

  it('takes a cancelled line out of the draft before the page closes', async () => {
    const close = await openPage()
    const input = await typeIn('One-liner', 'Half a thou')
    await pause()
    expect(lastUnsaved()).toEqual({ description: 'Half a thou' })
    await press(input, 'Escape')
    close()
    expect(lastUnsaved()).toEqual({})
    expect(sent('market.updateListing')).toEqual([])
  })

  it('goes back to an earlier change that is not on the listing', async () => {
    await openPage({ ...oldEdits, about: null, unsaved: { description: 'Not saved yet' } })
    await press(await typeIn('One-liner', 'Something else'), 'Escape')
    expect(document.body.textContent).toContain('Not saved yet')
    await pause()
    expect(lastUnsaved() ?? { description: 'Not saved yet' }).toEqual({
      description: 'Not saved yet',
    })
  })

  it('leaves another language as the listing has it', async () => {
    await openPage()
    await pickLanguage(/简体中文/)
    await press(await typeIn('One-liner', ''), 'Enter')
    await pause()
    expect(document.body.textContent).toContain('写 PR 描述')
    expect(lastUnsaved() ?? {}).toEqual({})
    expect(sent('market.writeListingText')).toEqual([])
  })

  it('keeps a line that is too long in the draft', async () => {
    const long = 'x'.repeat(LISTING_LINE_CHARS + 1)
    await openPage()
    await press(await typeIn('One-liner', long), 'Enter')
    await pause()
    expect(lastUnsaved()).toEqual({ description: long })
    expect(sent('market.updateListing')).toEqual([])
  })
})

describe('the README of a first publish', () => {
  const first: PublishPlan = {
    ...plan,
    ask: { ...plan.ask!, listingId: null, previous: null, version: '1.0.0' },
    about: 'The README in the folder',
  }

  it('is read only in another language than its own', async () => {
    await openPage(undefined, first)
    await pickLanguage(/简体中文/)
    expect(document.body.textContent).toContain('The README in the folder')
    expect(screen.queryByRole('button', { name: 'README' })).toBeNull()
    await pickLanguage(/English/)
    expect(screen.getByRole('button', { name: 'README' })).toBeTruthy()
  })

  it('is written in its own language from any of them', async () => {
    answers['market.writeListing'] = () => ({ category: 'coding' })
    await openPage(undefined, { ...first, about: '' })
    await settle()
    await pickLanguage(/简体中文/)
    await click('button', 'Let an agent write the description')
    expect(sent('market.writeListing').at(-1)).toMatchObject({ task: 'readme', language: 'en' })
  })
})
