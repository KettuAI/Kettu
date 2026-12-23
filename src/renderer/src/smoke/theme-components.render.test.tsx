// A theme's own drawing of a part: what it shows, what a press does, and what it can never do.

import { act, cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { COMPONENT_IDS, componentSpec } from '@shared/theme-components/catalog'
import { COMPONENT_SAMPLES } from '@shared/theme-components/samples'
import { parseTemplate } from '@shared/theme-components/template'
import { opens, type ThemedViewProps } from '@renderer/features/theme-components/active'
import { ComponentView } from '@renderer/features/theme-components/view'

afterEach(cleanup)

const STARTERS = import.meta.glob<string>('../../../shared/theme-components/kettu/*.html', {
  query: '?raw',
  import: 'default',
  eager: true,
})

async function draw(html: string, props: Partial<ThemedViewProps> = {}): Promise<HTMLElement> {
  const { container } = await act(async () =>
    render(
      <ComponentView
        of={{
          id: 'composer.foot',
          by: 'demo',
          template: parseTemplate(html),
          images: new Map([['assets/a.png', 'kettu-theme://demo/assets/a.png']]),
          View: ComponentView,
        }}
        data={{}}
        fallback={<p>Kettu</p>}
        {...props}
      />,
    ),
  )
  return container.querySelector<HTMLElement>('[data-kc="composer.foot"]') ?? container
}

it('shows data as text and nothing from outside the package', async () => {
  const part = await draw(
    '<b title="{x}">{x}</b><img src="assets/a.png"><img src="assets/none.png">' +
      '<i style="color: red; background: {y}">a</i>',
    { data: { x: '<img src=x onerror=a>', y: 'url(https://example.com/a.png)' } },
  )
  expect(part.querySelector('b')?.textContent).toBe('<img src=x onerror=a>')
  expect([...part.querySelectorAll('img')].map((image) => image.getAttribute('src'))).toEqual([
    'kettu-theme://demo/assets/a.png',
  ])
  expect(part.querySelector('i')?.getAttribute('style')).toBe('color: red;')
})

it('runs what a press means once, and leaves a press inside to what is inside', async () => {
  const outer = vi.fn()
  const inner = vi.fn()
  const part = await draw(
    '<div k-action="row"><button k-action="more">b</button></div><u k-action="toString">c</u>',
    { actions: { row: outer, more: inner } },
  )
  const row = part.querySelector<HTMLElement>('[data-kc-action="row"]')!
  expect([row.getAttribute('role'), row.tabIndex]).toEqual(['button', 0])
  act(() => part.querySelector('button')!.click())
  expect([outer.mock.calls.length, inner.mock.calls.length]).toEqual([0, 1])
  act(() => row.click())
  act(() => void row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  expect([outer.mock.calls.length, inner.mock.calls.length]).toEqual([2, 1])
  expect(part.querySelector('u')?.hasAttribute('role')).toBe(false)
})

it('hands its own element to what Kettu opens, and draws lists and shapes', async () => {
  const part = await draw(
    '<k-each of="limits" as="l"><i k-if="l.used > 1" k-action="open">{index}:{l.used | percent}</i></k-each>' +
      '<k-ring value="0.5" level="high"/><k-bar value="2"/><k-steps value="0.5" count="4"/>' +
      '<k-spark values="{v}"/><k-arc value="1"/><k-icon name="Nothing"/><k-part name="mark" size="9"/>',
    {
      data: { limits: [{ used: 1 }, { used: 62 }], v: [1, 3, 2] },
      actions: { open: opens(({ element, native }) => <u data-native={native}>{element}</u>) },
      parts: { mark: (size) => <s>{size}</s> },
    },
  )
  expect(part.querySelector('u[data-native="false"] > [data-kc-action="open"]')?.textContent).toBe(
    '1:62%',
  )
  expect(part.querySelectorAll('.k-steps > [data-on]')).toHaveLength(2)
  expect(part.querySelector('.k-ring')?.getAttribute('data-level')).toBe('high')
  expect(part.querySelector('[data-kc-part] > s')?.textContent).toBe('9')
})

it('leaves the part to Kettu when drawing it fails', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const Broken = (): never => {
    throw new Error('broken')
  }
  const host = await draw('<k-part name="mark"/>', { parts: { mark: <Broken /> } })
  expect(host.textContent).toBe('Kettu')
  vi.restoreAllMocks()
})

it.each(COMPONENT_IDS)('draws what Kettu gives to start from for %s', async (id) => {
  const { actions = {}, parts = {} } = componentSpec(id)
  const all = <T,>(names: object, value: T) =>
    Object.fromEntries(Object.keys(names).map((name) => [name, value]))
  const part = await draw(STARTERS[`../../../shared/theme-components/kettu/${id}.html`]!, {
    data: COMPONENT_SAMPLES[id],
    actions: all(actions, () => {}),
    parts: all(parts, <s>part</s>),
  })
  expect(part.textContent).not.toBe('Kettu')
  expect(part.childElementCount).toBeGreaterThan(0)
})

it("draws inside an element of Kettu's, which keeps what it does", async () => {
  const press = vi.fn()
  const ref = { current: null as HTMLElement | null }
  const part = await draw('<b>{x}</b><k-part name="{x}"/>', {
    data: { x: 'on' },
    partOf: (name) => <s>{name}</s>,
    root: { ref, render: <button aria-pressed onClick={press} /> },
  })
  expect([part.tagName, part.getAttribute('aria-pressed'), part.textContent]).toEqual([
    'BUTTON',
    'true',
    'onon',
  ])
  expect(ref.current).toBe(part)
  act(() => part.click())
  expect(press).toHaveBeenCalledOnce()
})
