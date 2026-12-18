import { describe, expect, it } from 'vitest'
import { profileMenuKeepsEnd, profileMenuRowEndSlot } from './profile-menu-end'

describe('profileMenuKeepsEnd', () => {
  it('returns true when a top-level action row opens a submenu', () => {
    expect(
      profileMenuKeepsEnd(
        [{ control: 'theme' }, { shortcut: '⌘,' }, { submenu: [{ shortcut: '⌘/' }] }, {}],
        false,
      ),
    ).toBe(true)
  })

  it('ignores submenus in nested lists unless a row is checkable', () => {
    expect(profileMenuKeepsEnd([{ submenu: [{}] }, { shortcut: '⌘/' }], true)).toBe(false)
    expect(profileMenuKeepsEnd([{ checked: false }, { shortcut: '⌘/' }], true)).toBe(true)
  })

  it('ignores heading and control rows', () => {
    expect(
      profileMenuKeepsEnd(
        [
          { heading: true, checked: true },
          { control: true, submenu: [{}] },
        ],
        false,
      ),
    ).toBe(false)
  })
})

describe('profileMenuRowEndSlot', () => {
  it('omits the trailing blank on shortcut rows so shortcuts align with submenu chevrons', () => {
    expect(
      profileMenuRowEndSlot({ opens: false, checked: undefined, end: true, shortcut: '⌘,' }),
    ).toBeNull()
  })

  it('keeps the trailing blank on rows with neither shortcut nor submenu chevron', () => {
    expect(
      profileMenuRowEndSlot({ opens: false, checked: undefined, end: true, shortcut: undefined }),
    ).toBe('blank')
    expect(profileMenuRowEndSlot({ opens: false, checked: false, end: true, shortcut: '' })).toBe(
      'blank',
    )
  })

  it('renders chevron and check icons ahead of blank and shortcut suppression', () => {
    expect(profileMenuRowEndSlot({ opens: true, checked: undefined, end: true })).toBe('chevron')
    expect(profileMenuRowEndSlot({ opens: true, checked: true, end: true, shortcut: '⌘,' })).toBe(
      'chevron',
    )
    expect(profileMenuRowEndSlot({ opens: false, checked: true, end: true })).toBe('check')
    expect(profileMenuRowEndSlot({ opens: false, checked: true, end: true, shortcut: '⌘1' })).toBe(
      'check',
    )
  })

  it('renders nothing when the list does not keep an end column', () => {
    expect(profileMenuRowEndSlot({ opens: false, checked: undefined, end: false })).toBeNull()
  })
})
