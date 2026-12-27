import { cleanup, render } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { contextSummary, formatPartShare } from '@renderer/features/session/composer/context-bar'
import { ContextButton } from '@renderer/features/session/composer/usage'
import { contextShare } from '@renderer/features/session/session-family-model'
import { applyLanguage } from '@renderer/lib/i18n'
import { mountGuard, seedStores, settle } from './fixtures'

MotionGlobalConfig.skipAnimations = true

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  guard.restore()
})

describe('Context usage percentage clamping (#12887)', () => {
  it('clamps contextSummary, formatPartShare, contextShare, and ContextButton display to at most 100%', async () => {
    const overUsage = { used: 1_570_000, size: 1_000_000, cost: null, tokens: null }

    const summary = contextSummary(overUsage, null)
    expect(summary.percent).toBe(100)
    expect(summary.over).toBe(570_000)
    expect(summary.level).toBe('full')
    expect(formatPartShare(1_300_000, 1_000_000)).toBe('100%')
    expect(contextShare(overUsage)).toBe(1)

    const { container } = render(
      <TooltipProvider>
        <ContextButton
          sessionId="s1"
          agentId="claude-code"
          idle={false}
          closed={false}
          reports={false}
          direct={false}
          live={false}
          usage={overUsage}
          limits={[]}
          holding={[]}
          account={null}
          model="Claude Opus"
        />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    const percentEl = container.querySelector('.kettu-tray-meter__percent')
    expect(percentEl?.textContent).toBe('100%')
    guard.expectNoCrash('ContextButton with over-window usage')
  })
})
