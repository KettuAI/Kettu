import { describe, expect, it } from 'vitest'
import {
  createPageSheetLoadState,
  stepPageSheetLoad,
  type PageSheetLoadState,
} from './page-sheet-load'

describe('PageSheet load state transitions', () => {
  it('clears reached after an in-page navigation so picking that page later from the contents list still loads it', () => {
    let state = createPageSheetLoadState(null, 1, 0)

    // In-page link moves the iframe to about.html without reloading it.
    state = { ...state, reached: 'about.html' }
    state = stepPageSheetLoad(state, { file: 'about.html', version: 1, reloads: 0 })
    expect(state.load).toEqual({ file: null, seq: 0 })
    expect(state.reached).toBeUndefined()

    // Contents list selects index.html (null).
    state = stepPageSheetLoad(state, { file: null, version: 1, reloads: 0 })
    expect(state.load).toEqual({ file: null, seq: 1 })
    expect(state.reached).toBeUndefined()

    // Contents list selects about.html again: must bump load instead of being blocked by stale reached.
    state = stepPageSheetLoad(state, { file: 'about.html', version: 1, reloads: 0 })
    expect(state.load).toEqual({ file: 'about.html', seq: 2 })
  })

  it('clears a stale reached entry when a contents list switch happens directly', () => {
    let state: PageSheetLoadState = {
      ...createPageSheetLoadState('about.html', 1, 0),
      reached: 'about.html',
    }
    state = stepPageSheetLoad(state, { file: null, version: 1, reloads: 0 })
    expect(state.load).toEqual({ file: null, seq: 1 })
    expect(state.reached).toBeUndefined()

    state = stepPageSheetLoad(state, { file: 'about.html', version: 1, reloads: 0 })
    expect(state.load).toEqual({ file: 'about.html', seq: 2 })
  })

  it('keeps version updates and manual reloads loading the current in-page-navigated file', () => {
    let state = createPageSheetLoadState(null, 1, 0)
    state = { ...state, reached: 'about.html' }
    state = stepPageSheetLoad(state, { file: 'about.html', version: 1, reloads: 0 })
    expect(state.load).toEqual({ file: null, seq: 0 })

    // Version update loads about.html at v2 without incrementing seq.
    state = stepPageSheetLoad(state, { file: 'about.html', version: 2, reloads: 0 })
    expect(state.load).toEqual({ file: 'about.html', seq: 0 })

    // Manual reload keeps about.html.
    state = stepPageSheetLoad(state, { file: 'about.html', version: 2, reloads: 1 })
    expect(state.load).toEqual({ file: 'about.html', seq: 0 })
  })
})
