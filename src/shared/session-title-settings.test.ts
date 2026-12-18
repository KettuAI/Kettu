import { describe, expect, it } from 'vitest'
import enSettings from '@shared/locales/en/settings.json'
import zhSettings from '@shared/locales/zh-CN/settings.json'
import {
  AGENT_SESSION_ROW_ORDER,
  localizeUpstreamTitlesState,
  orderAgentSessionRows,
  type AgentSessionRowId,
} from './session-title-settings'

describe('dependent upstream title localization setting (#6630)', () => {
  it('places localize-upstream-titles directly below session-titles in Sessions & runs', () => {
    const parentIndex = AGENT_SESSION_ROW_ORDER.indexOf('session-titles')
    const childIndex = AGENT_SESSION_ROW_ORDER.indexOf('localize-upstream-titles')
    expect(parentIndex).toBeGreaterThanOrEqual(0)
    expect(childIndex).toBe(parentIndex + 1)

    const rows = Object.fromEntries(AGENT_SESSION_ROW_ORDER.map((id) => [id, { id }])) as Record<
      AgentSessionRowId,
      { id: AgentSessionRowId }
    >
    expect(orderAgentSessionRows(rows).map((row) => row.id)).toEqual([...AGENT_SESSION_ROW_ORDER])
  })

  it('disables the child switch and swaps in the disabled description when sessionTitles is off while keeping stored values', () => {
    expect(
      localizeUpstreamTitlesState({ sessionTitles: false, localizeUpstreamTitles: true }),
    ).toEqual({
      checked: true,
      disabled: true,
      descriptionKey: 'general.localizeUpstreamTitles.descriptionDisabled',
    })

    expect(
      localizeUpstreamTitlesState({ sessionTitles: false, localizeUpstreamTitles: false }),
    ).toEqual({
      checked: false,
      disabled: true,
      descriptionKey: 'general.localizeUpstreamTitles.descriptionDisabled',
    })
  })

  it('restores the interactive state and normal description when sessionTitles is on or defaulted', () => {
    expect(
      localizeUpstreamTitlesState({ sessionTitles: true, localizeUpstreamTitles: true }),
    ).toEqual({
      checked: true,
      disabled: false,
      descriptionKey: undefined,
    })

    expect(
      localizeUpstreamTitlesState({ sessionTitles: true, localizeUpstreamTitles: false }),
    ).toEqual({
      checked: false,
      disabled: false,
      descriptionKey: undefined,
    })

    expect(localizeUpstreamTitlesState({})).toEqual({
      checked: true,
      disabled: false,
      descriptionKey: undefined,
    })
  })

  it('ships the approved zh-CN and en disabled descriptions', () => {
    expect(zhSettings.general.localizeUpstreamTitles.descriptionDisabled).toBe(
      '仅在上方开启「为新会话生成标题」时生效。',
    )
    expect(enSettings.general.localizeUpstreamTitles.descriptionDisabled).toBe(
      'Only applies when "Generate titles for new sessions" is on above.',
    )
  })
})
