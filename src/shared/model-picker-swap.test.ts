import { describe, expect, it } from 'vitest'
import {
  isModelPickerReducedMotion,
  MODEL_PICKER_SWAP_CSS,
  MODEL_PICKER_SWAP_OUT_MS,
  MODEL_PICKER_SWAP_REDUCED_MOTION_CSS,
  nextModelPickerSwapState,
  resolveVisibleOutgoingSwap,
  type SwapState,
} from './model-picker-swap'

/** Extracts declarations for an exact CSS selector block from a stylesheet string. */
function ruleBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`, 'm').exec(css)
  return match?.[1] ?? ''
}

describe('isModelPickerReducedMotion', () => {
  it('returns false when no reduced-motion signal is active', () => {
    expect(isModelPickerReducedMotion({})).toBe(false)
    expect(
      isModelPickerReducedMotion({
        reduceMotionAttr: 'system',
        motionNoneAttr: false,
        prefersReducedMotion: false,
      }),
    ).toBe(false)
  })

  it('returns true for app always mode, OS prefers-reduced-motion, or theme data-motion-none', () => {
    expect(isModelPickerReducedMotion({ reduceMotionAttr: 'always' })).toBe(true)
    expect(isModelPickerReducedMotion({ prefersReducedMotion: true })).toBe(true)
    expect(isModelPickerReducedMotion({ motionNoneAttr: true })).toBe(true)
  })
})

describe('nextModelPickerSwapState and resolveVisibleOutgoingSwap', () => {
  it('retains a single outgoing line in normal motion when allowOutgoing is enabled', () => {
    const initial: SwapState<string> = { shownId: 'model-a', outgoing: null }

    const first = nextModelPickerSwapState({
      state: initial,
      nextId: 'effort',
      previous: { id: 'model-a', node: 'Model A caption' },
      reducedMotion: false,
    })
    expect(first).toEqual({
      shownId: 'effort',
      outgoing: { id: 'model-a', node: 'Model A caption' },
    })
    expect(resolveVisibleOutgoingSwap(first.outgoing, { reducedMotion: false })).toEqual({
      id: 'model-a',
      node: 'Model A caption',
    })

    // Rapid hover retargeting replaces outgoing without piling up multiple outgoing nodes.
    const second = nextModelPickerSwapState({
      state: first,
      nextId: 'toggle-fast-true',
      previous: { id: 'effort', node: 'Higher thinks longer' },
      reducedMotion: false,
    })
    expect(second).toEqual({
      shownId: 'toggle-fast-true',
      outgoing: { id: 'effort', node: 'Higher thinks longer' },
    })
    expect(MODEL_PICKER_SWAP_OUT_MS).toBe(260)
  })

  it('keeps state reference stable when id does not change (e.g. rolling stats updates)', () => {
    const settled: SwapState<string> = { shownId: 'stats', outgoing: null }
    const next = nextModelPickerSwapState({
      state: settled,
      nextId: 'stats',
      previous: { id: 'stats', node: '~1.2s first token' },
      reducedMotion: false,
    })
    expect(next).toBe(settled)
  })

  it('never retains outgoing captions when allowOutgoing is false across caption switches', () => {
    // Regression for #6066: footer captions switching between model descriptions, effort hints,
    // fast-mode hints, and idle captions must never render an overlapping outgoing node.
    const sequence = [
      { id: 'plain-astra', node: '6.3 Astra' },
      { id: 'effort', node: 'Higher thinks longer, uses more of your plan · Alt+E' },
      { id: 'toggle-fast-true', node: 'Fast mode speeds up responses' },
      { id: 'select-speed-fast', node: 'Fast speed tier' },
      { id: 'idle-default', node: 'Select a model' },
    ] as const

    let state: SwapState<string> = { shownId: sequence[0].id, outgoing: null }
    let previous: { id: string; node: string } = { ...sequence[0] }

    for (const reducedMotion of [false, true]) {
      for (const item of sequence.slice(1)) {
        state = nextModelPickerSwapState({
          state,
          nextId: item.id,
          previous,
          reducedMotion,
          allowOutgoing: false,
        })
        expect(state).toEqual({ shownId: item.id, outgoing: null })
        expect(
          resolveVisibleOutgoingSwap(state.outgoing, { reducedMotion, allowOutgoing: false }),
        ).toBeNull()
        previous = { ...item }
      }
    }

    expect(
      resolveVisibleOutgoingSwap(
        { id: 'effort', node: 'Stale effort hint' },
        { reducedMotion: false, allowOutgoing: false },
      ),
    ).toBeNull()
  })

  it('skips outgoing nodes in reduced-motion mode and clears active outgoing state immediately', () => {
    // Regression for #6066 / #7371: under prefers-reduced-motion or data-reduce-motion="always",
    // Swap must never mount [data-out] nodes, and toggling reduced motion mid-swap clears them.
    const midSwap = nextModelPickerSwapState({
      state: { shownId: 'plain-a', outgoing: null },
      nextId: 'effort',
      previous: { id: 'plain-a', node: 'Model A' },
      reducedMotion: false,
    })
    expect(midSwap.outgoing).not.toBeNull()

    // Reduced motion toggled on while a previous outgoing node was still pending.
    const cleared = nextModelPickerSwapState({
      state: midSwap,
      nextId: 'effort',
      previous: { id: 'effort', node: 'Effort hint' },
      reducedMotion: true,
    })
    expect(cleared).toEqual({ shownId: 'effort', outgoing: null })
    expect(resolveVisibleOutgoingSwap(midSwap.outgoing, { reducedMotion: true })).toBeNull()

    // Subsequent swaps under reduced motion keep shownId synced without retaining outgoing nodes.
    const switched = nextModelPickerSwapState({
      state: cleared,
      nextId: 'toggle-fast-on',
      previous: { id: 'effort', node: 'Effort hint' },
      reducedMotion: true,
    })
    expect(switched).toEqual({ shownId: 'toggle-fast-on', outgoing: null })

    // Re-enabling motion on the same id must not emit a phantom swap from an earlier id.
    const afterRestore = nextModelPickerSwapState({
      state: switched,
      nextId: 'toggle-fast-on',
      previous: { id: 'toggle-fast-on', node: 'Fast mode' },
      reducedMotion: false,
    })
    expect(afterRestore).toBe(switched)
  })
})

describe('MODEL_PICKER_SWAP_CSS invariants', () => {
  it('gives outgoing [data-out] items a static hidden fallback so disabled animations never overlap', () => {
    const outRule = ruleBlock(MODEL_PICKER_SWAP_CSS, '.ui-mdpc__swap-item[data-out]')
    expect(outRule).toContain('opacity: 0')
    expect(outRule).toContain('pointer-events: none')

    const captionOutRule = ruleBlock(
      MODEL_PICKER_SWAP_CSS,
      '.ui-mdpc__caption .ui-mdpc__swap-item[data-out]',
    )
    expect(captionOutRule).toContain('display: none')
    expect(captionOutRule).toContain('opacity: 0')
    expect(captionOutRule).toContain('pointer-events: none')
  })

  it('hides outgoing [data-out] items across all reduced-motion modes', () => {
    expect(MODEL_PICKER_SWAP_REDUCED_MOTION_CSS).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.ui-mdpc\s+\.ui-mdpc__swap-item\[data-out\][\s\S]*?display:\s*none\s*!important[\s\S]*?opacity:\s*0\s*!important/,
    )
    expect(MODEL_PICKER_SWAP_REDUCED_MOTION_CSS).toContain(
      ':root[data-reduce-motion="always"] .ui-mdpc .ui-mdpc__swap-item[data-out]',
    )
    expect(MODEL_PICKER_SWAP_REDUCED_MOTION_CSS).toContain(
      ':root[data-motion-none] .ui-mdpc .ui-mdpc__swap-item[data-out]',
    )
  })

  it('keeps footer captions truncated inside a shrinking grid track beside non-shrinking key hints', () => {
    const footRule = ruleBlock(MODEL_PICKER_SWAP_CSS, '.ui-mdpc__foot')
    expect(footRule).toContain('min-width: 0')

    const captionRule = ruleBlock(MODEL_PICKER_SWAP_CSS, '.ui-mdpc__caption')
    expect(captionRule).toContain('min-width: 0')
    expect(captionRule).toContain('overflow: hidden')

    const swapRule = ruleBlock(MODEL_PICKER_SWAP_CSS, '.ui-mdpc__swap')
    expect(swapRule).toContain('grid-template-columns: minmax(0, 1fr)')
    expect(swapRule).toContain('min-width: 0')

    const keysRule = ruleBlock(MODEL_PICKER_SWAP_CSS, '.ui-mdpc__keys')
    expect(keysRule).toContain('flex-shrink: 0')
  })

  it('releases filter blur after swap-in completes without retaining forwards fill-mode', () => {
    const inRule = ruleBlock(MODEL_PICKER_SWAP_CSS, '.ui-mdpc__swap-item')
    expect(inRule).toContain('animation: ui-mdpc-swap-in')
    expect(inRule).not.toMatch(/\b(?:both|forwards)\b/)
    expect(MODEL_PICKER_SWAP_CSS).toMatch(
      /@keyframes\s+ui-mdpc-swap-in\s*\{\s*from\s*\{[^}]*filter:\s*blur\([^)]+\)[^}]*\}\s*to\s*\{[^}]*filter:\s*none/,
    )
  })
})
