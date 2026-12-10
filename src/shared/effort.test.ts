import { describe, expect, it } from 'vitest'
import type { ConfigOption } from './thread'
import { carriedEffort, loweredEffort, loweredLevel, lowestEffort } from './effort'

function effortOption(
  value: string,
  values: readonly string[],
  id = 'thought_level',
): ConfigOption {
  return {
    id,
    name: 'Thinking',
    category: 'thought_level',
    type: 'select',
    value,
    choices: values.map((choice) => ({ value: choice, name: choice })),
  }
}

describe('effort selection helpers', () => {
  it('picks the lowest ranked effort offered across Codex, Pi and OpenCode conventions', () => {
    expect(lowestEffort(['high', 'medium', 'low', 'none'])).toBe('none')
    expect(lowestEffort(['high', 'medium', 'low', 'off'])).toBe('off')
    expect(lowestEffort(['high', 'medium', 'low', 'minimal'])).toBe('minimal')
    expect(lowestEffort(['xhigh', 'high', 'medium', 'low'])).toBe('low')
    expect(lowestEffort(['high', 'medium'])).toBe('medium')
    expect(lowestEffort(['default', 'custom'])).toBeNull()
    expect(lowestEffort([])).toBeNull()
  })

  it('lowers thinking effort for lightweight forks without raising already-low or default levels', () => {
    // Codex and Pi ranked choices.
    expect(loweredEffort(['none', 'low', 'medium', 'high'], 'high')).toBe('none')
    expect(loweredEffort(['off', 'minimal', 'low', 'medium', 'high'], 'high')).toBe('off')
    expect(loweredEffort(['minimal', 'low', 'medium', 'high'], 'xhigh')).toBe('minimal')
    expect(loweredEffort(['low', 'medium', 'high', 'xhigh'], 'high')).toBe('low')
    expect(loweredEffort(['low', 'medium', 'high'], 'low')).toBeNull()
    expect(loweredEffort(['medium', 'high'], 'high')).toBe('medium')
    expect(loweredEffort(['medium', 'high'], 'medium')).toBeNull()
    expect(loweredEffort(['medium', 'high'], 'low')).toBeNull()
    expect(loweredEffort(['high'], 'high')).toBeNull()
    expect(loweredEffort(['low', 'medium', 'high'], null)).toBe('low')

    // OpenCode variants with a trailing 'default' (no-variant) choice.
    expect(loweredEffort(['low', 'high', 'default'], 'high')).toBe('low')
    expect(loweredEffort(['low', 'high', 'default'], 'default')).toBe('low')
    expect(loweredEffort(['low', 'high', 'default'], 'low')).toBeNull()
    expect(loweredEffort(['medium', 'high', 'default'], 'high')).toBe('medium')
    expect(loweredEffort(['medium', 'high', 'default'], 'medium')).toBeNull()
    expect(loweredEffort(['medium', 'high', 'default'], 'default')).toBeNull()
    expect(loweredEffort(['high', 'max', 'default'], 'max')).toBe('default')
    expect(loweredEffort(['high', 'default'], 'high')).toBe('default')
    expect(loweredEffort(['high', 'default'], 'default')).toBeNull()
  })

  it('resolves loweredLevel from a ConfigOption and keeps carriedEffort intact', () => {
    expect(loweredLevel(effortOption('high', ['off', 'minimal', 'low', 'high']))).toBe('off')
    expect(loweredLevel(effortOption('high', ['low', 'high', 'default'], 'effort'))).toBe('low')
    expect(loweredLevel(effortOption('low', ['low', 'high', 'default'], 'effort'))).toBeNull()
    expect(loweredLevel(undefined)).toBeNull()
    expect(carriedEffort(['low', 'medium'], 'high')).toBe('medium')
  })
})
