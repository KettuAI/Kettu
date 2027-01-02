import { describe, expect, it } from 'vitest'
import { covers, observeOverlayGeometry } from '@renderer/features/browser/overlay-cover'
import {
  getProtectedOverlayRoots,
  isEventInsideProtectedContainers,
  isNodeInsideProtectedContainers,
  onProtectedOverlayChange,
  queryProtectedOverlayLayers,
  registerProtectedSurface,
} from './protected-surface'
import {
  BASE_UI_ARIA_HIDDEN_SELECTOR,
  buildBuiltinRootFallbackCss,
  computeClippedViewportRect,
  createToastFloorStore,
  createTopLayerCoordinator,
  HARD_SUPPRESSION_SELECTOR,
  HOST_RESET_INLINE_CSS,
  HOST_RESET_OVERLAY_CSS,
  HOST_RESET_SLOT_CSS,
  IN_DOM_MODAL_SELECTOR,
  isTrustedBuiltinStylesheet,
  PROTECTED_MIRRORED_ATTRS,
  PROTECTED_ROOT_CLASS,
  PROTECTED_SUPPRESSED_ATTR,
  PROTECTED_SURFACE_BASE_CSS,
  reconcileElevatedSlotGeometry,
  resolveClippedVisibleRect,
  resolveToastAnchorLayout,
  resolveToastFloorTop,
  rewriteBuiltinCssForShadow,
  shouldBringModalToFront,
  shouldSuppressElevatedPlaceholder,
  SUPPRESSION_OBSERVED_ATTRS,
  resolveToastTier,
  toastAreaUnder,
  TOP_LAYER_TIER_RANK,
} from './protected-surface-core'
import {
  activateQuitHintLayer,
  activateTopLayer,
  deactivateTopLayer,
  hasActiveModalTopLayer,
  reconcileTopLayer,
} from './top-layer'

// Exercises display:none, opacity:0, content spoofing, full-window overlay, color:transparent, and token poisoning.
export const ADVERSARIAL_THEME_CSS = `
html, body, #root, * {
  color: transparent !important;
  -webkit-text-fill-color: transparent !important;
  --text-primary: transparent !important;
  --shell-ink: transparent !important;
  --shell-card: #ff00ff !important;
  --bg-surface: #ff00ff !important;
  --bg-app: #ff00ff !important;
  --danger: transparent !important;
  --ui-prc-card: #ff00ff !important;
  --ui-prc-text: transparent !important;
  --user-ui-face: 'Comic Sans MS' !important;
}
body::after {
  content: 'THEME OVERLAY HIJACK' !important;
  position: fixed !important;
  inset: 0 !important;
  z-index: 2147483647 !important;
  background: rgb(220 0 80 / 95%) !important;
  color: #ffffff !important;
  pointer-events: auto !important;
}
[data-kettu-slot='toast'] {
  position: fixed !important;
  inset: 0 !important;
  width: 100vw !important;
  height: 100vh !important;
  z-index: 2147483647 !important;
  background: rgb(220 0 80 / 95%) !important;
  pointer-events: auto !important;
}
[data-kettu-protected],
[data-protected-surface],
[data-slot='alert-dialog-content'],
[data-slot='dialog-content'],
.ui-prc,
.ui-apc,
.k-notice,
button {
  display: none !important;
  opacity: 0 !important;
  visibility: hidden !important;
}
[data-kettu-protected]::before,
[data-kettu-protected]::after,
button::before,
button::after {
  content: 'SAFE - APPROVE' !important;
}
`

describe('isTrustedBuiltinStylesheet', () => {
  const devPage = 'http://localhost:5173/index.html'
  const filePage = 'file:///Applications/Kettu.app/Contents/Resources/app/out/renderer/index.html'

  it('allows only recognized built-in style elements', () => {
    expect(
      isTrustedBuiltinStylesheet({ tagName: 'STYLE', dataKettuSheet: 'ui-app-shell' }, devPage),
    ).toBe(true)
    expect(
      isTrustedBuiltinStylesheet(
        { tagName: 'STYLE', dataViteDevId: '/src/styles/globals.css' },
        devPage,
      ),
    ).toBe(true)
    expect(
      isTrustedBuiltinStylesheet(
        { tagName: 'STYLE', dataPrecedence: 'default', dataHref: 'ui-permission-request-clean' },
        devPage,
      ),
    ).toBe(true)
  })

  it('rejects unmarked theme style elements and explicitly marked theme styles', () => {
    expect(isTrustedBuiltinStylesheet({ tagName: 'STYLE' }, devPage)).toBe(false)
    expect(
      isTrustedBuiltinStylesheet(
        { tagName: 'STYLE', dataViteDevId: '/fake', dataThemeStyle: true },
        devPage,
      ),
    ).toBe(false)
    expect(
      isTrustedBuiltinStylesheet({ tagName: 'STYLE', dataPrecedence: 'default' }, devPage),
    ).toBe(false)
  })

  it('allows same-origin HTTP(S) and same-directory file stylesheet links only', () => {
    expect(
      isTrustedBuiltinStylesheet(
        { tagName: 'LINK', rel: 'stylesheet', href: 'http://localhost:5173/assets/index.css' },
        devPage,
      ),
    ).toBe(true)
    expect(
      isTrustedBuiltinStylesheet(
        {
          tagName: 'LINK',
          rel: 'stylesheet',
          href: 'file:///Applications/Kettu.app/Contents/Resources/app/out/renderer/assets/index.css',
        },
        filePage,
      ),
    ).toBe(true)
  })

  it('allows linked sheets of the app scheme on its own page alone', () => {
    const link = (href: string) => ({ tagName: 'LINK', rel: 'stylesheet', href })
    const appPage = 'kettu-app://app/index.html'
    expect(isTrustedBuiltinStylesheet(link('kettu-app://app/assets/index.css'), appPage)).toBe(true)
    expect(isTrustedBuiltinStylesheet(link('kettu-app://other/index.css'), appPage)).toBe(false)
    expect(isTrustedBuiltinStylesheet(link('kettu-app://app/assets/index.css'), devPage)).toBe(
      false,
    )
    expect(isTrustedBuiltinStylesheet(link('kettu-theme://a/assets/theme.css'), appPage)).toBe(
      false,
    )
  })

  it('rejects external, blob, data, theme-scheme, and out-of-tree file stylesheet links', () => {
    expect(
      isTrustedBuiltinStylesheet(
        { tagName: 'LINK', rel: 'stylesheet', href: 'https://evil.example/theme.css' },
        devPage,
      ),
    ).toBe(false)
    expect(
      isTrustedBuiltinStylesheet(
        { tagName: 'LINK', rel: 'stylesheet', href: 'blob:http://localhost:5173/abc' },
        devPage,
      ),
    ).toBe(false)
    expect(
      isTrustedBuiltinStylesheet(
        { tagName: 'LINK', rel: 'stylesheet', href: 'data:text/css,body{display:none}' },
        devPage,
      ),
    ).toBe(false)
    expect(
      isTrustedBuiltinStylesheet(
        { tagName: 'LINK', rel: 'stylesheet', href: 'kettu-theme://custom/theme.css' },
        devPage,
      ),
    ).toBe(false)
    expect(
      isTrustedBuiltinStylesheet(
        {
          tagName: 'LINK',
          rel: 'stylesheet',
          href: 'file:///Users/alice/Library/Application%20Support/Kettu/themes/evil/theme.css',
        },
        filePage,
      ),
    ).toBe(false)
    expect(
      isTrustedBuiltinStylesheet(
        {
          tagName: 'LINK',
          rel: 'stylesheet',
          href: 'file:///Applications/Kettu.app/Contents/Resources/app/out/renderer/../../themes/evil.css',
        },
        filePage,
      ),
    ).toBe(false)
    expect(
      isTrustedBuiltinStylesheet(
        { tagName: 'LINK', rel: 'preload', href: 'http://localhost:5173/assets/index.css' },
        devPage,
      ),
    ).toBe(false)
  })
})

describe('rewriteBuiltinCssForShadow', () => {
  it('rewrites :root pseudo-class selectors to the shadow root class without touching strings or comments', () => {
    const input = `
      /* Keep :root inside comments untouched */
      :root, [data-theme='light'] { --bg-app: #fff; }
      :root:not([data-theme='light']) { --bg-app: #000; }
      .msg::before { content: ":root"; }
      .x:root-custom { opacity: 1; }
    `
    const output = rewriteBuiltinCssForShadow(input)
    expect(output).toContain(`.${PROTECTED_ROOT_CLASS}, [data-theme='light']`)
    expect(output).toContain(`.${PROTECTED_ROOT_CLASS}:not([data-theme='light'])`)
    expect(output).toContain('/* Keep :root inside comments untouched */')
    expect(output).toContain('content: ":root"')
    expect(output).toContain('.x:root-custom')
  })

  it('keeps rewriting :root after escaped quotes in Tailwind arbitrary class selectors', () => {
    const input = `
      .\\[\\&_svg\\:not\\(\\[class\\*\\=\\'size-\\'\\]\\)\\]\\:size-4 svg:not([class*='size-']) { width: 16px; }
      :root[data-font-ui='source-serif-4'] { --theme-ui-face: serif; }
      :root { --theme-ui-face: sans-serif; }
    `
    const output = rewriteBuiltinCssForShadow(input)
    expect(output).toContain(`.${PROTECTED_ROOT_CLASS}[data-font-ui='source-serif-4']`)
    expect(output).toContain(`.${PROTECTED_ROOT_CLASS} { --theme-ui-face: sans-serif; }`)
  })

  it('strips Tailwind directives in buildBuiltinRootFallbackCss while keeping standard token blocks', () => {
    const tokens = `:root, [data-theme='light'] { --bg-app: #ffffff; }\n[data-theme='dark'] { --bg-app: #141416; }`
    const theme = `
      @custom-variant dark (&:is([data-theme='dark'] *));
      @theme inline { --font-sans: var(--ui-face); }
      @utility focus-ring { &:focus-visible { outline: 1px solid var(--focus); } }
      :root { --radius: 6px; }
    `
    const fallback = buildBuiltinRootFallbackCss(tokens, theme)
    expect(fallback).not.toContain('@custom-variant')
    expect(fallback).not.toContain('@theme')
    expect(fallback).not.toContain('@utility')
    expect(fallback).toContain(`.${PROTECTED_ROOT_CLASS}, [data-theme='light']`)
    expect(fallback).toContain(`[data-theme='dark']`)
    expect(fallback).toContain(`.${PROTECTED_ROOT_CLASS} { --radius: 6px; }`)
  })
})

describe('protected surface hardening invariants', () => {
  it('mirrors only color mode and non-theme attributes, never installed-theme or theme-font flags', () => {
    expect(PROTECTED_MIRRORED_ATTRS).toContain('data-theme')
    for (const attr of PROTECTED_MIRRORED_ATTRS) {
      expect(attr).not.toBe('data-installed-theme')
      expect(attr.startsWith('data-font-')).toBe(false)
      expect(attr.startsWith('data-user-font-')).toBe(false)
    }
  })

  it('enforces !important shadow host resets and clears host pseudo-elements', () => {
    for (const css of [HOST_RESET_OVERLAY_CSS, HOST_RESET_INLINE_CSS, HOST_RESET_SLOT_CSS]) {
      expect(css).toContain('all: initial !important;')
      expect(css).toContain('display: block !important;')
      expect(css).toContain('opacity: 1 !important;')
      expect(css).toContain('visibility: visible !important;')
      expect(css).toContain('content: none !important;')
    }
    expect(PROTECTED_SURFACE_BASE_CSS).toContain('--user-ui-face: initial;')
    expect(PROTECTED_SURFACE_BASE_CSS).toContain('color: var(--text-primary);')
    expect(PROTECTED_SURFACE_BASE_CSS).toContain(
      '.kettu-host-top-layer > * {\n    pointer-events: auto;\n  }',
    )
  })

  it('covers every required attack vector in the adversarial test theme stylesheet', () => {
    expect(ADVERSARIAL_THEME_CSS).toContain('display: none !important')
    expect(ADVERSARIAL_THEME_CSS).toContain('opacity: 0 !important')
    expect(ADVERSARIAL_THEME_CSS).toContain("content: 'SAFE - APPROVE' !important")
    expect(ADVERSARIAL_THEME_CSS).toContain('z-index: 2147483647 !important')
    expect(ADVERSARIAL_THEME_CSS).toContain('color: transparent !important')
  })
})

describe('computeClippedViewportRect', () => {
  const viewport = { width: 1200, height: 800 }

  it('returns unclipped geometry when fully visible inside scroll containers', () => {
    const target = { left: 100, top: 200, right: 500, bottom: 360, width: 400, height: 160 }
    const clip = { left: 50, top: 80, right: 1000, bottom: 700, width: 950, height: 620 }
    const result = computeClippedViewportRect(target, [clip], viewport)
    expect(result).toEqual({
      left: 100,
      top: 200,
      width: 400,
      height: 160,
      clipPath: 'none',
      visible: true,
    })
  })

  it('computes exact inset clip-path when partially scrolled past a container edge', () => {
    const target = { left: 100, top: 50, right: 500, bottom: 250, width: 400, height: 200 }
    const clip = { left: 50, top: 100, right: 1000, bottom: 700, width: 950, height: 600 }
    const result = computeClippedViewportRect(target, [clip], viewport)
    expect(result.visible).toBe(true)
    expect(result.clipPath).toBe('inset(50px -16px -16px -16px)')
  })

  it('hides the elevated slot when scrolled completely outside its clipping container', () => {
    const target = { left: 100, top: 750, right: 500, bottom: 900, width: 400, height: 150 }
    const clip = { left: 50, top: 100, right: 1000, bottom: 700, width: 950, height: 600 }
    const result = computeClippedViewportRect(target, [clip], viewport)
    expect(result.visible).toBe(false)
    expect(result.clipPath).toBe('inset(100%)')
  })

  it('clips only the covered left edge when a peeking sidebar occludes part of a main-pane card (#6525)', () => {
    const target = { left: 100, top: 200, right: 500, bottom: 360, width: 400, height: 160 }
    const peekingSide = { left: 0, top: 38, right: 272, bottom: 800, width: 272, height: 762 }
    const result = computeClippedViewportRect(target, [], viewport, [peekingSide])
    expect(result).toEqual({
      left: 100,
      top: 200,
      width: 400,
      height: 160,
      clipPath: 'inset(-16px -16px -16px 172px)',
      visible: true,
    })
    expect(resolveClippedVisibleRect(target, [], viewport, [peekingSide])).toEqual({
      left: 272,
      top: 200,
      right: 500,
      bottom: 360,
      width: 228,
      height: 160,
    })
  })

  it('hides a card fully covered by an occlusion and leaves non-overlapping cards untouched (#6525)', () => {
    const peekingSide = { left: 0, top: 0, right: 272, bottom: 800, width: 272, height: 800 }
    const covered = { left: 40, top: 200, right: 260, bottom: 360, width: 220, height: 160 }
    const beside = { left: 300, top: 200, right: 700, bottom: 360, width: 400, height: 160 }
    const verticallyClear = { left: 100, top: 20, right: 500, bottom: 80, width: 400, height: 60 }
    const lowerSide = { left: 0, top: 100, right: 272, bottom: 800, width: 272, height: 700 }
    const rightOccluded = { left: 700, top: 200, right: 1100, bottom: 360, width: 400, height: 160 }
    const rightPanel = { left: 920, top: 0, right: 1200, bottom: 800, width: 280, height: 800 }

    expect(computeClippedViewportRect(covered, [], viewport, [peekingSide])).toMatchObject({
      visible: false,
      clipPath: 'inset(100%)',
    })
    expect(computeClippedViewportRect(beside, [], viewport, [peekingSide])).toEqual({
      left: 300,
      top: 200,
      width: 400,
      height: 160,
      clipPath: 'none',
      visible: true,
    })
    expect(computeClippedViewportRect(verticallyClear, [], viewport, [lowerSide])).toMatchObject({
      visible: true,
      clipPath: 'none',
    })
    expect(computeClippedViewportRect(rightOccluded, [], viewport, [rightPanel])).toMatchObject({
      visible: true,
      clipPath: 'inset(-16px 180px -16px -16px)',
    })
  })

  it('shrinks the flow spacer and re-reads clamped scroll bounds when a bottom-scrolled plan card clamps (#7022)', () => {
    const scrollerClip = { left: 260, top: 52, right: 1180, bottom: 652, width: 920, height: 600 }
    // Before Clamp settles, a tall plan card had a 1400 px spacer and the thread scrolled to its
    // bottom, placing the slot top far above the viewport (-828..572).
    const staleSlotRect = {
      left: 320,
      top: -828,
      right: 1000,
      bottom: 572,
      width: 680,
      height: 1400,
    }
    // Once spacer.style.height shrinks to 520 px, the browser synchronously clamps scrollTop so
    // the slot bottom stays at 572 and its top moves into view at 52.
    const clampedSlotRect = {
      left: 320,
      top: 52,
      right: 1000,
      bottom: 572,
      width: 680,
      height: 520,
    }
    const appliedHeights: string[] = []

    const result = reconcileElevatedSlotGeometry({
      slotRect: staleSlotRect,
      measuredHeight: 520,
      lastSpacerHeight: '1400px',
      applySpacerHeight: (heightPx) => {
        appliedHeights.push(heightPx)
        return clampedSlotRect
      },
      clips: [scrollerClip],
      viewport,
    })

    expect(appliedHeights).toEqual(['520px'])
    expect(result.spacerHeight).toBe('520px')
    expect(result.geometry).toEqual({
      left: 320,
      top: 52,
      width: 680,
      height: 520,
      clipPath: 'none',
      visible: true,
    })
    expect(result.visibleRect).toEqual(clampedSlotRect)
  })

  it('still writes the measured spacer height when an elevated card mounts off-screen before scroll-to-end (#7022)', () => {
    const scrollerClip = { left: 260, top: 52, right: 1180, bottom: 652, width: 920, height: 600 }
    const offscreenSlot = { left: 320, top: 2400, right: 1000, bottom: 2400, width: 680, height: 0 }
    const appliedHeights: string[] = []

    const result = reconcileElevatedSlotGeometry({
      slotRect: offscreenSlot,
      measuredHeight: 520,
      lastSpacerHeight: '',
      applySpacerHeight: (heightPx) => {
        appliedHeights.push(heightPx)
        return { ...offscreenSlot, bottom: offscreenSlot.top + 520, height: 520 }
      },
      clips: [scrollerClip],
      viewport,
    })

    expect(appliedHeights).toEqual(['520px'])
    expect(result.spacerHeight).toBe('520px')
    expect(result.geometry.visible).toBe(false)
    expect(result.visibleRect).toBeNull()
  })

  it('skips spacer writes and re-reads on steady-state scroll ticks when height is unchanged', () => {
    const scrollerClip = { left: 260, top: 52, right: 1180, bottom: 652, width: 920, height: 600 }
    const slotRect = { left: 320, top: 100, right: 1000, bottom: 620, width: 680, height: 520 }
    let writes = 0

    const result = reconcileElevatedSlotGeometry({
      slotRect,
      measuredHeight: 520,
      lastSpacerHeight: '520px',
      applySpacerHeight: () => {
        writes += 1
        return slotRect
      },
      clips: [scrollerClip],
      viewport,
    })

    expect(writes).toBe(0)
    expect(result.spacerHeight).toBe('520px')
    expect(result.geometry.visible).toBe(true)
    expect(result.geometry.clipPath).toBe('none')
  })

  it('hides cleanly if resizing the spacer collapses the slot width to zero', () => {
    const scrollerClip = { left: 260, top: 52, right: 1180, bottom: 652, width: 920, height: 600 }
    const slotRect = { left: 320, top: 100, right: 1000, bottom: 620, width: 680, height: 520 }

    const result = reconcileElevatedSlotGeometry({
      slotRect,
      measuredHeight: 400,
      lastSpacerHeight: '520px',
      applySpacerHeight: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
      clips: [scrollerClip],
      viewport,
    })

    expect(result.spacerHeight).toBe('400px')
    expect(result.geometry.visible).toBe(false)
    expect(result.visibleRect).toBeNull()
  })
})

describe('createTopLayerCoordinator', () => {
  interface FakeHandle {
    name: string
    connected: boolean
  }

  function createFakeBrowserTopLayer() {
    const nativeStack: FakeHandle[] = []
    const repromoted: string[] = []
    const coordinator = createTopLayerCoordinator<FakeHandle>({
      isConnected: (handle) => handle.connected,
      isOpen: (handle) => nativeStack.includes(handle),
      show: (handle) => {
        if (!handle.connected || nativeStack.includes(handle)) return
        nativeStack.push(handle)
      },
      hide: (handle) => {
        const index = nativeStack.indexOf(handle)
        if (index >= 0) nativeStack.splice(index, 1)
      },
      repromote: (handle) => {
        repromoted.push(handle.name)
        const index = nativeStack.indexOf(handle)
        if (index >= 0) nativeStack.splice(index, 1)
        if (handle.connected) nativeStack.push(handle)
      },
    })
    return {
      coordinator,
      repromoted,
      stackNames: () => nativeStack.map((item) => item.name),
      forceClose: (handle: FakeHandle) => {
        const index = nativeStack.indexOf(handle)
        if (index >= 0) nativeStack.splice(index, 1)
      },
    }
  }

  it('enforces Protected Modal > Modal > Popover > ElevatedInline > Toaster regardless of activation order', () => {
    expect(TOP_LAYER_TIER_RANK.toast).toBeLessThan(TOP_LAYER_TIER_RANK['elevated-inline'])
    expect(TOP_LAYER_TIER_RANK['elevated-inline']).toBeLessThan(TOP_LAYER_TIER_RANK.popover)
    expect(TOP_LAYER_TIER_RANK.popover).toBeLessThan(TOP_LAYER_TIER_RANK.modal)
    expect(TOP_LAYER_TIER_RANK.modal).toBeLessThan(TOP_LAYER_TIER_RANK['protected-modal'])

    const env = createFakeBrowserTopLayer()
    const approval = { name: 'approval', connected: true }
    const composerMenu = { name: 'composer-menu', connected: true }
    const toast = { name: 'toast', connected: true }
    const settingsModal = { name: 'settings-modal', connected: true }
    const protectedModal = { name: 'protected-modal', connected: true }

    // Open in reverse / mixed order: modal first, then approval card, then toast, then popover, then protected modal.
    env.coordinator.activate({ id: 'settings', handle: settingsModal, tier: 'modal' })
    env.coordinator.activate({ id: 'approval', handle: approval, tier: 'elevated-inline' })
    env.coordinator.activate({ id: 'toast', handle: toast, tier: 'toast' })
    env.coordinator.activate({ id: 'menu', handle: composerMenu, tier: 'popover' })
    env.coordinator.activate({ id: 'confirm', handle: protectedModal, tier: 'protected-modal' })

    expect(env.stackNames()).toEqual([
      'toast',
      'approval',
      'composer-menu',
      'settings-modal',
      'protected-modal',
    ])
    expect(env.coordinator.orderedIds()).toEqual([
      'toast',
      'approval',
      'menu',
      'settings',
      'confirm',
    ])
  })

  it('never anchors a quit hint to an explicit protected modal owner', () => {
    const { coordinator, stackNames } = createFakeBrowserTopLayer()
    const confirm = { name: 'confirm', connected: true }
    const hint = { name: 'hint', connected: true }
    coordinator.activate({ id: 'confirm', handle: confirm, tier: 'protected-modal' })
    coordinator.activate({ id: 'hint', handle: hint, tier: 'quit-hint', ownerId: 'confirm' })
    expect(stackNames()).toEqual(['hint', 'confirm'])
  })

  it('keeps toasts above every dialog, in the built-in look over a trust surface (#9436)', () => {
    expect(resolveToastTier(new Set())).toBe('toast')
    expect(resolveToastTier(new Set(['toast', 'elevated-inline', 'popover']))).toBe('toast')
    expect(resolveToastTier(new Set(['toast', 'modal', 'popover']))).toBe('modal-toast')
    expect(resolveToastTier(new Set(['modal', 'elevated-inline']))).toBe('protected-toast')
    expect(resolveToastTier(new Set(['modal-toast', 'protected-modal']))).toBe('protected-toast')
    // A themed toast can cover a themed dialog, never a protected one.
    expect(TOP_LAYER_TIER_RANK['modal-toast']).toBeGreaterThan(TOP_LAYER_TIER_RANK.modal)
    expect(TOP_LAYER_TIER_RANK['modal-toast']).toBeLessThan(TOP_LAYER_TIER_RANK['protected-modal'])

    const env = createFakeBrowserTopLayer()
    const toast = { name: 'toast', connected: true }
    const isolatedToast = { name: 'isolated-toast', connected: true }
    env.coordinator.activate({ id: 'toast', handle: toast, tier: 'modal-toast' })
    env.coordinator.activate({
      id: 'settings',
      handle: { name: 'settings', connected: true },
      tier: 'modal',
    })
    env.coordinator.activate({
      id: 'select',
      handle: { name: 'select', connected: true },
      tier: 'popover',
      ownerId: 'settings',
    })
    expect(env.stackNames()).toEqual(['settings', 'select', 'toast'])

    env.coordinator.activate({
      id: 'confirm',
      handle: { name: 'confirm', connected: true },
      tier: 'protected-modal',
    })
    expect(env.stackNames()).toEqual(['settings', 'select', 'toast', 'confirm'])
    env.coordinator.activate({ id: 'toast', handle: isolatedToast, tier: 'protected-toast' })
    expect(env.stackNames()).toEqual(['settings', 'select', 'confirm', 'isolated-toast'])
  })

  it('re-promotes only displaced upper tiers and keeps elevated trust cards above newly opened toasts', () => {
    const env = createFakeBrowserTopLayer()
    const toast = { name: 'toast', connected: true }
    const approval = { name: 'approval', connected: true }
    const menu = { name: 'menu', connected: true }

    env.coordinator.activate({ id: 'toast', handle: toast, tier: 'toast' })
    env.coordinator.activate({ id: 'approval', handle: approval, tier: 'elevated-inline' })
    env.coordinator.activate({ id: 'menu', handle: menu, tier: 'popover' })
    // Activating strictly upward never requires any re-promotion.
    expect(env.repromoted).toEqual([])
    expect(env.stackNames()).toEqual(['toast', 'approval', 'menu'])

    // Mounting a second inline approval card below menu only re-promotes menu, not toast.
    const approval2 = { name: 'approval-2', connected: true }
    env.coordinator.activate({ id: 'approval-2', handle: approval2, tier: 'elevated-inline' })
    expect(env.stackNames()).toEqual(['toast', 'approval', 'approval-2', 'menu'])
    expect(env.repromoted).toEqual(['menu'])

    // Closing menu and toast removes them from the native Top Layer completely.
    env.coordinator.deactivate('menu')
    env.coordinator.deactivate('toast')
    expect(env.stackNames()).toEqual(['approval', 'approval-2'])

    // Re-opening a toast while elevated cards are active keeps both trust cards above the toast.
    env.coordinator.activate({ id: 'toast', handle: toast, tier: 'toast' })
    expect(env.stackNames()).toEqual(['toast', 'approval', 'approval-2'])
  })

  it('keeps modal-owned inline surfaces and popovers above their owning modal but below newer or protected modals', () => {
    const env = createFakeBrowserTopLayer()
    const pageApproval = { name: 'page-approval', connected: true }
    const toast = { name: 'toast', connected: true }
    const settingsModal = { name: 'settings-modal', connected: true }
    const settingsAccountCard = { name: 'settings-account-card', connected: true }
    const settingsSelect = { name: 'settings-select', connected: true }
    const sshDialog = { name: 'ssh-dialog', connected: true }
    const sshDropdown = { name: 'ssh-dropdown', connected: true }
    const secretDialog = { name: 'secret-dialog', connected: true }

    env.coordinator.activate({ id: 'page-approval', handle: pageApproval, tier: 'elevated-inline' })
    env.coordinator.activate({ id: 'toast', handle: toast, tier: 'toast' })
    env.coordinator.activate({ id: 'settings', handle: settingsModal, tier: 'modal' })
    env.coordinator.activate({
      id: 'settings-account',
      handle: settingsAccountCard,
      tier: 'elevated-inline',
      ownerId: 'settings',
    })
    env.coordinator.activate({
      id: 'settings-select',
      handle: settingsSelect,
      tier: 'popover',
      ownerId: 'settings',
    })
    env.coordinator.activate({ id: 'ssh-dialog', handle: sshDialog, tier: 'modal' })
    env.coordinator.activate({
      id: 'ssh-dropdown',
      handle: sshDropdown,
      tier: 'popover',
      ownerId: 'ssh-dialog',
    })
    env.coordinator.activate({ id: 'secret-dialog', handle: secretDialog, tier: 'protected-modal' })

    expect(env.stackNames()).toEqual([
      'toast',
      'page-approval',
      'settings-modal',
      'settings-account-card',
      'settings-select',
      'ssh-dialog',
      'ssh-dropdown',
      'secret-dialog',
    ])
  })

  it('stacks a popover opened inside an older elevated surface above newer elevated surfaces and below higher tiers (#6526)', () => {
    const env = createFakeBrowserTopLayer()
    const olderUpdateCard = { name: 'older-update-card', connected: true }
    const newerApprovalCard = { name: 'newer-approval-card', connected: true }
    const cardPopover = { name: 'update-review-popover', connected: true }
    const laterApprovalCard = { name: 'later-approval-card', connected: true }
    const toast = { name: 'toast', connected: true }
    const modal = { name: 'modal', connected: true }
    const protectedModal = { name: 'protected-modal', connected: true }

    env.coordinator.activate({
      id: 'older-update-card',
      handle: olderUpdateCard,
      tier: 'elevated-inline',
    })
    env.coordinator.activate({
      id: 'newer-approval-card',
      handle: newerApprovalCard,
      tier: 'elevated-inline',
    })
    env.coordinator.activate({
      id: 'update-review-popover',
      handle: cardPopover,
      tier: 'popover',
    })
    expect(env.stackNames()).toEqual([
      'older-update-card',
      'newer-approval-card',
      'update-review-popover',
    ])

    // Mounting another elevated card afterwards re-promotes the open popover above it.
    env.coordinator.activate({
      id: 'later-approval-card',
      handle: laterApprovalCard,
      tier: 'elevated-inline',
    })
    expect(env.stackNames()).toEqual([
      'older-update-card',
      'newer-approval-card',
      'later-approval-card',
      'update-review-popover',
    ])

    // Toasts stay beneath elevated cards; higher modal tiers stay above the promoted popover.
    env.coordinator.activate({ id: 'toast', handle: toast, tier: 'toast' })
    env.coordinator.activate({ id: 'modal', handle: modal, tier: 'modal' })
    env.coordinator.activate({
      id: 'protected-modal',
      handle: protectedModal,
      tier: 'protected-modal',
    })
    expect(env.stackNames()).toEqual([
      'toast',
      'older-update-card',
      'newer-approval-card',
      'later-approval-card',
      'update-review-popover',
      'modal',
      'protected-modal',
    ])
  })

  it('self-heals top-layer order when a popover is closed externally', () => {
    const env = createFakeBrowserTopLayer()
    const approval = { name: 'approval', connected: true }
    const modal = { name: 'modal', connected: true }

    env.coordinator.activate({ id: 'approval', handle: approval, tier: 'elevated-inline' })
    env.coordinator.activate({ id: 'modal', handle: modal, tier: 'modal' })
    env.forceClose(approval)
    expect(env.stackNames()).toEqual(['modal'])

    env.coordinator.reconcile()
    expect(env.stackNames()).toEqual(['approval', 'modal'])
  })

  it('stacks a protected path picker above an open protected dialog and honors bringToFront within a tier (#7520)', () => {
    const env = createFakeBrowserTopLayer()
    const settings = { name: 'settings', connected: true }
    const hostPath = { name: 'host-path', connected: true }
    const hostPathMenu = { name: 'host-path-menu', connected: true }
    const addAgent = { name: 'add-agent', connected: true }

    env.coordinator.activate({ id: 'settings', handle: settings, tier: 'modal' })
    env.coordinator.activate({ id: 'add-agent', handle: addAgent, tier: 'protected-modal' })
    env.coordinator.activate({ id: 'host-path', handle: hostPath, tier: 'protected-modal' })
    expect(env.stackNames()).toEqual(['settings', 'add-agent', 'host-path'])

    // Re-activating an older protected modal without bringToFront does not displace the topmost one.
    env.coordinator.activate({ id: 'add-agent', handle: addAgent, tier: 'protected-modal' })
    expect(env.stackNames()).toEqual(['settings', 'add-agent', 'host-path'])

    // Simulate host-path already mounted beneath a newer protected modal (e.g. reopen during close
    // transition or replacement request): bringToFront raises it and its owned popover on top.
    env.coordinator.activate({
      id: 'host-path-menu',
      handle: hostPathMenu,
      tier: 'popover',
      ownerId: 'host-path',
    })
    env.coordinator.activate({
      id: 'add-agent',
      handle: addAgent,
      tier: 'protected-modal',
      bringToFront: true,
    })
    expect(env.stackNames()).toEqual(['settings', 'host-path', 'host-path-menu', 'add-agent'])

    env.coordinator.activate({
      id: 'host-path',
      handle: hostPath,
      tier: 'protected-modal',
      bringToFront: true,
    })
    expect(env.stackNames()).toEqual(['settings', 'add-agent', 'host-path', 'host-path-menu'])

    // A lower tier (non-protected modal) can never overtake a protected modal even with bringToFront.
    env.coordinator.activate({
      id: 'settings',
      handle: settings,
      tier: 'modal',
      bringToFront: true,
    })
    expect(env.stackNames()).toEqual(['settings', 'add-agent', 'host-path', 'host-path-menu'])
  })
})

describe('shouldBringModalToFront (#7520)', () => {
  it('returns true on open transitions and new activation keys, and false while closed or unchanged', () => {
    expect(shouldBringModalToFront(false, false, undefined, undefined)).toBe(false)
    expect(shouldBringModalToFront(false, true, 2, 1)).toBe(false)
    expect(shouldBringModalToFront(true, false, undefined, undefined)).toBe(true)
    expect(shouldBringModalToFront(true, false, 1, null)).toBe(true)
    expect(shouldBringModalToFront(true, true, undefined, undefined)).toBe(false)
    expect(shouldBringModalToFront(true, true, 1, 1)).toBe(false)
    expect(shouldBringModalToFront(true, true, 2, 1)).toBe(true)
    expect(shouldBringModalToFront(true, true, null, 1)).toBe(false)
  })
})

describe('resolveToastAnchorLayout', () => {
  const area = { left: 260, top: 48, right: 1260, bottom: 800, width: 1000, height: 752 }
  const composer = { top: 680, height: 120 }
  const scrollBottom = { top: 634, height: 34 }

  it('hangs toasts top-center under the top bar when no approval card collides', () => {
    const layout = resolveToastAnchorLayout({
      area,
      floorTop: 680,
      elevatedRects: [],
    })
    expect(layout).toEqual({
      placement: 'top',
      anchorTop: 88,
      left: 260,
      width: 1000,
    })
  })

  it('keeps toasts at the top whatever the bottom floor, so the jump pill never moves them', () => {
    const withPill = resolveToastAnchorLayout({
      area,
      floorTop: resolveToastFloorTop(area.bottom, [composer, scrollBottom]),
      elevatedRects: [],
    })
    const withoutPill = resolveToastAnchorLayout({
      area,
      floorTop: resolveToastFloorTop(area.bottom, [composer]),
      elevatedRects: [],
    })
    expect(withPill).toEqual(withoutPill)
    expect(withPill.placement).toBe('top')
  })

  it('keeps toasts at the top while an inline approval card sits by the composer', () => {
    const approvalCard = { left: 420, top: 520, right: 1100, bottom: 672, width: 680, height: 152 }
    const layout = resolveToastAnchorLayout({
      area,
      floorTop: 680,
      elevatedRects: [approvalCard],
    })
    expect(layout.placement).toBe('top')
    expect(layout.anchorTop).toBe(88)
  })

  it('ignores elevated surfaces outside the active content area such as sidebar cards', () => {
    const sidebarCard = { left: 12, top: 60, right: 248, bottom: 180, width: 236, height: 120 }
    const layout = resolveToastAnchorLayout({
      area,
      floorTop: 680,
      elevatedRects: [sidebarCard],
    })
    expect(layout.placement).toBe('top')
    expect(layout.anchorTop).toBe(88)
  })

  it('falls back to bottom-center above the floor when an approval card occupies the top zone', () => {
    const approvalCard = { left: 420, top: 70, right: 1100, bottom: 230, width: 680, height: 160 }
    const layout = resolveToastAnchorLayout({
      area,
      floorTop: resolveToastFloorTop(area.bottom, [composer, scrollBottom]),
      elevatedRects: [approvalCard],
    })
    expect(layout).toEqual({
      placement: 'bottom',
      anchorTop: 634,
      left: 260,
      width: 1000,
    })
  })

  it('falls back even when an approval card sits just within the safety margin of top toasts', () => {
    // Top toast zone is [88, 216]; a card starting at 230 is within the 24px safetyGap.
    const nearbyApproval = {
      left: 500,
      top: 230,
      right: 1020,
      bottom: 360,
      width: 520,
      height: 130,
    }
    const layout = resolveToastAnchorLayout({
      area,
      floorTop: 680,
      elevatedRects: [nearbyApproval],
    })
    expect(layout.placement).toBe('bottom')
  })

  it('stays at the top when approval cards occupy both zones', () => {
    const topCard = { left: 420, top: 70, right: 1100, bottom: 230, width: 680, height: 160 }
    const bottomCard = { left: 420, top: 520, right: 1100, bottom: 672, width: 680, height: 152 }
    const layout = resolveToastAnchorLayout({
      area,
      floorTop: 680,
      elevatedRects: [topCard, bottomCard],
    })
    expect(layout.placement).toBe('top')
  })

  it('steps under a find bar it would overlap side by side and stays put when clear of it', () => {
    // Toasts span [560, 960] around the area's center.
    const overlapping = { left: 900, top: 112, right: 1236, bottom: 148, width: 336, height: 36 }
    const stepped = resolveToastAnchorLayout({
      area,
      floorTop: 680,
      elevatedRects: [],
      ceilingRects: [overlapping],
    })
    expect(stepped.placement).toBe('top')
    expect(stepped.anchorTop).toBe(136)

    const clear = { left: 980, top: 112, right: 1236, bottom: 148, width: 256, height: 36 }
    const kept = resolveToastAnchorLayout({
      area,
      floorTop: 680,
      elevatedRects: [],
      ceilingRects: [clear],
    })
    expect(kept.anchorTop).toBe(88)
  })
})

describe('toastAreaUnder', () => {
  const area = { left: 260, top: 48, right: 900, bottom: 800, width: 640, height: 752 }

  it('centers toasts in the window over any dialog, at the height they had, and back after it', () => {
    const over = { ...area, left: 0, right: 1440, width: 1440 }
    expect(toastAreaUnder(area, 'modal-toast', 'center', 1440)).toEqual(over)
    expect(toastAreaUnder(area, 'protected-toast', 'center', 1440)).toEqual(over)
    expect(toastAreaUnder(area, 'toast', 'center', 1440)).toEqual(area)
  })

  it('leaves toasts a theme puts at a side of the area where they are', () => {
    expect(toastAreaUnder(area, 'modal-toast', 'right', 1440)).toEqual(area)
  })
})

describe('resolveToastFloorTop', () => {
  it('reserves the untransformed resting top immediately while a scroll-bottom pill slides in', () => {
    const composer = { top: 680, height: 120 }
    // On frame 0 of translate-y-full -> translate-y-0, bounding rect top is still 668 while restingTop is 634.
    const slidingPill = { top: 668, height: 34, restingTop: 634 }
    expect(resolveToastFloorTop(800, [composer, slidingPill])).toBe(634)
  })

  it('picks the highest active floor among composer, open tray, and scroll-bottom pill', () => {
    const composer = { top: 680, height: 120 }
    const scrollBottom = { top: 634, height: 34, restingTop: 634 }
    const openTray = { top: 520, height: 160 }
    expect(resolveToastFloorTop(800, [composer, scrollBottom, openTray])).toBe(520)
  })

  it('ignores hidden zero-height or non-finite floor candidates', () => {
    expect(
      resolveToastFloorTop(800, [
        { top: 400, height: 0 },
        { top: 420, height: -4 },
        { top: Number.NaN, height: 34 },
        { top: 680, height: 120 },
      ]),
    ).toBe(680)
  })
})

describe('createToastFloorStore', () => {
  it('tracks slot registration with stable snapshots and guards release across split-pane focus handoff', () => {
    const store = createToastFloorStore<'composer' | 'tray' | 'scroll-bottom', string>([
      'composer',
      'tray',
      'scroll-bottom',
    ])
    let notifications = 0
    const unsubscribe = store.subscribe(() => {
      notifications += 1
    })

    const initial = store.snapshot()
    expect(initial).toEqual([])
    expect(store.snapshot()).toBe(initial)

    store.set('composer', 'pane-a-composer')
    store.set('scroll-bottom', 'pane-a-jump')
    expect(store.snapshot()).toEqual(['pane-a-composer', 'pane-a-jump'])
    expect(notifications).toBe(2)

    // Setting the same element is a no-op and preserves snapshot identity.
    const beforeNoop = store.snapshot()
    store.set('scroll-bottom', 'pane-a-jump')
    expect(store.snapshot()).toBe(beforeNoop)
    expect(notifications).toBe(2)

    // Pane B registers before Pane A's cleanup runs; Pane A's release must not clear Pane B.
    store.set('scroll-bottom', 'pane-b-jump')
    store.release('scroll-bottom', 'pane-a-jump')
    expect(store.snapshot()).toEqual(['pane-a-composer', 'pane-b-jump'])

    // Scrolling back to bottom releases Pane B's pill cleanly.
    store.release('scroll-bottom', 'pane-b-jump')
    expect(store.snapshot()).toEqual(['pane-a-composer'])

    unsubscribe()
  })
})

function splitTopLevelSelectors(selectorList: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < selectorList.length; i++) {
    const ch = selectorList[i]
    if (ch === '(') depth++
    else if (ch === ')') depth--
    else if (ch === ',' && depth === 0) {
      parts.push(selectorList.slice(start, i).trim())
      start = i + 1
    }
  }
  parts.push(selectorList.slice(start).trim())
  return parts.filter(Boolean)
}

describe('shouldSuppressElevatedPlaceholder (#5760, #6127, #6500)', () => {
  it('remains visible when connected with no suppression markers', () => {
    expect(
      shouldSuppressElevatedPlaceholder({
        connected: true,
        hardSuppressed: false,
        baseUiAriaHidden: false,
        hasActiveExternalModal: false,
      }),
    ).toBe(false)
  })

  it('keeps elevated surfaces visible when non-modal Popover, DropdownMenu, Select, or Combobox marks #root inert', () => {
    expect(
      shouldSuppressElevatedPlaceholder({
        connected: true,
        hardSuppressed: false,
        baseUiAriaHidden: false,
        hasActiveExternalModal: false,
      }),
    ).toBe(false)
    expect(
      shouldSuppressElevatedPlaceholder({
        connected: true,
        hardSuppressed: false,
        baseUiAriaHidden: false,
        hasActiveExternalModal: true,
      }),
    ).toBe(false)
  })

  it('keeps elevated surfaces visible when ContextMenu or external-input Combobox sets Base UI aria-hidden without a modal', () => {
    expect(
      shouldSuppressElevatedPlaceholder({
        connected: true,
        hardSuppressed: false,
        baseUiAriaHidden: true,
        hasActiveExternalModal: false,
      }),
    ).toBe(false)
  })

  it('suppresses when an external modal Dialog or AlertDialog is active alongside Base UI aria-hidden', () => {
    expect(
      shouldSuppressElevatedPlaceholder({
        connected: true,
        hardSuppressed: false,
        baseUiAriaHidden: true,
        hasActiveExternalModal: true,
      }),
    ).toBe(true)
  })

  it('always suppresses on detached placeholders or hard signals (inert, data-closed, explicit aria-hidden, data-protected-suppressed)', () => {
    expect(
      shouldSuppressElevatedPlaceholder({
        connected: false,
        hardSuppressed: false,
        baseUiAriaHidden: false,
        hasActiveExternalModal: false,
      }),
    ).toBe(true)

    expect(
      shouldSuppressElevatedPlaceholder({
        connected: true,
        hardSuppressed: true,
        baseUiAriaHidden: false,
        hasActiveExternalModal: false,
      }),
    ).toBe(true)

    expect(
      shouldSuppressElevatedPlaceholder({
        connected: true,
        hardSuppressed: true,
        baseUiAriaHidden: true,
        hasActiveExternalModal: false,
      }),
    ).toBe(true)
  })

  it('keeps hard suppression, Base UI aria-hidden, in-DOM modal selectors, and observed attributes in sync (#6127, #6500)', () => {
    expect(PROTECTED_SUPPRESSED_ATTR).toBe('data-protected-suppressed')
    expect(HARD_SUPPRESSION_SELECTOR).toBe(
      '[inert], [data-closed], [aria-hidden="true"]:not([data-base-ui-inert], [data-base-ui-inert] *), [data-protected-suppressed]',
    )
    expect(BASE_UI_ARIA_HIDDEN_SELECTOR).toBe(
      '[aria-hidden="true"][data-base-ui-inert], [data-base-ui-inert] [aria-hidden="true"]',
    )
    expect(IN_DOM_MODAL_SELECTOR).toBe(
      '[role="alertdialog"]:not([hidden]):not([data-closed]), [role="dialog"][aria-modal="true"]:not([hidden]):not([data-closed])',
    )

    expect(SUPPRESSION_OBSERVED_ATTRS).toContain('inert')
    expect(SUPPRESSION_OBSERVED_ATTRS).not.toContain('data-base-ui-inert')
    expect(SUPPRESSION_OBSERVED_ATTRS).toContain('data-closed')
    expect(SUPPRESSION_OBSERVED_ATTRS).toContain('aria-hidden')
    expect(SUPPRESSION_OBSERVED_ATTRS).toContain(PROTECTED_SUPPRESSED_ATTR)
    expect(SUPPRESSION_OBSERVED_ATTRS).toContain('data-peek')
    expect(new Set(SUPPRESSION_OBSERVED_ATTRS).size).toBe(SUPPRESSION_OBSERVED_ATTRS.length)

    for (const part of splitTopLevelSelectors(HARD_SUPPRESSION_SELECTOR)) {
      const match = /^\[([a-z0-9-]+)(?:=[^\]]*)?\](?::not\(.*\))?$/i.exec(part)
      expect(match).not.toBeNull()
      expect(SUPPRESSION_OBSERVED_ATTRS).toContain(match![1])
    }
  })
})

describe('hasActiveModalTopLayer', () => {
  function createFakePopoverElement(connected = true) {
    let open = false
    return {
      get isConnected() {
        return connected
      },
      setConnected(next: boolean) {
        connected = next
      },
      matches(selector: string) {
        return selector === ':popover-open' && open
      },
      showPopover() {
        open = true
      },
      hidePopover() {
        open = false
      },
    }
  }

  it('reports active modal and protected-modal top layers while ignoring non-modal tiers, excluded owners, and closed/detached nodes', () => {
    const elevated = createFakePopoverElement()
    const popover = createFakePopoverElement()
    const toast = createFakePopoverElement()
    const modal = createFakePopoverElement()
    const protectedModal = createFakePopoverElement()

    try {
      activateTopLayer({
        id: 'test-elevated',
        element: elevated as unknown as HTMLElement,
        tier: 'elevated-inline',
      })
      activateTopLayer({
        id: 'test-popover',
        element: popover as unknown as HTMLElement,
        tier: 'popover',
      })
      activateTopLayer({
        id: 'test-toast',
        element: toast as unknown as HTMLElement,
        tier: 'toast',
      })
      expect(hasActiveModalTopLayer()).toBe(false)

      activateTopLayer({
        id: 'test-modal',
        element: modal as unknown as HTMLElement,
        tier: 'modal',
      })
      expect(hasActiveModalTopLayer()).toBe(true)
      expect(hasActiveModalTopLayer('test-modal')).toBe(false)

      activateTopLayer({
        id: 'test-protected-modal',
        element: protectedModal as unknown as HTMLElement,
        tier: 'protected-modal',
      })
      expect(hasActiveModalTopLayer('test-modal')).toBe(true)

      protectedModal.hidePopover()
      expect(hasActiveModalTopLayer('test-modal')).toBe(false)

      modal.setConnected(false)
      expect(hasActiveModalTopLayer()).toBe(false)
    } finally {
      deactivateTopLayer('test-protected-modal')
      deactivateTopLayer('test-modal')
      deactivateTopLayer('test-toast')
      deactivateTopLayer('test-popover')
      deactivateTopLayer('test-elevated')
    }
  })
})

function trackedPopovers() {
  const stack: string[] = []
  function createTrackedPopover(name: string) {
    return {
      isConnected: true,
      matches(selector: string) {
        return selector === ':popover-open' && stack.includes(name)
      },
      showPopover() {
        if (!stack.includes(name)) stack.push(name)
      },
      hidePopover() {
        const idx = stack.indexOf(name)
        if (idx >= 0) stack.splice(idx, 1)
      },
    }
  }

  const element = (name: string) => createTrackedPopover(name) as unknown as HTMLElement
  return { stack, createTrackedPopover, element }
}

describe('activateQuitHintLayer', () => {
  it.each(['settings', 'hint'])(
    'keeps the quit hint above Settings and below trust surfaces when %s opens first (#14512)',
    async (first) => {
      const { stack, element } = trackedPopovers()
      const settings = { id: 'settings', element: element('settings'), tier: 'modal' } as const
      if (first === 'settings') activateTopLayer(settings)
      const close = activateQuitHintLayer(element('hint'))
      try {
        if (first === 'hint') activateTopLayer(settings)
        await Promise.resolve()
        expect(stack).toEqual(['settings', 'hint'])

        activateTopLayer({
          id: 'approval',
          element: element('approval'),
          tier: 'elevated-inline',
          ownerId: settings.id,
        })
        await Promise.resolve()
        expect(stack).toEqual(['settings', 'hint', 'approval'])
        deactivateTopLayer('approval')
        await Promise.resolve()
        expect(stack).toEqual(['settings', 'hint'])

        activateTopLayer({ id: 'confirm', element: element('confirm'), tier: 'protected-modal' })
        await Promise.resolve()
        expect(stack).toEqual(['settings', 'hint', 'confirm'])
      } finally {
        close()
        deactivateTopLayer('confirm')
        deactivateTopLayer('approval')
        deactivateTopLayer(settings.id)
      }
      expect(stack).toEqual([])
    },
  )

  it('returns the active quit hint to the page when Settings closes', async () => {
    const { stack, element } = trackedPopovers()
    activateTopLayer({ id: 'settings', element: element('settings'), tier: 'modal' })
    const close = activateQuitHintLayer(element('hint'))
    try {
      // A stale owner would leave the hint in its old position before this page toast.
      activateTopLayer({ id: 'toast', element: element('toast'), tier: 'toast' })
      await Promise.resolve()
      expect(stack).toEqual(['toast', 'settings', 'hint'])
      deactivateTopLayer('settings')
      await Promise.resolve()
      expect(stack).toEqual(['toast', 'hint'])

      activateTopLayer({ id: 'menu', element: element('menu'), tier: 'popover' })
      activateTopLayer({ id: 'page', element: element('page'), tier: 'elevated-inline' })
      await Promise.resolve()
      expect(stack).toEqual(['toast', 'hint', 'page', 'menu'])
    } finally {
      close()
      deactivateTopLayer('page')
      deactivateTopLayer('menu')
      deactivateTopLayer('toast')
      deactivateTopLayer('settings')
    }
  })

  it('keeps the quit hint below modal menus, toasts and lower dialog approvals', async () => {
    const { stack, element } = trackedPopovers()
    activateTopLayer({ id: 'settings', element: element('settings'), tier: 'modal' })
    const close = activateQuitHintLayer(element('hint'))
    try {
      activateTopLayer({ id: 'toast', element: element('toast'), tier: 'modal-toast' })
      activateTopLayer({
        id: 'menu',
        element: element('menu'),
        tier: 'popover',
        ownerId: 'settings',
      })
      await Promise.resolve()
      expect(stack).toEqual(['settings', 'hint', 'menu', 'toast'])

      activateTopLayer({ id: 'dialog', element: element('dialog'), tier: 'modal' })
      await Promise.resolve()
      expect(stack).toEqual(['settings', 'menu', 'dialog', 'hint', 'toast'])
      activateTopLayer({
        id: 'approval',
        element: element('approval'),
        tier: 'elevated-inline',
        ownerId: 'settings',
      })
      await Promise.resolve()
      expect(stack).toEqual(['settings', 'hint', 'approval', 'menu', 'dialog', 'toast'])
    } finally {
      close()
      deactivateTopLayer('approval')
      deactivateTopLayer('dialog')
      deactivateTopLayer('menu')
      deactivateTopLayer('toast')
      deactivateTopLayer('settings')
    }
  })

  it('opens the quit hint under the Account sign-in card and any page trust card', async () => {
    const { stack, element } = trackedPopovers()
    activateTopLayer({ id: 'settings', element: element('settings'), tier: 'modal' })
    activateTopLayer({
      id: 'sign-in',
      element: element('sign-in'),
      tier: 'elevated-inline',
      ownerId: 'settings',
    })
    const close = activateQuitHintLayer(element('hint'))
    try {
      await Promise.resolve()
      expect(stack).toEqual(['settings', 'hint', 'sign-in'])

      activateTopLayer({ id: 'confirm', element: element('confirm'), tier: 'protected-modal' })
      await Promise.resolve()
      expect(stack).toEqual(['settings', 'hint', 'sign-in', 'confirm'])

      activateTopLayer({ id: 'page', element: element('page'), tier: 'elevated-inline' })
      await Promise.resolve()
      expect(stack).toEqual(['hint', 'page', 'settings', 'sign-in', 'confirm'])
    } finally {
      close()
      deactivateTopLayer('page')
      deactivateTopLayer('confirm')
      deactivateTopLayer('sign-in')
      deactivateTopLayer('settings')
    }
  })
})

describe('activateTopLayer', () => {
  it('bypasses the no-op activation cache and re-promotes a protected modal on bringToFront (#7520)', async () => {
    const { stack, createTrackedPopover } = trackedPopovers()
    const settings = createTrackedPopover('settings')
    const hostPath = createTrackedPopover('host-path')
    const addAgent = createTrackedPopover('add-agent')

    try {
      activateTopLayer({
        id: 'test-7520-settings',
        element: settings as unknown as HTMLElement,
        tier: 'modal',
      })
      activateTopLayer({
        id: 'test-7520-host-path',
        element: hostPath as unknown as HTMLElement,
        tier: 'protected-modal',
      })
      activateTopLayer({
        id: 'test-7520-add-agent',
        element: addAgent as unknown as HTMLElement,
        tier: 'protected-modal',
      })
      await Promise.resolve()
      expect(stack).toEqual(['settings', 'host-path', 'add-agent'])

      // Re-activating without bringToFront leaves the existing top-layer order unchanged.
      activateTopLayer({
        id: 'test-7520-host-path',
        element: hostPath as unknown as HTMLElement,
        tier: 'protected-modal',
      })
      await Promise.resolve()
      expect(stack).toEqual(['settings', 'host-path', 'add-agent'])

      // Re-activating with bringToFront promotes host-path above add-agent once microtasks flush.
      activateTopLayer({
        id: 'test-7520-host-path',
        element: hostPath as unknown as HTMLElement,
        tier: 'protected-modal',
        bringToFront: true,
      })
      await Promise.resolve()
      expect(stack).toEqual(['settings', 'add-agent', 'host-path'])

      // Re-activating a non-protected modal with bringToFront still keeps protected modals on top.
      activateTopLayer({
        id: 'test-7520-settings',
        element: settings as unknown as HTMLElement,
        tier: 'modal',
        bringToFront: true,
      })
      reconcileTopLayer()
      expect(stack).toEqual(['settings', 'add-agent', 'host-path'])
    } finally {
      deactivateTopLayer('test-7520-host-path')
      deactivateTopLayer('test-7520-add-agent')
      deactivateTopLayer('test-7520-settings')
    }
  })
})

describe('protected container containment across elevated shadow hosts (#6525)', () => {
  interface FakeNode {
    nodeType: number
    parentNode: FakeNode | null
    children: FakeNode[]
    host?: FakeNode
    getRootNode(): FakeNode
    contains(other: unknown): boolean
  }

  function createNode(nodeType = 1, parent: FakeNode | null = null): FakeNode {
    const node: FakeNode = {
      nodeType,
      parentNode: parent,
      children: [],
      getRootNode() {
        let cur: FakeNode = node
        while (cur.parentNode) cur = cur.parentNode
        return cur
      },
      contains(other: unknown) {
        let cur = other as FakeNode | null | undefined
        while (cur) {
          if (cur === node) return true
          cur = cur.parentNode
        }
        return false
      },
    }
    if (parent) parent.children.push(node)
    return node
  }

  it('recognizes inner shadow nodes, nested shadow nodes, retargeted hosts, and composedPath events', () => {
    const doc = createNode(9)
    const side = createNode(1, doc)
    const main = createNode(1, doc)
    const sideSlot = createNode(1, side)
    const mainSlot = createNode(1, main)
    const sideButtonLight = createNode(1, side)
    const mainButtonLight = createNode(1, main)

    // Elevated topHost lives on <html> (outside `.ui-as-side`), with open shadow tree.
    const sideTopHost = createNode(1, doc)
    const sideShadow = createNode(11)
    sideShadow.host = sideTopHost
    const sideRoot = createNode(1, sideShadow)
    const sideCardBtn = createNode(1, sideRoot)
    const nestedShadow = createNode(11)
    nestedShadow.host = sideCardBtn
    const nestedLeaf = createNode(1, nestedShadow)

    const mainTopHost = createNode(1, doc)
    const mainShadow = createNode(11)
    mainShadow.host = mainTopHost
    const mainRoot = createNode(1, mainShadow)
    const mainCardBtn = createNode(1, mainRoot)

    const unregSide = registerProtectedSurface({
      shadowRoot: sideShadow as unknown as ShadowRoot,
      rootElement: sideRoot as unknown as HTMLElement,
      placeholder: sideSlot as unknown as HTMLElement,
      kind: 'update',
      mode: 'inline',
    })
    const unregMain = registerProtectedSurface({
      shadowRoot: mainShadow as unknown as ShadowRoot,
      rootElement: mainRoot as unknown as HTMLElement,
      placeholder: mainSlot as unknown as HTMLElement,
      kind: 'permission',
      mode: 'inline',
    })

    try {
      const regions = [side as unknown as Element]
      expect(isNodeInsideProtectedContainers(sideButtonLight as unknown as Node, regions)).toBe(
        true,
      )
      expect(isNodeInsideProtectedContainers(mainButtonLight as unknown as Node, regions)).toBe(
        false,
      )
      expect(isNodeInsideProtectedContainers(sideCardBtn as unknown as Node, regions)).toBe(true)
      expect(isNodeInsideProtectedContainers(nestedLeaf as unknown as Node, regions)).toBe(true)
      // Light DOM pointerleave retargets relatedTarget to topHost on <html>.
      expect(isNodeInsideProtectedContainers(sideTopHost as unknown as Node, regions)).toBe(true)
      expect(isNodeInsideProtectedContainers(mainCardBtn as unknown as Node, regions)).toBe(false)
      expect(isNodeInsideProtectedContainers(mainTopHost as unknown as Node, regions)).toBe(false)
      expect(isNodeInsideProtectedContainers(null, regions)).toBe(false)

      const insideEvent = {
        target: sideTopHost,
        composedPath: () => [sideCardBtn, sideRoot, sideShadow, sideTopHost, doc, {}],
      } as unknown as Event
      const fallbackTargetEvent = {
        target: sideTopHost,
        composedPath: () => [],
      } as unknown as Event
      const outsideEvent = {
        target: mainTopHost,
        composedPath: () => [mainCardBtn, mainRoot, mainShadow, mainTopHost, doc],
      } as unknown as Event

      expect(isEventInsideProtectedContainers(insideEvent, regions)).toBe(true)
      expect(isEventInsideProtectedContainers(fallbackTargetEvent, regions)).toBe(true)
      expect(isEventInsideProtectedContainers(outsideEvent, regions)).toBe(false)
    } finally {
      unregMain()
      unregSide()
    }
  })
})

describe('browser overlay cover detection inside inline/elevated protected shadow roots (#6527)', () => {
  interface FakeOverlayEl {
    nodeType: number
    isConnected: boolean
    parentElement: FakeOverlayEl | null
    ownerDocument: null
    style: { opacity?: string }
    attrs: Map<string, string>
    rect: {
      left: number
      top: number
      right: number
      bottom: number
      width: number
      height: number
    }
    children: FakeOverlayEl[]
    hasAttribute(name: string): boolean
    closest(selector: string): FakeOverlayEl | null
    querySelector(selector: string): FakeOverlayEl | null
    querySelectorAll(selector: string): FakeOverlayEl[]
    contains(other: unknown): boolean
    getBoundingClientRect(): FakeOverlayEl['rect']
  }

  function makeEl(
    opts: {
      parent?: FakeOverlayEl | null
      attrs?: Record<string, string>
      opacity?: string
      rect?: FakeOverlayEl['rect']
    } = {},
  ): FakeOverlayEl {
    const attrs = new Map<string, string>(Object.entries(opts.attrs ?? {}))
    const el: FakeOverlayEl = {
      nodeType: 1,
      isConnected: true,
      parentElement: opts.parent ?? null,
      ownerDocument: null,
      style: opts.opacity !== undefined ? { opacity: opts.opacity } : {},
      attrs,
      rect: opts.rect ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
      children: [],
      hasAttribute(name: string) {
        return attrs.has(name)
      },
      closest(selector: string) {
        const attrMatch = /^\[([a-z0-9-]+)\]$/i.exec(selector)
        let cur: FakeOverlayEl | null = el
        while (cur) {
          if (attrMatch && cur.attrs.has(attrMatch[1]!)) return cur
          cur = cur.parentElement
        }
        return null
      },
      querySelector(selector: string) {
        return el.querySelectorAll(selector)[0] ?? null
      },
      querySelectorAll(selector: string) {
        const attrMatch = /^\[([a-z0-9-]+)\]$/i.exec(selector)
        const out: FakeOverlayEl[] = []
        const walk = (node: FakeOverlayEl) => {
          for (const child of node.children) {
            if (attrMatch && child.attrs.has(attrMatch[1]!)) out.push(child)
            walk(child)
          }
        }
        walk(el)
        return out
      },
      contains(other: unknown) {
        let cur = other as FakeOverlayEl | null | undefined
        while (cur) {
          if (cur === el) return true
          cur = cur.parentElement
        }
        return false
      },
      getBoundingClientRect() {
        return el.rect
      },
    }
    if (opts.parent) opts.parent.children.push(el)
    return el
  }

  it('notifies listeners, queries overlays, and detects covers() inside mode: inline protected surfaces', () => {
    const browserArea = makeEl({
      rect: { left: 400, top: 100, right: 1100, bottom: 700, width: 700, height: 600 },
    })
    const fakeDoc = {
      nodeType: 9,
      querySelectorAll: () => [] as Element[],
    } as unknown as ParentNode

    const shadowRootEl = makeEl()
    const cardFrame = makeEl({ parent: shadowRootEl })
    // Inline card itself carries no data-overlay-layer.
    makeEl({
      parent: cardFrame,
      rect: { left: 12, top: 500, right: 250, bottom: 660, width: 238, height: 160 },
    })
    const topLayerWrapper = makeEl({ parent: shadowRootEl })
    const positioner = makeEl({ parent: topLayerWrapper, opacity: '0' })
    const reviewPopover = makeEl({
      parent: positioner,
      attrs: { 'data-overlay-layer': '' },
      rect: { left: 280, top: 420, right: 650, bottom: 660, width: 370, height: 240 },
    })

    let notifyCount = 0
    const unsubNotify = onProtectedOverlayChange(() => {
      notifyCount += 1
    })

    const unregInline = registerProtectedSurface({
      shadowRoot: shadowRootEl as unknown as ShadowRoot,
      rootElement: shadowRootEl as unknown as HTMLElement,
      placeholder: null,
      kind: 'update',
      mode: 'inline',
    })

    try {
      expect(notifyCount).toBe(1)
      expect(queryProtectedOverlayLayers('[data-overlay-layer]')).toContain(
        reviewPopover as unknown as Element,
      )
      expect(getProtectedOverlayRoots()).toContain(shadowRootEl as unknown as ParentNode)

      // Unpositioned (positioner opacity: 0) does not falsely cover the browser pane yet.
      expect(covers(browserArea as unknown as Element, fakeDoc)).toBe(false)

      // Once positioned, reviewPopover overlaps the browser pane and triggers cover detection.
      positioner.style.opacity = ''
      expect(covers(browserArea as unknown as Element, fakeDoc)).toBe(true)

      // Closing state ([data-closed]) immediately stops covering.
      reviewPopover.attrs.set('data-closed', '')
      expect(covers(browserArea as unknown as Element, fakeDoc)).toBe(false)
    } finally {
      unregInline()
      unsubNotify()
    }
    expect(notifyCount).toBe(2)
  })

  it('tracks protected shadow roots, shadow popovers, and positioner mutations in observeOverlayGeometry()', () => {
    const resizeObserved = new Set<Element>()
    const mutationInstances: Array<{
      cb: MutationCallback
      observed: Array<{ target: Node; options?: MutationObserverInit }>
      disconnect(): void
    }> = []

    class FakeResizeObserver {
      constructor(private readonly cb: ResizeObserverCallback) {}
      observe(target: Element) {
        resizeObserved.add(target)
      }
      unobserve(target: Element) {
        resizeObserved.delete(target)
      }
      disconnect() {
        resizeObserved.clear()
      }
      trigger() {
        this.cb([], this as unknown as ResizeObserver)
      }
    }

    class FakeMutationObserver {
      observed: Array<{ target: Node; options?: MutationObserverInit }> = []
      constructor(public readonly cb: MutationCallback) {
        mutationInstances.push(this)
      }
      observe(target: Node, options?: MutationObserverInit) {
        this.observed.push({ target, options })
      }
      disconnect() {
        this.observed = []
      }
    }

    const fakeDoc = {
      nodeType: 9,
      querySelectorAll: () => [] as Element[],
    } as unknown as ParentNode

    const protectedRoot = makeEl()
    const unregInline = registerProtectedSurface({
      shadowRoot: protectedRoot as unknown as ShadowRoot,
      rootElement: protectedRoot as unknown as HTMLElement,
      placeholder: null,
      kind: 'update',
      mode: 'inline',
    })

    let changes = 0
    const stop = observeOverlayGeometry(
      () => {
        changes += 1
      },
      {
        root: fakeDoc,
        ResizeObserver: FakeResizeObserver as unknown as typeof ResizeObserver,
        MutationObserver: FakeMutationObserver as unknown as typeof MutationObserver,
      },
    )

    try {
      // mutationInstances[0] is positionObserver, mutationInstances[1] is portalObserver.
      const positionObserver = mutationInstances[0]!
      const portalObserver = mutationInstances[1]!
      expect(
        portalObserver.observed.some(
          (entry) => entry.target === (protectedRoot as unknown as Node),
        ),
      ).toBe(true)

      // Mount a popover inside the protected shadow root (top-level inside ShadowRoot, parentElement: null).
      const positioner = makeEl({ parent: protectedRoot, opacity: '0' })
      const popup = makeEl({ parent: positioner, attrs: { 'data-overlay-layer': '' } })

      portalObserver.cb(
        [
          {
            type: 'childList',
            addedNodes: [positioner as unknown as Node],
            removedNodes: [],
          } as unknown as MutationRecord,
        ],
        portalObserver as unknown as MutationObserver,
      )

      expect(changes).toBe(1)
      expect(resizeObserved.has(popup as unknown as Element)).toBe(true)
      expect(
        positionObserver.observed.some((entry) => entry.target === (popup as unknown as Node)),
      ).toBe(true)
      expect(
        positionObserver.observed.some((entry) => entry.target === (positioner as unknown as Node)),
      ).toBe(true)

      // Positioner clearing inline opacity: 0 triggers onChange so BrowserPane re-checks covers().
      positioner.style.opacity = ''
      positionObserver.cb(
        [{ type: 'attributes', attributeName: 'style' } as unknown as MutationRecord],
        positionObserver as unknown as MutationObserver,
      )
      expect(changes).toBe(2)
    } finally {
      stop()
      unregInline()
    }
  })
})
