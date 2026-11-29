import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  acquireComposerMenuOpen,
  COMPOSER_MENU_OPEN_ATTR,
  composerMenuOpenCount,
} from './composer-menu-state'

const RENDERER_SRC = path.resolve(import.meta.dirname, '..')

class FakeBody {
  private attrs = new Map<string, string>()

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value)
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name)
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name)
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }
}

describe('composer-menu-state reference counting', () => {
  it('sets and clears data-composer-menu-open across single open/close lifecycle', () => {
    const body = new FakeBody() as unknown as HTMLElement
    expect(body.hasAttribute(COMPOSER_MENU_OPEN_ATTR)).toBe(false)
    expect(composerMenuOpenCount(body)).toBe(0)

    const release = acquireComposerMenuOpen(body)
    expect(body.hasAttribute(COMPOSER_MENU_OPEN_ATTR)).toBe(true)
    expect(composerMenuOpenCount(body)).toBe(1)

    release()
    expect(body.hasAttribute(COMPOSER_MENU_OPEN_ATTR)).toBe(false)
    expect(composerMenuOpenCount(body)).toBe(0)
  })

  it('keeps the attribute active until every overlapping menu closes or unmounts', () => {
    const body = new FakeBody() as unknown as HTMLElement
    const releaseModelPicker = acquireComposerMenuOpen(body)
    const releasePermissionMenu = acquireComposerMenuOpen(body)
    const releasePlusMenu = acquireComposerMenuOpen(body)

    expect(composerMenuOpenCount(body)).toBe(3)
    expect(body.hasAttribute(COMPOSER_MENU_OPEN_ATTR)).toBe(true)

    releaseModelPicker()
    expect(composerMenuOpenCount(body)).toBe(2)
    expect(body.hasAttribute(COMPOSER_MENU_OPEN_ATTR)).toBe(true)

    releasePermissionMenu()
    expect(composerMenuOpenCount(body)).toBe(1)
    expect(body.hasAttribute(COMPOSER_MENU_OPEN_ATTR)).toBe(true)

    releasePlusMenu()
    expect(composerMenuOpenCount(body)).toBe(0)
    expect(body.hasAttribute(COMPOSER_MENU_OPEN_ATTR)).toBe(false)
  })

  it('treats duplicate cleanup calls as idempotent so unmount cannot underflow other menus', () => {
    const body = new FakeBody() as unknown as HTMLElement
    const releaseFirst = acquireComposerMenuOpen(body)
    const releaseSecond = acquireComposerMenuOpen(body)

    releaseFirst()
    releaseFirst()
    releaseFirst()
    expect(composerMenuOpenCount(body)).toBe(1)
    expect(body.hasAttribute(COMPOSER_MENU_OPEN_ATTR)).toBe(true)

    releaseSecond()
    releaseSecond()
    expect(composerMenuOpenCount(body)).toBe(0)
    expect(body.hasAttribute(COMPOSER_MENU_OPEN_ATTR)).toBe(false)
  })

  it('tracks independent body targets without cross-talk and handles missing document safely', () => {
    const bodyA = new FakeBody() as unknown as HTMLElement
    const bodyB = new FakeBody() as unknown as HTMLElement
    const releaseA = acquireComposerMenuOpen(bodyA)
    const releaseB = acquireComposerMenuOpen(bodyB)

    releaseA()
    expect(bodyA.hasAttribute(COMPOSER_MENU_OPEN_ATTR)).toBe(false)
    expect(bodyB.hasAttribute(COMPOSER_MENU_OPEN_ATTR)).toBe(true)

    releaseB()
    expect(bodyB.hasAttribute(COMPOSER_MENU_OPEN_ATTR)).toBe(false)

    // In Node without document, calling without an explicit target is a safe no-op.
    const releaseNoop = acquireComposerMenuOpen()
    expect(composerMenuOpenCount()).toBe(0)
    releaseNoop()
    expect(composerMenuOpenCount()).toBe(0)
  })

  it('replaces document-level body:has(...) in affect.css and narrows universal :has in usage.css', () => {
    const affectCss = readFileSync(path.join(RENDERER_SRC, 'styles/affect.css'), 'utf8')
    const usageCss = readFileSync(path.join(RENDERER_SRC, 'features/usage/usage.css'), 'utf8')
    const modelPicker = readFileSync(
      path.join(RENDERER_SRC, 'components/affect/model-picker.tsx'),
      'utf8',
    )
    const chatComposer = readFileSync(
      path.join(RENDERER_SRC, 'components/affect/chat-composer.tsx'),
      'utf8',
    )

    expect(affectCss).not.toContain('body:has(')
    expect(affectCss).toContain('body[data-composer-menu-open] .kettu-toasts')
    expect(usageCss).not.toMatch(/^\s*:has\(/m)
    expect(usageCss).toContain("[data-slot='tooltip-positioner']:has(> .k-u-tip)")
    expect(modelPicker).toContain('useComposerMenuOpen(isOpen)')
    expect(chatComposer).toContain('useComposerMenuOpen(visible)')
  })
})
