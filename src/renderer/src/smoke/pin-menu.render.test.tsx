// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PinMenuPlan } from '@shared/sidebar-pin-model'
import { DropdownMenu, DropdownMenuContent } from '@renderer/components/ui/dropdown-menu'
import { FILES_ICON } from '@renderer/features/files/files-icon'
import { HoverPinButton } from '@renderer/features/sidebar/hover-pin-button'
import { PinSubMenuItems } from '@renderer/features/sidebar/pin-menu'
import { placeIcon } from '@renderer/features/sidebar/pin-menu-meta'

const SUBMENU_PLAN: PinMenuPlan = {
  mode: 'submenu',
  current: 'project',
  options: [
    { place: 'project', checked: true, disabled: false },
    { place: 'host', checked: false, disabled: false },
    { place: 'sidebar', checked: false, disabled: false, shortcut: 'Shift+P' },
  ],
  canUnpin: true,
  unpinDisabled: false,
  unpinShortcut: 'P',
}

let previousMatchMedia: PropertyDescriptor | undefined

beforeEach(() => {
  previousMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia')
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('hover: hover'),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  if (previousMatchMedia) {
    Object.defineProperty(window, 'matchMedia', previousMatchMedia)
  } else {
    Reflect.deleteProperty(window, 'matchMedia')
  }
})

describe('placeIcon', () => {
  it('maps project to FILES_ICON and provides distinct icons for host and sidebar', () => {
    expect(placeIcon('project')).toBe(FILES_ICON)
    expect(placeIcon('host')).not.toBe(placeIcon('project'))
    expect(placeIcon('sidebar')).not.toBe(placeIcon('project'))
    expect(placeIcon('host')).not.toBe(placeIcon('sidebar'))
  })
})

describe('HoverPinButton', () => {
  it('renders leading icons and attaches glide fill to the places popover', () => {
    const onChoose = vi.fn()
    render(<HoverPinButton plan={SUBMENU_PLAN} hostName="Amigoer" onChoose={onChoose} />)

    const trigger = document.querySelector<HTMLButtonElement>('[data-pin-tool]')!
    fireEvent.click(trigger)

    const popover = document.querySelector<HTMLElement>('[data-pin-popover]')!
    expect(popover).not.toBeNull()
    expect(popover.hasAttribute('data-ready')).toBe(true)
    expect(popover.hasAttribute('data-glide-fill')).toBe(true)
    expect(popover.querySelector('.kettu-glide-fill')).not.toBeNull()

    const items = Array.from(popover.querySelectorAll<HTMLButtonElement>('.kettu-pin-pop__item'))
    expect(items).toHaveLength(4)
    for (const item of items) {
      expect(item.querySelector('svg.kettu-pin-pop__icon')).not.toBeNull()
    }

    fireEvent.click(items[2]!)
    expect(onChoose).toHaveBeenCalledWith('sidebar')
  })
})

describe('PinSubMenuItems', () => {
  it('renders a leading icon on every pin place item and on unpin', () => {
    const onChoose = vi.fn()
    render(
      <DropdownMenu open>
        <DropdownMenuContent>
          <PinSubMenuItems plan={SUBMENU_PLAN} hostName="Amigoer" onChoose={onChoose} />
        </DropdownMenuContent>
      </DropdownMenu>,
    )

    const items = Array.from(document.querySelectorAll<HTMLElement>('[data-pin-place]'))
    expect(items).toHaveLength(4)
    for (const item of items) {
      expect(item.querySelector('svg')).not.toBeNull()
    }
  })
})
