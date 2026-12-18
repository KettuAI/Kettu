import { describe, expect, it } from 'vitest'
import { COMPOSER_PLACEHOLDER_THEME } from './composer-placeholder-style'

describe('COMPOSER_PLACEHOLDER_THEME', () => {
  it('absolutely positions plain placeholders without affecting inline suggestions', () => {
    expect(COMPOSER_PLACEHOLDER_THEME['.cm-placeholder:not(:has(.cm-suggestion))']).toEqual({
      position: 'absolute',
    })
    expect(COMPOSER_PLACEHOLDER_THEME['.cm-placeholder:has(.cm-suggestion)']).toMatchObject({
      display: 'inline',
      whiteSpace: 'normal',
    })
    expect('position' in COMPOSER_PLACEHOLDER_THEME['.cm-placeholder:has(.cm-suggestion)']).toBe(
      false,
    )
  })

  it('preserves placeholder color, single-line ellipsis, and pointer pass-through', () => {
    expect(COMPOSER_PLACEHOLDER_THEME['.cm-placeholder']).toMatchObject({
      maxWidth: '100%',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
      color: 'var(--text-placeholder)',
      pointerEvents: 'none',
    })
  })
})
