import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import enSession from '@shared/locales/en/session.json'
import zhSession from '@shared/locales/zh-CN/session.json'
import {
  HEADER_CHIP_PRIORITY,
  computeSessionHeaderLayout,
  type HeaderChipDescriptor,
} from './session-header-layout'

function baseKeys(obj: Record<string, unknown>): string[] {
  return [...new Set(Object.keys(obj).map((k) => k.replace(/_(one|other)$/, '')))].sort()
}

describe('computeSessionHeaderLayout', () => {
  const screenshotChips: HeaderChipDescriptor[] = [
    {
      id: 'family',
      priority: HEADER_CHIP_PRIORITY.familyQuiet,
      fullWidth: 112,
      compactWidth: 40,
    },
    {
      id: 'workspace',
      priority: HEADER_CHIP_PRIORITY.workspace,
      fullWidth: 165,
      compactWidth: 48,
    },
  ]

  it('defaults to wide with all chips visible when width has not been measured yet', () => {
    const res = computeSessionHeaderLayout({
      contentWidth: null,
      hasCrumb: false,
      hasRoundBadge: false,
      chips: screenshotChips,
    })
    expect(res).toEqual({
      tier: 'wide',
      visibleIds: ['family', 'workspace'],
      hiddenIds: [],
    })
  })

  it('keeps full labels on a wide bar when side panel is collapsed', () => {
    const res = computeSessionHeaderLayout({
      contentWidth: 920,
      hasCrumb: false,
      hasRoundBadge: false,
      chips: screenshotChips,
    })
    expect(res).toEqual({
      tier: 'wide',
      visibleIds: ['family', 'workspace'],
      hiddenIds: [],
    })
  })

  it('switches screenshot scenario (445px header / ~360px content) to compact narrow pills without overflow', () => {
    const res = computeSessionHeaderLayout({
      contentWidth: 360,
      hasCrumb: false,
      hasRoundBadge: false,
      chips: screenshotChips,
    })
    expect(res).toEqual({
      tier: 'narrow',
      visibleIds: ['family', 'workspace'],
      hiddenIds: [],
    })
  })

  it('retains highest-priority alerts/plan and folds lower-priority chips into overflow on extreme stacking', () => {
    const stacked: HeaderChipDescriptor[] = [
      {
        id: 'family',
        priority: HEADER_CHIP_PRIORITY.familyAlert,
        fullWidth: 132,
        compactWidth: 40,
      },
      {
        id: 'branch',
        priority: HEADER_CHIP_PRIORITY.branch,
        fullWidth: 96,
        compactWidth: 38,
      },
      {
        id: 'workspace',
        priority: HEADER_CHIP_PRIORITY.workspace,
        fullWidth: 165,
        compactWidth: 48,
      },
      {
        id: 'pr',
        priority: HEADER_CHIP_PRIORITY.pr,
        fullWidth: 64,
        compactWidth: 58,
      },
      {
        id: 'plan',
        priority: HEADER_CHIP_PRIORITY.planActive,
        fullWidth: 196,
        compactWidth: 50,
        iconWidth: 26,
      },
      {
        id: 'viewers',
        priority: HEADER_CHIP_PRIORITY.viewers,
        fullWidth: 120,
        compactWidth: 38,
      },
    ]

    // Extreme narrow bar (~345px top bar => ~265px content width):
    // keeps waiting family alert (priority 10) + compact plan ring (priority 25), folds rest into +4.
    const xs = computeSessionHeaderLayout({
      contentWidth: 265,
      hasCrumb: false,
      hasRoundBadge: false,
      chips: stacked,
    })
    expect(xs.tier).toBe('xs')
    expect(xs.visibleIds).toEqual(['family', 'plan'])
    expect(xs.hiddenIds).toEqual(['branch', 'workspace', 'pr', 'viewers'])

    // Mid-narrow bar (~460px top bar => ~375px content width):
    // keeps family, workspace, plan in original order and folds branch, pr, viewers.
    const narrow = computeSessionHeaderLayout({
      contentWidth: 375,
      hasCrumb: false,
      hasRoundBadge: false,
      chips: stacked,
    })
    expect(narrow.tier).toBe('narrow')
    expect(narrow.visibleIds).toEqual(['family', 'workspace', 'plan'])
    expect(narrow.hiddenIds).toEqual(['branch', 'pr', 'viewers'])
  })

  it('keeps sandbox-limited workspace warnings visible ahead of passive branch and viewer chips', () => {
    const warnSet: HeaderChipDescriptor[] = [
      {
        id: 'branch',
        priority: HEADER_CHIP_PRIORITY.branch,
        fullWidth: 96,
        compactWidth: 38,
      },
      {
        id: 'workspace',
        priority: HEADER_CHIP_PRIORITY.workspaceWarn,
        fullWidth: 165,
        compactWidth: 48,
      },
      {
        id: 'viewers',
        priority: HEADER_CHIP_PRIORITY.viewers,
        fullWidth: 120,
        compactWidth: 38,
      },
    ]

    const res = computeSessionHeaderLayout({
      contentWidth: 260,
      hasCrumb: false,
      hasRoundBadge: false,
      chips: warnSet,
    })
    expect(res.visibleIds).toContain('workspace')
    expect(res.hiddenIds).toContain('viewers')
  })

  it('switches worktree chip to icon-only width in narrow bars', () => {
    const worktreeSet: HeaderChipDescriptor[] = [
      {
        id: 'worktree',
        priority: HEADER_CHIP_PRIORITY.worktree,
        fullWidth: 168,
        compactWidth: 96,
        iconWidth: 26,
        iconAtNarrow: true,
      },
      {
        id: 'pr',
        priority: HEADER_CHIP_PRIORITY.pr,
        fullWidth: 64,
        compactWidth: 58,
      },
    ]

    const narrow = computeSessionHeaderLayout({
      contentWidth: 330,
      hasCrumb: false,
      hasRoundBadge: false,
      chips: worktreeSet,
    })
    expect(narrow.tier).toBe('narrow')
    expect(narrow.visibleIds).toEqual(['worktree', 'pr'])
    expect(narrow.hiddenIds).toEqual([])
  })

  it('avoids hiding a single compact chip into an equal-width +1 pill when nearly fitting', () => {
    const solo: HeaderChipDescriptor[] = [
      {
        id: 'workspace',
        priority: HEADER_CHIP_PRIORITY.workspace,
        fullWidth: 165,
        compactWidth: 48,
      },
    ]
    const res = computeSessionHeaderLayout({
      contentWidth: 196,
      hasCrumb: false,
      hasRoundBadge: false,
      chips: solo,
    })
    expect(res.visibleIds).toEqual(['workspace'])
    expect(res.hiddenIds).toEqual([])
  })
})

describe('session header compact CSS & locale contracts', () => {
  it('prevents family, branch, and plan chips from shrinking to empty ellipses', () => {
    const css = readFileSync(
      fileURLToPath(new URL('../../styles/session.css', import.meta.url)),
      'utf8',
    )
    expect(css).toMatch(/\.ks-family-chip\s*\{\s*flex:\s*none;/)
    expect(css).toMatch(/\.ks-branch-chip\s*\{\s*flex:\s*none;/)
    expect(css).toMatch(/\.ks-plan-chip\s*\{\s*flex:\s*none;/)
    expect(css).toContain('.ks-chip__short')
    expect(css).toContain('.ks-chip__chev')
    expect(css).toContain('.ks-overflow-list')
  })

  it('keeps en and zh-CN headerOverflow locale keys aligned', () => {
    expect(baseKeys(zhSession.headerOverflow)).toEqual(baseKeys(enSession.headerOverflow))
  })
})
