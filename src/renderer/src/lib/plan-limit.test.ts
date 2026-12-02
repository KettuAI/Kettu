import { describe, expect, it } from 'vitest'
import { orderPlanWindows } from './plan-limit'

const HOUR = 3_600_000
const DAY = 24 * HOUR

describe('orderPlanWindows', () => {
  it('keeps multi-window model groups in upstream first-seen group order with longer periods first', () => {
    const ordered = orderPlanWindows([
      { item: 'seven_day_gemini_models', scope: 'Gemini Models', length: 7 * DAY },
      { item: 'five_hour_gemini_models', scope: 'Gemini Models', length: 5 * HOUR },
      {
        item: 'seven_day_claude_and_gpt_models',
        scope: 'Claude and GPT models',
        length: 7 * DAY,
      },
      {
        item: 'five_hour_claude_and_gpt_models',
        scope: 'Claude and GPT models',
        length: 5 * HOUR,
      },
    ])

    expect(ordered).toEqual([
      'seven_day_gemini_models',
      'five_hour_gemini_models',
      'seven_day_claude_and_gpt_models',
      'five_hour_claude_and_gpt_models',
    ])
  })

  it('regroups interleaved periods and normalizes case when grouping multi-window model pools', () => {
    const ordered = orderPlanWindows([
      { item: 'five_hour_gemini_models', scope: 'Gemini Models', length: 5 * HOUR },
      {
        item: 'five_hour_claude_and_gpt_models',
        scope: 'Claude and GPT models',
        length: 5 * HOUR,
      },
      { item: 'seven_day_gemini_models', scope: 'gemini models', length: 7 * DAY },
      {
        item: 'seven_day_claude_and_gpt_models',
        scope: 'Claude and GPT Models',
        length: 7 * DAY,
      },
    ])

    expect(ordered).toEqual([
      'seven_day_gemini_models',
      'five_hour_gemini_models',
      'seven_day_claude_and_gpt_models',
      'five_hour_claude_and_gpt_models',
    ])
  })

  it('supports three or more model groups including mixed single-window groups and trailing untimed entries', () => {
    const ordered = orderPlanWindows([
      { item: 'five_hour_gemini', scope: 'Gemini', length: 5 * HOUR },
      { item: 'seven_day_flash', scope: 'Flash', length: 7 * DAY },
      { item: 'overage', scope: null, length: -1 },
      { item: 'five_hour_claude', scope: 'Claude', length: 5 * HOUR },
      { item: 'seven_day_gemini', scope: 'Gemini', length: 7 * DAY },
      { item: 'seven_day_claude', scope: 'Claude', length: 7 * DAY },
    ])

    expect(ordered).toEqual([
      'seven_day_gemini',
      'five_hour_gemini',
      'seven_day_flash',
      'seven_day_claude',
      'five_hour_claude',
      'overage',
    ])
  })

  it('keeps plan-wide base pools ordered longest-first with per-model windows inside same-length pools', () => {
    const ordered = orderPlanWindows([
      { item: 'five_hour', scope: null, length: 5 * HOUR },
      { item: 'seven_day_opus', scope: 'Opus', length: 7 * DAY },
      { item: 'seven_day', scope: null, length: 7 * DAY },
      { item: 'seven_day_sonnet', scope: 'Sonnet', length: 7 * DAY },
      { item: 'overage', scope: null, length: -1 },
    ])

    expect(ordered).toEqual([
      'seven_day',
      'seven_day_opus',
      'seven_day_sonnet',
      'five_hour',
      'overage',
    ])
  })

  it('preserves upstream order for same-length scoped windows without a multi-window group and handles empty input', () => {
    expect(orderPlanWindows([])).toEqual([])
    expect(
      orderPlanWindows([
        { item: 'seven_day_gemini', scope: 'Gemini', length: 7 * DAY },
        { item: 'seven_day_claude', scope: 'Claude', length: 7 * DAY },
      ]),
    ).toEqual(['seven_day_gemini', 'seven_day_claude'])
  })
})
