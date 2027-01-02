// When a site is asked for what a reply shows: by itself for a picture or a preview with an
// ordinary address, and only once the user says so where the address seems to carry something.
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RemoteImageAsk, RemoteImageResult } from '@shared/remote-images'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { Markdown } from '@renderer/features/session/markdown'
import { EntryIdContext, SessionIdContext } from '@renderer/features/session/media/grants'
import { useWebImagesStore } from '@renderer/features/session/media/web-images'
import { applyLanguage } from '@renderer/lib/i18n'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { useWebPreviewsStore } from '@renderer/stores/web-previews'
import { mountGuard, seedStores, settle } from './fixtures'

const CHART = 'https://pictures.example/chart.png'
const KEY = `ghp_${'a1B2'.repeat(9)}`
const LEAK = `https://pictures.example/chart.png?d=${KEY}`
const observer = Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver')

let guard: ReturnType<typeof mountGuard>
let asked: { url: string; ask: RemoteImageAsk }[] = []
let previewed: string[] = []
let answer: RemoteImageResult

beforeEach(async () => {
  asked = []
  previewed = []
  answer = { state: 'failed', reason: 'status', status: 404 }
  applyLanguage('en')
  const request = (method: string, params: unknown): Promise<unknown> => {
    if (method === 'links.preview') previewed.push((params as { url: string }).url)
    // Nothing else is answered.
    if (method !== 'links.image') return new Promise(() => {})
    const { url, ask } = params as { url: string; ask: RemoteImageAsk }
    asked.push({ url, ask })
    return Promise.resolve(ask.how === 'saved' ? { state: 'unloaded' } : answer)
  }
  const served = (fn: unknown) =>
    new Proxy({} as Record<PropertyKey, unknown>, {
      get: (_target, key) => (key === 'request' ? fn : () => () => {}),
    })
  const api = window.kettu as unknown as Record<string, unknown>
  api.agents = served(request)
  api.hosts = served((_host: string, method: string, params: unknown) => request(method, params))
  // Everything is near the view.
  Object.defineProperty(globalThis, 'IntersectionObserver', {
    value: class {
      constructor(private readonly tell: (entries: unknown[]) => void) {}
      observe(target: Element) {
        queueMicrotask(() => this.tell([{ target, isIntersecting: true }]))
      }
      unobserve() {}
      disconnect() {}
    },
    configurable: true,
    writable: true,
  })
  seedStores()
  allow({})
  await settle()
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  useWebImagesStore.setState({ images: {}, replies: {} })
  useWebPreviewsStore.setState({ cards: {} })
  allow({})
  if (observer) Object.defineProperty(globalThis, 'IntersectionObserver', observer)
  guard.restore()
})

function allow(thread: { loadRiskyLinks?: boolean; autoLoadImagesFrom?: string[] }): void {
  useSettingsStore.setState(({ settings }) => ({
    settings: { ...settings, thread: { ...DEFAULT_SETTINGS.thread, ...thread } },
  }))
}

let replies = 0

async function draw(markdown: string, streaming = false): Promise<HTMLElement> {
  const { container } = render(
    <TooltipProvider>
      <EntryIdContext value={`agent-${++replies}`}>
        <SessionIdContext value="s1">
          <Markdown markdown={streaming ? markdown : `${markdown}\n\nend`} streaming={streaming} />
        </SessionIdContext>
      </EntryIdContext>
    </TooltipProvider>,
    guard.rootOptions,
  )
  await act(() => import('@renderer/features/session/markdown/markdown-impl'))
  await waitFor(() => expect(container.querySelector('.markdown-chunk')).not.toBeNull(), {
    timeout: 20_000,
  })
  await settle()
  return container
}

/** The addresses a site was asked for, not only looked for among the kept ones. */
const loaded = (): string[] => asked.filter(({ ask }) => ask.how === 'click').map(({ url }) => url)
const button = (root: Element, name: string): HTMLElement =>
  [...root.querySelectorAll('button')].find((el) => el.textContent === name)!

describe('pictures on the web (#9273)', () => {
  it('loads one with an ordinary address by itself, and says why it did not come', async () => {
    const root = await draw(`![Chart](${CHART})`)
    expect(asked.map(({ ask }) => ask.how)).toEqual(['saved', 'click'])
    expect(root.textContent).toContain('404')
    fireEvent.click(button(root, 'Retry'))
    await settle()
    expect(loaded()).toEqual([CHART, CHART])
  })

  it('asks for one whose address seems to carry something only after a click', async () => {
    const root = await draw(`![Chart](${LEAK})`)
    expect(loaded()).toEqual([])
    expect(root.textContent).toContain('pictures.example')
    fireEvent.click(button(root, 'Show this image'))
    await settle()
    expect(loaded()).toEqual([LEAK])
  })

  it.each([
    ['the user allows all', { loadRiskyLinks: true }],
    ['the user trusted its site', { autoLoadImagesFrom: ['pictures.example'] }],
  ])('loads that one too once %s', async (_, thread) => {
    allow(thread)
    await draw(`![Chart](${LEAK})`)
    expect(loaded()).toEqual([LEAK])
  })

  it('stops after the first many of a reply, until the user wants the rest', async () => {
    const urls = Array.from({ length: 23 }, (_, n) => `https://pictures.example/${n}.png`)
    const root = await draw(urls.map((url) => `![p](${url})`).join('\n\n'))
    await settle()
    expect(loaded()).toEqual(urls.slice(0, 20))
    fireEvent.click(button(root, 'Show the other 3'))
    await settle()
    expect(loaded().toSorted()).toEqual(urls.toSorted())
  })

  it('asks for nothing while its text is still being written', async () => {
    await draw(`![Chart](${CHART})\n\nhttps://pages.example.com/a`, true)
    expect(asked.filter(({ url }) => url !== CHART)).toEqual([])
    expect(previewed).toEqual([])
  })

  it.each([
    ['one among words', `The build ![state](${CHART}) passed`],
    ['a badge', '![state](https://img.shields.io/badge/build-passing-green)'],
    ['an SVG', '![state](https://pictures.example/chart.svg)'],
  ])('leaves %s as a link', async (_, markdown) => {
    const root = await draw(markdown)
    expect(root.querySelector('[data-web-image], img')).toBeNull()
    expect(root.querySelector('a')?.textContent).toContain('state')
    expect(asked).toEqual([])
  })
})

describe('previews of links', () => {
  it('asks for a page unless the address seems to carry something', async () => {
    const page = 'https://pages.example.com/release'
    await draw(`[notes](${page}) and [more](${page}?d=${KEY})`)
    expect(previewed).toEqual([page])
  })

  it('asks for all once the user allows it', async () => {
    allow({ loadRiskyLinks: true })
    const page = `https://pages.example.com/release?d=${KEY}`
    await draw(`[notes](${page})`)
    expect(previewed).toEqual([page])
  })
})
