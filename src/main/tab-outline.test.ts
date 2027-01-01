import { expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ screen: {} }))
vi.mock('./global-shortcut', () => ({ isWaylandSession: () => false }))
vi.mock('./log', () => ({ createLogger: () => ({ warn: vi.fn() }) }))
vi.mock('./window', () => ({ createOverlayWindow: vi.fn() }))

const { outlinePage } = await import('./tab-outline')

it('shows the name of a page as text, whatever the page is called', () => {
  const page = outlinePage({
    kind: 'browser',
    name: '</span><img src=x onerror="alert(1)">',
    hint: "Let go & it's open",
    colors: { back: '#ffffff', edge: '#dddddd', text: '#111111', accent: '#0a5bd6' },
  })
  expect(page).not.toContain('<img')
  expect(page).toContain('&#60;/span&#62;&#60;img src=x onerror=&#34;alert(1)&#34;&#62;')
  expect(page).toContain('Let go &#38; it&#39;s open')
  expect(page).toContain("default-src 'none'")
})
