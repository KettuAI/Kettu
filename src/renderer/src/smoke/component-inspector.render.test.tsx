// Looking over the interface: Escape leaves only that, and no frame outlives what it is around.

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useInspectingStore } from '@renderer/features/theme-components/inspecting'
import ComponentInspector from '@renderer/features/theme-components/inspector'

afterEach(() => {
  cleanup()
  useInspectingStore.setState({ on: false })
})

const frames = (): number => document.querySelectorAll('.kc-inspect__frame').length

it('keeps Escape from what is open below, from its own panel too', () => {
  const below = vi.fn()
  document.addEventListener('keydown', below)
  render(<ComponentInspector />)
  for (const from of [document.body, document.querySelector('.kc-inspect__panel button')!]) {
    useInspectingStore.setState({ on: true })
    expect(fireEvent.keyDown(from, { key: 'Escape' })).toBe(false)
    expect(useInspectingStore.getState().on).toBe(false)
  }
  document.removeEventListener('keydown', below)
  expect(below).not.toHaveBeenCalled()
})

it('takes the frame away with the part it is around', async () => {
  const { container } = render(
    <>
      <div />
      <ComponentInspector />
    </>,
  )
  for (const show of ['pointerMove', 'click'] as const) {
    const part = document.createElement('div')
    part.setAttribute('data-kc', 'composer.foot')
    container.firstElementChild!.append(part)
    fireEvent[show](part)
    expect(frames()).toBe(1)
    act(() => part.remove())
    await waitFor(() => expect(frames()).toBe(0))
  }
})
