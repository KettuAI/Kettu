import { describe, expect, it } from 'vitest'
import type { ConfigOption } from '@shared/thread'
import {
  agySuggestMode,
  codexSuggestMode,
  echoesInternalPrompt,
  planModeOn,
  resolvedAgySuggestMode,
  resolvedCodexSuggestMode,
  SUGGEST_MARKER_PROMPT,
  suggestionRoute,
  suggestionText,
  switchedSuggestRoute,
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

  it('keeps host-side planModeOn() detection intact for Kettu and Codex collaboration plan modes', () => {
    expect(planModeOn(modeConfig('plan'))).toBe(true)
    expect(planModeOn(modeConfig('default'))).toBe(false)
    expect(planModeOn(modeConfig('auto'))).toBe(false)
    expect(planModeOn(modeConfig('full-access'))).toBe(false)
    expect(
      planModeOn([
        ...modeConfig('agent-full-access'),
        {
          id: 'collaboration_mode',
          name: 'Collaboration',
          category: 'other',
          type: 'select',
          value: 'plan',
          choices: [
            { value: 'default', name: 'Default' },
            { value: 'plan', name: 'Plan' },
          ],
        },
      ]),
    ).toBe(true)
    expect(
      planModeOn([
        ...modeConfig('agent-full-access'),
        {
          id: 'collaboration_mode',
          name: 'Collaboration',
          category: 'other',
          type: 'select',
          value: 'default',
          choices: [
            { value: 'default', name: 'Default' },
            { value: 'plan', name: 'Plan' },
          ],
        },
      ]),
    ).toBe(false)
    expect(planModeOn([])).toBe(false)
  })

  it('routes Antigravity and Codex to marker mode by default, supports env fallbacks, and filters internal prompt echoes', () => {
    expect(agySuggestMode(undefined)).toBe('marker')
    expect(agySuggestMode('tool')).toBe('tool')
    expect(agySuggestMode('off')).toBe('off')

    expect(codexSuggestMode(undefined)).toBe('marker')
    expect(codexSuggestMode('marker')).toBe('marker')
    expect(codexSuggestMode('fork')).toBe('fork')
    expect(codexSuggestMode('sample')).toBe('fork')
    expect(codexSuggestMode('codex')).toBe('fork')
    expect(codexSuggestMode('off')).toBe('off')
    expect(codexSuggestMode('unexpected')).toBe('marker')

    expect(suggestionRoute('antigravity', null, true, 'marker')).toBe('marker')
    expect(suggestionRoute('antigravity', null, true, 'tool')).toBe('tool')
    expect(suggestionRoute('antigravity', null, true, 'off')).toBeNull()

    expect(suggestionRoute('codex', { forkSession: true }, false, 'marker', 'marker')).toBe(
      'marker',
    )
    expect(suggestionRoute('codex', { forkSession: true }, false, 'marker', 'fork')).toBe('codex')
    expect(suggestionRoute('codex', { forkSession: true }, false, 'marker', 'off')).toBeNull()

    expect(echoesInternalPrompt(SUGGEST_MARKER_PROMPT)).toBe(true)
    expect(suggestionText(SUGGEST_MARKER_PROMPT)).toBeNull()
    expect(suggestionText('Run the unit tests now')).toBe('Run the unit tests now')
  })

  it('re-selects default suggestRoute when switching back to earlier Codex or Antigravity threads (#10979)', () => {
    expect(switchedSuggestRoute('codex', 'bot_main', true, true, 'marker', 'marker')).toBe('marker')
    expect(switchedSuggestRoute('codex', 'user', true, true, 'marker', 'fork')).toBe('fork')
    expect(switchedSuggestRoute('codex', 'user', false, true, 'marker', 'marker')).toBe('off')
    expect(switchedSuggestRoute('codex', 'user', true, false, 'marker', 'marker')).toBeUndefined()
    expect(
      switchedSuggestRoute('codex', 'subagent', true, true, 'marker', 'marker'),
    ).toBeUndefined()

    expect(switchedSuggestRoute('antigravity', 'bot_main', true, true, 'marker', 'marker')).toBe(
      'marker',
    )
    expect(switchedSuggestRoute('antigravity', 'user', true, true, 'tool', 'marker')).toBe('tool')
    expect(switchedSuggestRoute('antigravity', 'user', false, true, 'marker', 'marker')).toBe('off')
    expect(
      switchedSuggestRoute('claude-code', 'user', true, true, 'marker', 'marker'),
    ).toBeUndefined()

    // Legacy fallbacks still apply only when unpinned on an existing non-fresh session.
    expect(resolvedCodexSuggestMode({ acpSessionId: 'thr-1' }, false)).toBe('fork')
    expect(resolvedCodexSuggestMode({ acpSessionId: 'thr-1', suggestRoute: 'marker' }, false)).toBe(
      'marker',
    )
    expect(
      resolvedAgySuggestMode({ acpSessionId: 'agy-1', systemPromptSentTo: 'agy-1' }, false),
    ).toBe('tool')
    expect(
      resolvedAgySuggestMode(
        { acpSessionId: 'agy-1', systemPromptSentTo: 'agy-1', suggestRoute: 'marker' },
        false,
      ),
    ).toBe('marker')
  })
})
