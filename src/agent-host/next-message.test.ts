import { describe, expect, it } from 'vitest'
import type { ConfigOption } from '@shared/thread'
import {
  agySuggestMode,
  echoesInternalPrompt,
  planModeOn,
  SUGGEST_MARKER_PROMPT,
  suggestionRoute,
  suggestionText,
} from './next-message'

function modeConfig(value: string): ConfigOption[] {
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value,
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'auto', name: 'Auto' },
        { value: 'plan', name: 'Plan' },
        { value: 'full-access', name: 'Full access' },
      ],
    },
  ]
}

describe('next-message suggestion prompt and plan-mode gating (#5562)', () => {
  it('omits plan-mode prohibition from SUGGEST_MARKER_PROMPT while keeping marker rules intact', () => {
    expect(SUGGEST_MARKER_PROMPT).toContain('<!--kettu-next: MESSAGE-->')
    expect(SUGGEST_MARKER_PROMPT).toContain('Place it outside any code block.')
    expect(SUGGEST_MARKER_PROMPT).toContain('Omit it if nothing likely comes next.')
    expect(SUGGEST_MARKER_PROMPT).toContain('Subagents must not emit it.')
    // Must not tell the model to omit suggestions in plan mode, which collides with Antigravity
    // Orchestrator's internal planning turns; Kettu suppresses plan mode on the host side.
    expect(SUGGEST_MARKER_PROMPT.toLowerCase()).not.toContain('plan mode')
  })

  it('keeps host-side planModeOn() detection intact for Kettu plan mode', () => {
    expect(planModeOn(modeConfig('plan'))).toBe(true)
    expect(planModeOn(modeConfig('default'))).toBe(false)
    expect(planModeOn(modeConfig('auto'))).toBe(false)
    expect(planModeOn(modeConfig('full-access'))).toBe(false)
    expect(planModeOn([])).toBe(false)
  })

  it('routes Antigravity marker mode by default and filters internal prompt echoes', () => {
    expect(agySuggestMode(undefined)).toBe('marker')
    expect(agySuggestMode('tool')).toBe('tool')
    expect(agySuggestMode('off')).toBe('off')

    expect(suggestionRoute('antigravity', null, true, 'marker')).toBe('marker')
    expect(suggestionRoute('antigravity', null, true, 'tool')).toBe('tool')
    expect(suggestionRoute('antigravity', null, true, 'off')).toBeNull()

    expect(echoesInternalPrompt(SUGGEST_MARKER_PROMPT)).toBe(true)
    expect(suggestionText(SUGGEST_MARKER_PROMPT)).toBeNull()
    expect(suggestionText('Run the unit tests now')).toBe('Run the unit tests now')
  })
})
