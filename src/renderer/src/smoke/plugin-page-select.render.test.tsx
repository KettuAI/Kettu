// What a plugin's page only says can be selected, and selecting it runs nothing (#10330).
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PluginPageBlock } from '@shared/plugin-page'
import type { PluginPageContent } from '@shared/plugin-views'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { PageBody } from '@renderer/features/plugin-views/page-body'
import type { ActionHandle } from '@renderer/features/plugin-views/use-plugin-view'
import { applyLanguage } from '@renderer/lib/i18n'
import { settle } from './fixtures'

const open = { id: 'open', label: 'Open' }
const BLOCKS = [
  { type: 'heading', level: 1, text: 'Order 1284', description: 'Paid by card' },
  { type: 'text', text: 'Some words' },
  { type: 'stats', items: [{ label: 'Total', value: '42 EUR', note: 'with tax' }] },
  { type: 'progress', label: 'Packed', done: 1, total: 4, note: 'one of four' },
  { type: 'fields', title: 'Facts', items: [{ label: 'Version', value: '1.2.3' }] },
  { type: 'notice', tone: 'info', title: 'Heads up', text: 'It is late', actions: [open] },
  { type: 'empty', title: 'No notes', description: 'Write one' },
  {
    type: 'table',
    title: 'Parts',
    columns: [
      { key: 'name', label: 'Part' },
      { key: 'state', label: 'State' },
    ],
    rows: [
      { id: 'a', cells: { name: { value: 'Bolt' }, state: { value: 'in stock' } } },
      { id: 'b', cells: { name: { value: 'Nut' }, state: { value: 'ordered' } }, actions: [open] },
    ],
  },
  {
    type: 'list',
    title: 'Steps',
    rows: [
      { id: 'x', title: 'Read only', subtitle: 'nothing to run' },
      { id: 'y', title: 'Can be run', actions: [open] },
    ],
  },
  { type: 'tabs', tabs: [{ id: 't', label: 'First tab', blocks: [] }] },
] as unknown as PluginPageBlock[]

const run = vi.fn()

beforeEach(async () => {
  applyLanguage('en')
  run.mockClear()
  const handle = { run, busy: null, asks: {}, ask: () => {}, asking: null } as ActionHandle
  render(
    <TooltipProvider>
      <PageBody view={{ kind: 'page', blocks: BLOCKS } as PluginPageContent} handle={handle} />
    </TooltipProvider>,
  )
  await settle()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const selectable = (text: string) =>
  screen.getByText(text).closest('[data-selectable], .select-text') !== null

it.each([
  ...['Order 1284', 'Paid by card', 'Total', '42 EUR', 'with tax', 'Packed', 'one of four'],
  ...['Facts', 'Version', '1.2.3', 'Heads up', 'It is late', 'No notes', 'Write one'],
  ...['Parts', 'Part', 'Bolt', 'in stock', 'ordered', 'Steps', 'Read only', 'nothing to run'],
])('lets %s be selected', (text) => {
  expect(selectable(text)).toBe(true)
})

it.each(['Open', 'Nut', 'Can be run', 'First tab'])('leaves %s to be clicked', (text) => {
  expect(selectable(text)).toBe(false)
})

it('runs a row on a click, not on a drag that selects in it', () => {
  const cell = screen.getByText('ordered')
  const row = cell.closest('tr')!
  const selected = (inside: Element) =>
    vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false,
      containsNode: (node: Node) => node.contains(inside),
    } as unknown as Selection)
  selected(cell)
  fireEvent.click(cell)
  expect(run).not.toHaveBeenCalled()
  selected(screen.getByText('Order 1284'))
  fireEvent.click(row)
  expect(run).toHaveBeenCalledTimes(1)
})
