import { describe, expect, it } from 'vitest'
import { cellSoFar, jsonWords, jsonWordsSoFar } from './agent-follow-model'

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

describe('cellSoFar', () => {
  it('reads the last cell and its value so far', () => {
    expect(cellSoFar('"B2": {\n  "v": 13250,\n  "s": "money"\n},\n"C2": {\n  "v": 169')).toEqual({
      cell: 'C2',
      value: '169',
    })
    expect(cellSoFar('"A7": "Tot')).toEqual({ cell: 'A7', value: 'Tot' })
  })

  it('has an empty value before it arrives, and nothing before a cell', () => {
    expect(cellSoFar('"C2": {\n  "s"')).toEqual({ cell: 'C2', value: '' })
    expect(cellSoFar('{ "v": 3')).toBeNull()
  })
})
