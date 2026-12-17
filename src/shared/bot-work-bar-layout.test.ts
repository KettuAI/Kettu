import { describe, expect, it } from 'vitest'
import {
  BOT_WORK_BAR_MIN_EMERGENCY_STATUS_WIDTH,
  BOT_WORK_BAR_MIN_STATUS_WIDTH,
  formatBotWorkStatusTitle,
  resolveBotWorkBarMode,
  type BotWorkBarMetrics,
} from './bot-work-bar-layout'

function makeMetrics(overrides: Partial<BotWorkBarMetrics> = {}): BotWorkBarMetrics {
  return {
    availableWidth: 704,
    gap: 10,
    leadingWidth: 20,
    leadingCount: 1,
    primaryActionsWidth: 60,
    primaryActionsCount: 1,
    fullBadgeWidth: 112,
    shortBadgeWidth: 58,
    secondaryActionsWidth: 96 + 98 + 108,
    secondaryActionsCount: 3,
    moreButtonWidth: 26,
    ...overrides,
  }
}

describe('resolveBotWorkBarMode', () => {
  it('stays expanded before the bar has a measured width', () => {
    expect(resolveBotWorkBarMode(makeMetrics({ availableWidth: 0 }))).toBe('expanded')
    expect(resolveBotWorkBarMode(makeMetrics({ availableWidth: -12 }))).toBe('expanded')
  })

  it('keeps expanded layout unchanged when everything fits with at least 120px for status text', () => {
    // 20 (avatar) + 120 (status) + 112 (badge) + 60 (stop) + 302 (3 secondary) + 6*10 (gaps) = 674
    const metrics = makeMetrics({ availableWidth: 674 })
    expect(resolveBotWorkBarMode(metrics)).toBe('expanded')
    expect(resolveBotWorkBarMode(makeMetrics({ availableWidth: 760 }))).toBe('expanded')
  })

  it('collapses secondary actions into the overflow menu on measured overflow even in a ~728px column with a long Bot name', () => {
    // Normal ~728px card => ~704px inner content width. Long Bot name makes the Tell Bot button wider.
    const metrics = makeMetrics({
      availableWidth: 704,
      secondaryActionsWidth: 108 + 165 + 118, // total 391 => expanded needed = 763 > 704
    })
    expect(resolveBotWorkBarMode(metrics)).toBe('collapsed')
  })

  it('collapses secondary actions as soon as available width drops 1px below expanded requirement', () => {
    // Expanded needed = 674; at 673 it collapses to 'collapsed'.
    expect(resolveBotWorkBarMode(makeMetrics({ availableWidth: 673 }))).toBe('collapsed')
  })

  it('shortens the permission badge when collapsed mode with full badge still cannot preserve 120px status width', () => {
    // Collapsed needed = 20 + 120 + 112 + 60 + 26 + 4*10 = 378
    expect(resolveBotWorkBarMode(makeMetrics({ availableWidth: 378 }))).toBe('collapsed')
    expect(resolveBotWorkBarMode(makeMetrics({ availableWidth: 377 }))).toBe('compact')
  })

  it('keeps compact mode with visible status text in a 360px main pane (~272px bar content) for normal running sessions', () => {
    // zh-CN running with short full-access badge (58px): fixed = 20 + 58 + 60 + 26 + 4*10 = 204 => 68px left >= 40px
    expect(resolveBotWorkBarMode(makeMetrics({ availableWidth: 272 }))).toBe('compact')

    // en running with "Full access" (68px): fixed = 20 + 68 + 62 + 26 + 4*10 = 216 => 56px left >= 40px
    expect(
      resolveBotWorkBarMode(
        makeMetrics({
          availableWidth: 272,
          primaryActionsWidth: 62,
          fullBadgeWidth: 126,
          shortBadgeWidth: 68,
        }),
      ),
    ).toBe('compact')
  })

  it('moves the permission badge into the overflow menu as an extreme-narrow safety net so the card never overflows at 360px', () => {
    // en running with long "Read-write + commands" (134px) at 272px inner width:
    // fixed = 20 + 134 + 62 + 26 + 4*10 = 282 > 272 => must not overflow
    expect(
      resolveBotWorkBarMode(
        makeMetrics({
          availableWidth: 272,
          primaryActionsWidth: 62,
          fullBadgeWidth: 192,
          shortBadgeWidth: 134,
        }),
      ),
    ).toBe('badge-in-menu')

    // awaiting_permission (avatar + attn dot + Review approval + Stop + badge + More) at 272px inner width
    expect(
      resolveBotWorkBarMode(
        makeMetrics({
          availableWidth: 272,
          leadingWidth: 20 + 12,
          leadingCount: 2,
          primaryActionsWidth: 106 + 62,
          primaryActionsCount: 2,
          fullBadgeWidth: 126,
          shortBadgeWidth: 68,
        }),
      ),
    ).toBe('badge-in-menu')
  })

  it('never enters compact or badge-in-menu when no execution level badge is rendered', () => {
    const noBadge = makeMetrics({
      availableWidth: 260,
      fullBadgeWidth: 0,
      shortBadgeWidth: 0,
    })
    expect(resolveBotWorkBarMode(noBadge)).toBe('collapsed')
    expect(
      resolveBotWorkBarMode({
        ...noBadge,
        availableWidth: 600,
      }),
    ).toBe('expanded')
  })

  it('transitions monotonically across widths without hysteresis oscillation', () => {
    const base = makeMetrics({
      leadingWidth: 20 + 12,
      leadingCount: 2,
      primaryActionsWidth: 68 + 60,
      primaryActionsCount: 2,
      fullBadgeWidth: 112,
      shortBadgeWidth: 58,
      secondaryActionsWidth: 320,
      secondaryActionsCount: 3,
      moreButtonWidth: 26,
    })
    const widths = [820, 620, 440, 272, 440, 620, 820]
    const modes = widths.map((availableWidth) => resolveBotWorkBarMode({ ...base, availableWidth }))
    expect(modes).toEqual([
      'expanded',
      'collapsed',
      'compact',
      'badge-in-menu',
      'compact',
      'collapsed',
      'expanded',
    ])
  })

  it('exposes the approved 120px status reserve and positive emergency floor', () => {
    expect(BOT_WORK_BAR_MIN_STATUS_WIDTH).toBe(120)
    expect(BOT_WORK_BAR_MIN_EMERGENCY_STATUS_WIDTH).toBeGreaterThan(0)
    expect(BOT_WORK_BAR_MIN_EMERGENCY_STATUS_WIDTH).toBeLessThan(BOT_WORK_BAR_MIN_STATUS_WIDTH)
  })
})

describe('formatBotWorkStatusTitle', () => {
  it('strips Trans inline markup for both zh-CN and en status strings', () => {
    expect(
      formatBotWorkStatusTitle(
        (bot) => `<b>${bot}</b> 正在运行这段会话<span> · 仅可查看</span>`,
        '研发管家',
      ),
    ).toBe('研发管家 正在运行这段会话 · 仅可查看')

    expect(
      formatBotWorkStatusTitle(
        (bot) => `<b>${bot}</b> is waiting for approval<span> · Watch-only</span>`,
        'Release Coordinator',
      ),
    ).toBe('Release Coordinator is waiting for approval · Watch-only')
  })

  it('preserves angle brackets inside a Bot name', () => {
    expect(
      formatBotWorkStatusTitle(
        (bot) => `<b>${bot}</b> ran this session<span> · Watch-only</span>`,
        '<b>QA</b> Bot',
      ),
    ).toBe('<b>QA</b> Bot ran this session · Watch-only')
  })
})
