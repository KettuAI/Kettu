// When a picture of a reply that lies on the web is asked for: after a click, or once the user
// trusts its site, and never because the reply was drawn.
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
import { mountGuard, seedStores, settle } from './fixtures'

const CHART = 'https://pictures.example/chart.png'
const observer = Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver')

let guard: ReturnType<typeof mountGuard>
let asked: { url: string; ask: RemoteImageAsk }[] = []
let answer: RemoteImageResult = { state: 'unloaded' }

beforeEach(async () => {
  asked = []
  answer = { state: 'unloaded' }
  applyLanguage('en')
  const request = (method: string, params: unknown): Promise<unknown> => {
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
        this.tell([{ target, isIntersecting: true }])
      }
      unobserve() {}
      disconnect() {}
    },
    configurable: true,
    writable: true,
  })
  seedStores()
  trust([])
  await settle()
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  useWebImagesStore.setState({ images: {}, replies: {} })
  trust([])
  if (observer) Object.defineProperty(globalThis, 'IntersectionObserver', observer)
  guard.restore()
})

function trust(sites: string[]): void {
  useSettingsStore.setState(({ settings }) => ({
    settings: {
      ...settings,
      thread: { ...DEFAULT_SETTINGS.thread, ...settings.thread, autoLoadImagesFrom: sites },
    },
  }))
}

async function draw(markdown: string): Promise<HTMLElement> {
  const { container } = render(
    <TooltipProvider>
      <EntryIdContext value="agent-1">
        <SessionIdContext value="s1">
          <Markdown markdown={`${markdown}\n\nend`} />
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

const hows = (): string[] => asked.map(({ ask }) => ask.how)
const button = (root: Element, name: string): HTMLElement =>
  [...root.querySelectorAll('button')].find((el) => el.textContent === name)!

describe('pictures on the web (#9273)', () => {
  it('asks a site for nothing until the user clicks Load', async () => {
    const root = await draw(`![Chart](${CHART})`)
    expect(root.querySelector('img')).toBeNull()
    expect(root.textContent).toContain('pictures.example')
    expect(hows()).toEqual(['saved'])

    answer = { state: 'failed', reason: 'status', status: 404 }
    fireEvent.click(button(root, 'Load'))
    await settle()
    expect(asked.at(-1)).toEqual({ url: CHART, ask: { how: 'click' } })
    expect(root.querySelector('a')?.textContent).toContain('Chart')
    expect(root.textContent).toContain('404')
    expect(button(root, 'Retry')).toBeDefined()
  })

  it('loads by itself only what lies on a trusted site itself', async () => {
    trust(['pictures.example'])
    answer = { state: 'redirected', site: 'elsewhere.example' }
    const root = await draw(
      `![Chart](${CHART})\n\n![Other](https://sub.pictures.example/chart.png)`,
    )
    expect(asked.filter(({ ask }) => ask.how !== 'saved')).toEqual([
      { url: CHART, ask: { how: 'trusted', sites: ['pictures.example'] } },
    ])
    // It stopped where the site led on, and waits there.
    expect(root.textContent).toContain('elsewhere.example')
    expect(root.querySelectorAll('[data-web-image=idle]')).toHaveLength(2)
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
