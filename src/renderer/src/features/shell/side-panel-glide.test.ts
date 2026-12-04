import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  clearPaneGlideDom,
  finishPaneGlideState,
  initialPaneGlideState,
  nextPaneGlideState,
  preparePaneGlideDom,
  readTranslateX,
  type GlideDomElement,
} from './side-panel-glide'

const RENDERER_ROOT = path.resolve(import.meta.dirname, '../../..')
const readRenderer = (rel: string): string => readFileSync(path.join(RENDERER_ROOT, rel), 'utf8')

function makeAreaDom(): {
  area: GlideDomElement
  props: Map<string, string>
} {
  const props = new Map<string, string>()
  const area: GlideDomElement = {
    dataset: {},
    style: {
      setProperty(name: string, value: string) {
        props.set(name, value)
      },
      removeProperty(name: string) {
        props.delete(name)
      },
    },
  }
  return { area, props }
}

describe('side-panel glide state machine', () => {
  it('glides open and settles without losing the held pane', () => {
    const start = initialPaneGlideState('s1', undefined, 'side', false)
    const opening = nextPaneGlideState(start, {
      panel: 's1',
      pane: 'files',
      placement: 'side',
      maximized: false,
      reducedMotion: false,
    })
    expect(opening.held).toBe('files')
    expect(opening.glide).toBe('open')

    const settled = finishPaneGlideState(opening)
    expect(settled.held).toBe('files')
    expect(settled.glide).toBeNull()
  })

  it('keeps the pane mounted while gliding closed, then unmounts on completion', () => {
    const open = initialPaneGlideState('s1', 'files', 'side', false)
    const closing = nextPaneGlideState(open, {
      panel: 's1',
      pane: undefined,
      placement: 'side',
      maximized: false,
      reducedMotion: false,
    })
    expect(closing.held).toBe('files')
    expect(closing.glide).toBe('close')

    const closed = finishPaneGlideState(closing)
    expect(closed.held).toBeUndefined()
    expect(closed.glide).toBeNull()
    expect(closed.wasMaximized).toBe(false)
  })

  it('handles rapid double-toggle interruptions consistently in both directions', () => {
    let state = initialPaneGlideState('s1', undefined, 'side', false)

    // Open -> interrupt mid-open with close
    state = nextPaneGlideState(state, {
      panel: 's1',
      pane: 'files',
      placement: 'side',
      maximized: false,
      reducedMotion: false,
    })
    expect(state).toMatchObject({ held: 'files', glide: 'open' })

    state = nextPaneGlideState(state, {
      panel: 's1',
      pane: undefined,
      placement: 'side',
      maximized: false,
      reducedMotion: false,
    })
    expect(state).toMatchObject({ held: 'files', glide: 'close' })

    // Interrupt mid-close with reopening the same pane
    state = nextPaneGlideState(state, {
      panel: 's1',
      pane: 'files',
      placement: 'side',
      maximized: false,
      reducedMotion: false,
    })
    expect(state).toMatchObject({ held: 'files', glide: 'open' })

    // Interrupt again with close, then reopen a different pane
    state = nextPaneGlideState(state, {
      panel: 's1',
      pane: undefined,
      placement: 'side',
      maximized: false,
      reducedMotion: false,
    })
    expect(state).toMatchObject({ held: 'files', glide: 'close' })

    state = nextPaneGlideState(state, {
      panel: 's1',
      pane: 'git',
      placement: 'side',
      maximized: false,
      reducedMotion: false,
    })
    expect(state).toMatchObject({ held: 'git', glide: 'open' })

    // Final close settles cleanly with no stuck pane or glide
    state = nextPaneGlideState(state, {
      panel: 's1',
      pane: undefined,
      placement: 'side',
      maximized: false,
      reducedMotion: false,
    })
    state = finishPaneGlideState(state)
    expect(state).toMatchObject({ held: undefined, glide: null })
  })

  it('snaps immediately on tab switches, session switches, and terminal placement changes', () => {
    const open = initialPaneGlideState('s1', 'files', 'side', false)

    const switchedTab = nextPaneGlideState(open, {
      panel: 's1',
      pane: 'browser',
      placement: 'side',
      maximized: false,
      reducedMotion: false,
    })
    expect(switchedTab).toMatchObject({ held: 'browser', glide: null })

    const closing = nextPaneGlideState(switchedTab, {
      panel: 's1',
      pane: undefined,
      placement: 'side',
      maximized: false,
      reducedMotion: false,
    })
    expect(closing.glide).toBe('close')

    const switchedSession = nextPaneGlideState(closing, {
      panel: 's2',
      pane: 'git',
      placement: 'side',
      maximized: false,
      reducedMotion: false,
    })
    expect(switchedSession).toMatchObject({ heldPanel: 's2', held: 'git', glide: null })

    const movedPlacement = nextPaneGlideState(switchedSession, {
      panel: 's2',
      pane: undefined,
      placement: 'bottom',
      maximized: false,
      reducedMotion: false,
    })
    expect(movedPlacement).toMatchObject({
      heldPlacement: 'bottom',
      held: undefined,
      glide: null,
    })
  })

  it('skips all glide animations when reduced motion is active', () => {
    const start = initialPaneGlideState('s1', undefined, 'side', false)

    const opened = nextPaneGlideState(start, {
      panel: 's1',
      pane: 'files',
      placement: 'side',
      maximized: false,
      reducedMotion: true,
    })
    expect(opened).toMatchObject({ held: 'files', glide: null })

    const closed = nextPaneGlideState(opened, {
      panel: 's1',
      pane: undefined,
      placement: 'side',
      maximized: false,
      reducedMotion: true,
    })
    expect(closed).toMatchObject({ held: undefined, glide: null })

    // If reduced-motion turns on mid-close and the user reopens, snap straight to open.
    const midClose = nextPaneGlideState(opened, {
      panel: 's1',
      pane: undefined,
      placement: 'side',
      maximized: false,
      reducedMotion: false,
    })
    expect(midClose.glide).toBe('close')

    const reopenedStill = nextPaneGlideState(midClose, {
      panel: 's1',
      pane: 'files',
      placement: 'side',
      maximized: false,
      reducedMotion: true,
    })
    expect(reopenedStill).toMatchObject({ held: 'files', glide: null })
  })

  it('preserves maximized state while closing from maximized and cancels open glide on maximize', () => {
    const maximizedOpen = initialPaneGlideState('s1', 'files', 'side', true)
    const closingFromMax = nextPaneGlideState(maximizedOpen, {
      panel: 's1',
      pane: undefined,
      placement: 'side',
      maximized: false,
      reducedMotion: false,
    })
    expect(closingFromMax).toMatchObject({
      held: 'files',
      glide: 'close',
      wasMaximized: true,
    })

    const opening = nextPaneGlideState(initialPaneGlideState('s1', undefined, 'side', false), {
      panel: 's1',
      pane: 'files',
      placement: 'side',
      maximized: false,
      reducedMotion: false,
    })
    const maximizedMidOpen = nextPaneGlideState(opening, {
      panel: 's1',
      pane: 'files',
      placement: 'side',
      maximized: true,
      reducedMotion: false,
    })
    expect(maximizedMidOpen).toMatchObject({
      held: 'files',
      glide: null,
      wasMaximized: true,
    })
  })

  it('glides closed smoothly when a retained split-view side panel itself closes, and snaps on normal session switches', () => {
    const open = initialPaneGlideState('s1', 'files', 'side', false)

    // Normal session switch where s1 is still open snaps closed immediately.
    const switchedAway = nextPaneGlideState(open, {
      panel: 's2',
      pane: undefined,
      placement: 'side',
      maximized: false,
      reducedMotion: false,
      heldPanelClosed: false,
    })
    expect(switchedAway).toMatchObject({ heldPanel: 's2', held: undefined, glide: null })

    // Closing a retained split panel (heldPanelClosed: true) keeps s1 mounted while gliding closed.
    const closingRetained = nextPaneGlideState(open, {
      panel: 's2',
      pane: undefined,
      placement: 'side',
      maximized: false,
      reducedMotion: false,
      heldPanelClosed: true,
    })
    expect(closingRetained).toMatchObject({
      heldPanel: 's1',
      closingPanel: 's2',
      held: 'files',
      glide: 'close',
    })

    // Re-renders with the same target panel during the close glide stay stable.
    expect(
      nextPaneGlideState(closingRetained, {
        panel: 's2',
        pane: undefined,
        placement: 'side',
        maximized: false,
        reducedMotion: false,
        heldPanelClosed: true,
      }),
    ).toBe(closingRetained)

    // Interrupting mid-close by reopening s1 reverses cleanly into an open glide.
    const reopened = nextPaneGlideState(closingRetained, {
      panel: 's1',
      pane: 'files',
      placement: 'side',
      maximized: false,
      reducedMotion: false,
      heldPanelClosed: false,
    })
    expect(reopened).toMatchObject({ heldPanel: 's1', held: 'files', glide: 'open' })

    // Interrupting mid-close by opening s2 snaps straight to s2.
    const openedOther = nextPaneGlideState(closingRetained, {
      panel: 's2',
      pane: 'git',
      placement: 'side',
      maximized: false,
      reducedMotion: false,
      heldPanelClosed: true,
    })
    expect(openedOther).toMatchObject({ heldPanel: 's2', held: 'git', glide: null })

    // Interrupting mid-close by moving focus to a third empty pane s3 snaps cleanly.
    const switchedMidClose = nextPaneGlideState(closingRetained, {
      panel: 's3',
      pane: undefined,
      placement: 'side',
      maximized: false,
      reducedMotion: false,
      heldPanelClosed: true,
    })
    expect(switchedMidClose).toMatchObject({ heldPanel: 's3', held: undefined, glide: null })

    // Finishing the close glide clears held and hands over to s2 on the next transition.
    const finished = finishPaneGlideState(closingRetained)
    expect(finished).toMatchObject({ heldPanel: 's1', held: undefined, glide: null })
    const settledOnS2 = nextPaneGlideState(finished, {
      panel: 's2',
      pane: undefined,
      placement: 'side',
      maximized: false,
      reducedMotion: false,
      heldPanelClosed: true,
    })
    expect(settledOnS2).toMatchObject({ heldPanel: 's2', held: undefined, glide: null })

    // Reduced motion skips the retained-close glide too.
    const reducedClose = nextPaneGlideState(open, {
      panel: 's2',
      pane: undefined,
      placement: 'side',
      maximized: false,
      reducedMotion: true,
      heldPanelClosed: true,
    })
    expect(reducedClose).toMatchObject({ heldPanel: 's2', held: undefined, glide: null })

    // Closing a retained panel while the focused pane has panel === null (New session / No project) also glides.
    const closingForNoProject = nextPaneGlideState(open, {
      panel: null,
      pane: undefined,
      placement: 'side',
      maximized: false,
      reducedMotion: false,
      heldPanelClosed: true,
    })
    expect(closingForNoProject).toMatchObject({
      heldPanel: 's1',
      closingPanel: null,
      held: 'files',
      glide: 'close',
    })
    expect(
      nextPaneGlideState(closingForNoProject, {
        panel: null,
        pane: undefined,
        placement: 'side',
        maximized: false,
        reducedMotion: false,
        heldPanelClosed: true,
      }),
    ).toBe(closingForNoProject)
  })
})

describe('side-panel glide DOM geometry and compositor contract', () => {
  it('parses horizontal translation from 2d and 3d transform matrices', () => {
    expect(readTranslateX('none')).toBe(0)
    expect(readTranslateX(null)).toBe(0)
    expect(readTranslateX('matrix(1, 0, 0, 1, 214.5, 0)')).toBe(214.5)
    expect(readTranslateX('matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 312, 0, 0, 1)')).toBe(312)
    expect(readTranslateX('invalid')).toBe(0)
  })

  it('sets exact pixel variables for split open, split close, interrupted reversals, and overlay mode', () => {
    const { area, props } = makeAreaDom()

    const openMode = preparePaneGlideDom({
      area,
      content: { offsetWidth: 712 },
      sidePanel: { offsetWidth: 480 },
      glide: 'open',
      overlay: false,
      gapPx: 8,
      previousTx: null,
    })
    expect(openMode).toBe('split')
    expect(area.dataset.glideReady).toBe('split')
    expect(props.get('--kp-glide-w')).toBe('480px')
    expect(props.get('--kp-glide-open-x')).toBe('488px')
    expect(props.has('--kp-glide-from-x')).toBe(false)

    // Interruption from open at tx=180px into close preserves current pixel position
    const interruptedClose = preparePaneGlideDom({
      area,
      content: { offsetWidth: 712 },
      sidePanel: { offsetWidth: 480 },
      glide: 'close',
      overlay: false,
      gapPx: 8,
      previousTx: 180,
    })
    expect(interruptedClose).toBe('split')
    expect(props.get('--kp-glide-w')).toBe('480px')
    expect(props.get('--kp-glide-from-x')).toBe('180px')
    expect(props.has('--kp-glide-open-x')).toBe(false)

    // Interruption from close at tx=260px back into open resumes from 260px
    const interruptedOpen = preparePaneGlideDom({
      area,
      content: { offsetWidth: 712 },
      sidePanel: { offsetWidth: 480 },
      glide: 'open',
      overlay: false,
      gapPx: 8,
      previousTx: 260,
    })
    expect(interruptedOpen).toBe('split')
    expect(props.get('--kp-glide-open-x')).toBe('260px')

    // Clamps out-of-range interrupted tx safely
    preparePaneGlideDom({
      area,
      content: { offsetWidth: 712 },
      sidePanel: { offsetWidth: 480 },
      glide: 'open',
      overlay: false,
      gapPx: 8,
      previousTx: 9999,
    })
    expect(props.get('--kp-glide-open-x')).toBe('488px')

    // Overlay / phone / folded mode clears split variables and uses overlay mode
    const overlayMode = preparePaneGlideDom({
      area,
      content: { offsetWidth: 0 },
      sidePanel: { offsetWidth: 480 },
      glide: 'close',
      overlay: false,
      gapPx: 8,
      previousTx: null,
    })
    expect(overlayMode).toBe('overlay')
    expect(area.dataset.glideReady).toBe('overlay')
    expect(props.size).toBe(0)

    clearPaneGlideDom(area)
    expect(area.dataset.glideReady).toBeUndefined()
    expect(props.size).toBe(0)
  })

  it('animates the side panel via compositor properties without transitioning flex-grow or width', () => {
    const css = readRenderer('src/styles/affect.css')
    const areaTsx = readRenderer('src/features/shell/side-panel-area.tsx')

    expect(css).not.toMatch(/\.kettu-pane-area\[data-glide\][^{]*\{[^}]*flex-grow\s+420ms/)
    expect(css).not.toMatch(/\.kettu-pane-area\[data-glide\][^{]*\{[^}]*width\s+420ms/)
    expect(css).toContain('@keyframes kp-glide-open-panel')
    expect(css).toContain('@keyframes kp-glide-open-wing')
    expect(css).toContain('@keyframes kp-glide-close-content')
    expect(css).toContain('@keyframes kp-glide-close-panel')
    expect(css).toContain('translate3d(')
    expect(css).toContain('clip-path: inset(')
    expect(css).toContain(":root[data-reduce-motion='always']")
    expect(css).toContain('@media (prefers-reduced-motion: reduce)')
    expect(areaTsx).toContain('kp-glide-wing-clip')
    expect(areaTsx).toContain('cancelGlide()')
  })

  it('locks split-close panel width with !important over react-resizable-panels inline width', () => {
    const css = readRenderer('src/styles/affect.css')
    const match = css.match(
      /\.kettu-pane-area\[data-glide='close'\]\[data-glide-ready='split'\]\s*>\s*\[data-panel\]:not\(#content\)\s*\{([^}]*)\}/,
    )
    expect(match).not.toBeNull()
    const body = match![1]!
    expect(body).toMatch(/\bflex:\s*none\s*!important;/)
    expect(body).toMatch(/\bwidth:\s*var\(--kp-glide-w,\s*0px\)\s*!important;/)
  })
})
