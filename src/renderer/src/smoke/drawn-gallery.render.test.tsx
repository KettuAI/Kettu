import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DrawnGallery } from '@renderer/features/session/entries/generated-images'
import type { DrawnTile } from '@renderer/features/session/entries/row-pictures'
import { applyLanguage } from '@renderer/lib/i18n'
import { mountGuard, seedStores, settle } from './fixtures'

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  guard.restore()
})

describe('DrawnGallery placeholders (#12881)', () => {
  it('renders waiting and failed tiles with dot-matrix canvases and opens error details on click', () => {
    const onShowError = vi.fn()
    const tiles: DrawnTile[] = [
      {
        key: 'draw-1',
        entryId: 'entry-1',
        state: 'drawing',
        ratio: 16 / 9,
        prompt: 'A quiet winter fox illustration',
        picture: null,
        server: null,
      },
      {
        key: 'draw-2',
        entryId: 'entry-2',
        state: 'failed',
        ratio: 3 / 2,
        reason: 'write tcp: broken pipe',
        picture: null,
        server: null,
      },
    ]

    const { container, getByRole } = render(
      <DrawnGallery sessionId="session-1" tiles={tiles} onShowError={onShowError} />,
      guard.rootOptions,
    )

    expect(container.querySelector('.ks-drawn__wait .ks-drawn__matrix')).not.toBeNull()
    expect(container.querySelector('.ks-drawn__ratio')?.textContent).toBe('16:9')
    expect(container.querySelector('.ks-drawn__failed .ks-drawn__matrix-fail')).not.toBeNull()

    fireEvent.click(getByRole('button', { name: /Not made/i }))
    expect(onShowError).toHaveBeenCalledWith('entry-2')
    guard.expectNoCrash('DrawnGallery waiting and failed tiles')
  })

  it('collapses an all-failed run into one halted failed tile', () => {
    const tiles: DrawnTile[] = [
      {
        key: 'draw-1',
        entryId: 'entry-1',
        state: 'failed',
        ratio: 1,
        reason: 'ETIMEDOUT',
        picture: null,
        server: null,
      },
      {
        key: 'draw-2',
        entryId: 'entry-2',
        state: 'failed',
        ratio: 1,
        reason: 'ETIMEDOUT',
        picture: null,
        server: null,
      },
    ]

    const { container, getAllByRole } = render(
      <DrawnGallery sessionId="session-1" tiles={tiles} />,
      guard.rootOptions,
    )

    expect(getAllByRole('button', { name: /None were made/i })).toHaveLength(1)
    expect(container.querySelector('.ks-drawn__failed .ks-drawn__matrix-fail')).not.toBeNull()
    guard.expectNoCrash('DrawnGallery all-failed tile')
  })
})
