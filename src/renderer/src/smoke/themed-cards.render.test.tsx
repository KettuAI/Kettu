import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { parseTemplate } from '@shared/theme-components/template'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { RoutineCard } from '@renderer/features/routines/routine-card'
import { useThemeComponentsStore } from '@renderer/features/theme-components/active'
import { opensOnPress } from '@renderer/features/theme-components/opens-on-press'
import { ComponentView } from '@renderer/features/theme-components/view'
import { useRoutinesStore } from '@renderer/stores/routines'
import { useViewStore } from '@renderer/stores/view'
import { seedStores, settle } from './fixtures'

const HTML =
  '<k-part name="menu"/><k-part name="switch"/><h3>{name}</h3><k-part name="strip"/>' +
  '<k-each of="buttons" as="b"><button k-action="{b.id}">{b.label}</button></k-each>' +
  '<u k-action="toggle">t</u><button k-action="nothing">n</button>'

beforeEach(() => {
  seedStores()
  useThemeComponentsStore.setState({
    active: {
      'routines.card': {
        id: 'routines.card',
        by: 'demo',
        template: parseTemplate(HTML),
        images: new Map(),
        View: ComponentView,
      },
    },
  })
})

afterEach(() => {
  cleanup()
  useThemeComponentsStore.setState({ active: {} })
})

async function cards(): Promise<HTMLElement[]> {
  const { byId } = useRoutinesStore.getState()
  render(
    <TooltipProvider>
      {['r-000000000001', 'r-000000000003'].map((id, at) => (
        <RoutineCard
          key={id}
          routine={byId[id]!}
          host={null}
          tabbable={at === 0}
          onFocus={() => {}}
          onRunNow={() => {}}
          onDelete={() => {}}
          onError={() => {}}
        />
      ))}
    </TooltipProvider>,
  )
  await settle()
  return [...document.querySelectorAll<HTMLElement>('[data-kc="routines.card"]')]
}

const stops = (card: HTMLElement) =>
  [card, ...card.querySelectorAll<HTMLElement>('*')].filter((el) => el.tabIndex >= 0).length

it('has only the active card and its controls in the Tab order', async () => {
  const [active, other] = await cards()
  expect(stops(active!)).toBeGreaterThan(4)
  expect(stops(other!)).toBe(0)
})

it('opens only the run pressed on the strip, and the routine elsewhere', async () => {
  const [card] = await cards()
  const main = () => useViewStore.getState().main
  const before = main()
  const strip = card!.querySelector<HTMLElement>('.k-rstrip')!
  // The room beside the bars is the strip's as well.
  fireEvent.click(strip)
  expect(main()).toBe(before)
  fireEvent.click(strip.querySelector('.k-rstrip__bars')!, { detail: 1 })
  await settle()
  expect(main()).not.toMatchObject({ kind: 'routine' })
  fireEvent.click(card!.querySelector('h3')!)
  await settle()
  expect(main()).not.toBe(before)
})

it("leaves a press on any control in one of Kettu's parts to that control", () => {
  const open = vi.fn()
  const { container } = render(
    <div {...opensOnPress(open)}>
      <span data-kc-part="">
        <span tabIndex={-1}>
          <i>control</i>
        </span>
        <b>picture</b>
      </span>
      <p tabIndex={-1}>text</p>
    </div>,
  )
  act(() => container.querySelector('i')!.click())
  expect(open).not.toHaveBeenCalled()
  act(() => container.querySelector('b')!.click())
  act(() => container.querySelector('p')!.click())
  expect(open).toHaveBeenCalledTimes(2)
})
