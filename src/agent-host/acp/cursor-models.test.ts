import { describe, expect, it } from 'vitest'
import { missingCursorModels } from './cursor-models'

const listed = [
  { value: 'default', name: 'Auto' },
  { value: 'claude-opus-4-5', name: 'Opus 4.5' },
  { value: 'gpt-6.3-codex[reasoning=medium]', name: 'Codex 6.3' },
  { value: 'composer-2', name: 'Composer 2' },
]

describe('missingCursorModels', () => {
  it('knows the variants of a listed model', () => {
    const variants = [
      'auto',
      'claude-4.5-opus',
      'claude-4.5-opus-high',
      'claude-4.5-opus-high-thinking',
      'gpt-6.3-codex-xhigh-fast',
      'composer-2-fast',
    ]
    expect(missingCursorModels(variants, listed)).toEqual([])
  })

  it('names a new base model once, by its shortest id', () => {
    const ids = [
      'claude-5.6-opus-high-thinking',
      'claude-5.6-opus-high',
      'composer-3-fast',
      'composer-3',
      'claude-4.5-sonnet',
      'gpt-6.3',
    ]
    expect(missingCursorModels(ids, listed).sort()).toEqual([
      'claude-4.5-sonnet',
      'claude-5.6-opus-high',
      'composer-3',
      'gpt-6.3',
    ])
  })

  it('leaves out what it cannot reduce to a base model', () => {
    expect(missingCursorModels(['', 'stealth', 'composer-2-turbo'], listed)).toEqual([])
  })
})
