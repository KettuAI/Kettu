// Verifies routine duplication draft cloning, copy name clamping, and running duration formatting.

import { beforeAll, describe, expect, it } from 'vitest'
import { ROUTINE_NAME_CHARS, type Routine } from '@shared/routines'
import zhRoutines from '@shared/locales/zh-CN/routines.json'
import { i18n } from '@renderer/lib/i18n'
import { duplicateRoutineDraft, duplicateRoutineName, runningFor } from './model'

function makeRoutine(overrides: Partial<Routine> = {}): Routine {
  return {
    id: 'r-abcdef123456',
    name: 'Morning triage',
    prompt: 'Summarize open pull requests and urgent issues.',
    agentId: 'claude-code',
    projectPath: '/workspace/kettu',
    botId: 'bot-1',
    options: [
      { id: 'model', value: 'claude-opus-4-1' },
      { id: 'thought_level', value: 'high' },
    ],
    trigger: {
      kind: 'schedule',
      schedule: { kind: 'weekly', days: [1, 3, 5], time: '09:30' },
    },
    scope: { level: 'edit', web: true },
    permissionMode: 'accept-edits',
    allowSubsessions: true,
    timeLimitMinutes: 120,
    keptRunSessions: 50,
    enabled: true,
    createdAt: 100,
    updatedAt: 200,
    checkedThrough: 200,
    ...overrides,
  }
}

describe('routines model helpers', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('en')
  })

  it('duplicates every configurable routine field without sharing mutable references', () => {
    const source = makeRoutine()
    const draft = duplicateRoutineDraft(source)

    expect(draft).toEqual({
      name: 'Morning triage (Copy)',
      prompt: source.prompt,
      agentId: 'claude-code',
      projectPath: '/workspace/kettu',
      botId: 'bot-1',
      options: [
        { id: 'model', value: 'claude-opus-4-1' },
        { id: 'thought_level', value: 'high' },
      ],
      trigger: {
        kind: 'schedule',
        schedule: { kind: 'weekly', days: [1, 3, 5], time: '09:30' },
      },
      scope: { level: 'edit', web: true },
      permissionMode: 'accept-edits',
      allowSubsessions: true,
      timeLimitMinutes: 120,
      keptRunSessions: 50,
    })

    // Mutating the copied draft must not affect the source routine.
    if (draft.trigger.schedule.kind === 'weekly') draft.trigger.schedule.days.push(6)
    draft.options[0]!.value = 'changed'
    draft.scope.web = false

    expect(source.trigger.schedule).toEqual({ kind: 'weekly', days: [1, 3, 5], time: '09:30' })
    expect(source.options[0]!.value).toBe('claude-opus-4-1')
    expect(source.scope.web).toBe(true)
  })

  it('preserves null projectPath and omits unset optional fields when duplicating', () => {
    const source = makeRoutine({
      projectPath: null,
      botId: undefined,
      permissionMode: undefined,
      allowSubsessions: undefined,
      trigger: { kind: 'schedule', schedule: { kind: 'cron', expression: '0 9 * * 1-5' } },
    })
    const draft = duplicateRoutineDraft(source)

    expect(draft.projectPath).toBeNull()
    expect(draft.trigger.schedule).toEqual({ kind: 'cron', expression: '0 9 * * 1-5' })
    expect('botId' in draft).toBe(false)
    expect('permissionMode' in draft).toBe(false)
    expect('allowSubsessions' in draft).toBe(false)
  })

  it('clamps duplicated routine names to ROUTINE_NAME_CHARS while keeping the copy suffix', async () => {
    const longName = 'A'.repeat(ROUTINE_NAME_CHARS)
    const duplicated = duplicateRoutineName(longName)

    expect(duplicated.length).toBeLessThanOrEqual(ROUTINE_NAME_CHARS)
    expect(duplicated.endsWith('(Copy)')).toBe(true)
    expect(duplicateRoutineName('   ')).toBe('')

    await i18n.changeLanguage('zh-CN')
    try {
      const zhSuffix = zhRoutines.routine.duplicateName.replace('{{name}}', '')
      expect(duplicateRoutineName('Morning triage')).toBe(`Morning triage${zhSuffix}`)
      const longZh = duplicateRoutineName('B'.repeat(ROUTINE_NAME_CHARS))
      expect(longZh.length).toBeLessThanOrEqual(ROUTINE_NAME_CHARS)
      expect(longZh.endsWith(zhSuffix)).toBe(true)
    } finally {
      await i18n.changeLanguage('en')
    }
  })

  it('formats active run elapsed durations with second precision under an hour', () => {
    const start = 1_000_000
    expect(runningFor(start, start + 18_400)).toBe('18s')
    expect(runningFor(start, start + 78_900)).toBe('1m 18s')
    expect(runningFor(start, start + 3_900_000)).toBe('1h 5m')
    expect(runningFor(start, start - 5_000)).toBe('0s')
  })
})
