// A theme's own drawing of a part: what it shows, what a press does, and what it can never do.

import { act, cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { COMPONENT_IDS, componentSpec } from '@shared/theme-components/catalog'
import { COMPONENT_SAMPLES } from '@shared/theme-components/samples'
import { parseTemplate } from '@shared/theme-components/template'
import type { ThemesState } from '@shared/themes'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import {
  opens,
  useThemeComponentsStore,
  type ActiveComponent,
  type ThemedViewProps,
} from '@renderer/features/theme-components/active'
import { compileComponents } from '@renderer/features/theme-components/runtime'
import { componentSources } from '@renderer/features/theme-components/sync'
import { ThemePart } from '@renderer/features/theme-components/theme-part'
import { ComponentView } from '@renderer/features/theme-components/view'
import { useSettingsStore } from '@renderer/stores/settings'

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

it('draws the part again once its template is mended', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const Broken = (): never => {
    throw new Error('broken')
  }
  const view = (template: ActiveComponent['template']) => (
    <ComponentView
      of={{ id: 'composer.foot', by: 'demo', template, images: new Map(), View: ComponentView }}
      data={{}}
      parts={{ mark: <Broken /> }}
      fallback={<p>Kettu</p>}
    />
  )
  const { container, rerender } = render(view(parseTemplate('<k-part name="mark"/>')))
  expect(container.textContent).toBe('Kettu')
  rerender(view(parseTemplate('<b>mended</b>')))
  expect(container.textContent).toBe('mended')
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

const HTML = '<b class="own">theme</b>'

function drawnBy(...ids: ActiveComponent['id'][]): void {
  const active = ids.map((id) => [
    id,
    { id, by: 'demo', template: parseTemplate(HTML), images: new Map(), View: ComponentView },
  ])
  useThemeComponentsStore.setState({ active: Object.fromEntries(active) })
}

function keepTrustInKettuLook(on: boolean): void {
  const { settings } = useSettingsStore.getState()
  useSettingsStore.setState({
    settings: { ...settings, appearance: { ...settings.appearance, trustInKettuLook: on } },
  })
}

it.each([
  ['permission', true, false],
  ['permission', false, true],
  ['theme-recovery', false, false],
] as const)(
  'draws %s with trust in Kettu look %s by the theme: %s',
  async (surface, kept, themed) => {
    drawnBy('ui.button', 'ui.input', 'popover.frame', 'board.card')
    keepTrustInKettuLook(kept)
    const { container } = await act(async () =>
      render(
        <ProtectedSurface surface={surface}>
          <Button>Allow</Button>
          <Input />
          <ThemePart id="board.card" draw={() => ({ data: COMPONENT_SAMPLES['board.card'] })}>
            <p>card</p>
          </ThemePart>
          <Popover defaultOpen>
            <PopoverTrigger>More</PopoverTrigger>
            <PopoverContent>
              <Button>Always</Button>
            </PopoverContent>
          </Popover>
        </ProtectedSurface>,
      ),
    )
    const isolated = container.querySelector('[data-kettu-protected]')?.shadowRoot
    expect(isolated !== undefined).toBe(!themed)
    const drawn = [document, isolated].flatMap((root) => [
      ...(root?.querySelectorAll('[data-kc]') ?? []),
    ])
    expect(new Set(drawn.map((part) => part.getAttribute('data-kc')))).toEqual(
      new Set(themed ? ['ui.button', 'ui.input', 'popover.frame', 'board.card'] : []),
    )
    if (isolated) expect(isolated.textContent).toContain('Always')
    useThemeComponentsStore.setState({ active: {} })
    keepTrustInKettuLook(false)
  },
)

it('checks a component again before it draws, and leaves out only the one that fails', async () => {
  const css: Partial<Record<ActiveComponent['id'], string>> = {
    'composer.foot': 'b { background: url("assets/a.png") }',
    'composer.send': 'b { color: red } } i { color: blue }',
    'composer.queue': 'b { background: url("assets/none.png") }',
    'ui.badge': '@property --bg-app { syntax: "*"; inherits: false }',
    'ui.bar': 'b { color: green }',
    // A later check has a note on this one, which takes nothing from a theme that is installed.
    'ui.steps': 'b { filter: url("assets/a.svg#gone") }',
  }
  const ids = Object.keys(css) as ActiveComponent['id'][]
  const theme = { kettuTheme: 2, name: 'Demo', author: 'Demo', version: '1.0.0' } as const
  const installed = [
    {
      id: 'demo',
      theme,
      ignored: [],
      components: ids,
      componentProblems: [
        { file: 'components/composer.send.css', line: 1, code: 'css-syntax', detail: '' },
      ],
      componentNotes: [
        { file: 'components/ui.steps.css', line: 1, code: 'css-url' as const, detail: '' },
      ],
      assets: ['assets/a.png', 'assets/a.svg'],
    },
  ]
  const state: ThemesState = { installed, chosen: 'demo', failed: null }
  // Neither the whole theme nor a pick of one part takes one that is known to be wrong.
  for (const [shown, picks] of [
    ['demo', {}],
    [null, Object.fromEntries(ids.map((id) => [id, 'demo']))],
  ] as const) {
    expect([...componentSources(state, shown, picks).keys()].sort()).toEqual(
      ids.filter((id) => id !== 'composer.send').sort(),
    )
  }

  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const api = window.kettu as unknown as Record<string, unknown>
  api['themes'] = {
    readComponents: () => Promise.resolve(ids.map((id) => ({ id, html: HTML, css: css[id] }))),
  }
  const compiled = await compileComponents(new Map(ids.map((id) => [id, 'demo'])), installed, 1)
  expect(Object.keys(compiled.active).sort()).toEqual(['composer.foot', 'ui.bar', 'ui.steps'])
  expect(compiled.css).toContain('assets/a.png')
  expect(compiled.css).not.toMatch(/none\.png|--bg-app|color:blue/)
  delete api['themes']
  vi.restoreAllMocks()
})
