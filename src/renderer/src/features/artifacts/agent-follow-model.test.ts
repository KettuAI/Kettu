import { describe, expect, it } from 'vitest'
import { jsonWords, jsonWordsSoFar } from './agent-follow-model'

describe('jsonWordsSoFar', () => {
  it('reads a string cut where the passage ends', () => {
    expect(jsonWordsSoFar('"Formats, and no')).toBe('Formats, and no')
    expect(jsonWordsSoFar('"title": "Plan the roll')).toBe('Plan the roll')
  })

  it('reads whole strings as they are', () => {
    expect(jsonWordsSoFar('"Formats"')).toBe('Formats')
  })

  it('drops an escape cut in half', () => {
    expect(jsonWordsSoFar('"say \\')).toBe('say')
  })

  it('has no words for nothing', () => {
    expect(jsonWordsSoFar(null)).toBeNull()
    expect(jsonWordsSoFar('"')).toBeNull()
  })
})

describe('jsonWords', () => {
  it('skips keys without pairing the quotes around them wrongly', () => {
    expect(jsonWords('"title": "Plan", "v": "Rollout plan"')).toBe('Rollout plan')
  })
})
