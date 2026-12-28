import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import { summarizeQuotaCards } from '@shared/plan-quota'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { UsageGroup } from '@renderer/features/settings/agent-parts'
import type { UsageCard } from '@renderer/features/usage/plan-cards'
import { QuotaView } from '@renderer/features/usage/plan-limits'
import type { PlanQuotaState, QuotaCardModel } from '@renderer/features/usage/use-plan-quota'
import { applyLanguage } from '@renderer/lib/i18n'
import { useAgentsStore } from '@renderer/stores/agents'
import { seedStores } from './fixtures'

const FALLBACK_URL = 'https://myaccount.google.com/security'
const UPSTREAM_VERIFY_URL =
  'https://accounts.google.com/v3/signin/continue?plt=live&continue=https://developers.google.com/ok'
const LEARN_MORE_URL = 'https://support.google.com/accounts?p=al_alert'
const VERIFY_ERROR =
  'Google Antigravity could not read its plan limits: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.'
const NOW = Date.UTC(2026, 11, 28, 4, 0, 0)

function makeAntigravityStatus(overrides: Partial<AgentStatus> = {}): AgentStatus {
  const base = useAgentsStore.getState().byId['claude-code']!
  return {
    ...base,
    id: 'antigravity',
    harnessId: 'antigravity',
    harnessName: 'Google Antigravity',
    name: 'Google Antigravity',
    limits: [],
    limitsError: VERIFY_ERROR,
    limitsErrorAction: undefined,
    ...overrides,
  }
}

function makeFailedQuota(overrides: Partial<UsageCard> = {}): PlanQuotaState {
  const card: UsageCard = {
    key: 'local:antigravity',
    agentId: 'antigravity',
    harnessId: 'antigravity',
    hostId: null,
    name: 'Google Antigravity',
    email: null,
    plan: null,
    tier: null,
    rings: [],
    state: 'failed',
    readAt: null,
    limitsError: VERIFY_ERROR,
    limitsErrorAction: null,
    places: [{ hostId: null, agentId: 'antigravity', agentName: 'Google Antigravity' }],
    resets: null,
    showHostLabel: false,
    ...overrides,
  }
  const model: QuotaCardModel = {
    key: card.key,
    name: card.name,
    tier: null,
    state: 'failed',
    card,
    windows: [],
    groups: [],
    showGroupHeadings: false,
  }
  return {
    cards: [model],
    externalSections: [],
    hiddenMergedSources: [],
    summaryCards: [model],
    summary: summarizeQuotaCards([model], NOW),
    unreported: [],
    limitsOff: [],
    named: false,
    readAt: NOW,
    reading: false,
    sort: 'risk',
    now: NOW,
    refreshAll: vi.fn(),
    retryCard: vi.fn(),
    retryExternalSource: vi.fn(),
    toggleExternalInRing: vi.fn(),
    toggleExternalCollapsed: vi.fn(),
  }
}

beforeEach(() => {
  applyLanguage('en')
  seedStores()
})

afterEach(() => cleanup())

describe('Antigravity account verification fallback when validation_url is omitted (#11531)', () => {
  it('shows Verify account button pointing to Google account security page with agy guidance in Settings', () => {
    const status = makeAntigravityStatus({
      limitsErrorAction: { kind: 'verify-account', learnMoreUrl: LEARN_MORE_URL },
    })
    render(
      <TooltipProvider>
        <UsageGroup status={status} reading={false} running={false} />
      </TooltipProvider>,
    )

    const verifyLink = screen.getByRole('link', { name: 'Verify account' })
    expect(verifyLink.getAttribute('href')).toBe(FALLBACK_URL)
    expect(document.body.textContent).toContain('agy')
    const learnMore = screen.getByRole('link', { name: 'Learn more' })
    expect(learnMore.getAttribute('href')).toBe(LEARN_MORE_URL)
  })

  it('opens upstream validation_url directly without fallback agy guidance when provided in Settings', () => {
    const status = makeAntigravityStatus({
      limitsErrorAction: {
        kind: 'verify-account',
        url: UPSTREAM_VERIFY_URL,
        learnMoreUrl: LEARN_MORE_URL,
      },
    })
    render(
      <TooltipProvider>
        <UsageGroup status={status} reading={false} running={false} />
      </TooltipProvider>,
    )

    const verifyLink = screen.getByRole('link', { name: 'Verify account' })
    expect(verifyLink.getAttribute('href')).toBe(UPSTREAM_VERIFY_URL)
    expect(document.body.textContent).not.toContain('run agy in a terminal')
  })

  it('shows Verify account fallback link and agy guidance on the Usage quota card when validation_url is omitted', () => {
    render(
      <TooltipProvider>
        <QuotaView
          quota={makeFailedQuota({
            limitsErrorAction: { kind: 'verify-account', learnMoreUrl: LEARN_MORE_URL },
          })}
          away={false}
        />
      </TooltipProvider>,
    )

    const verifyLink = screen.getByRole('link', { name: 'Verify account' })
    expect(verifyLink.getAttribute('href')).toBe(FALLBACK_URL)
    expect(document.body.textContent).toContain('agy')
  })

  it('keeps upstream validation_url on the Usage quota card when provided', () => {
    render(
      <TooltipProvider>
        <QuotaView
          quota={makeFailedQuota({
            limitsErrorAction: {
              kind: 'verify-account',
              url: UPSTREAM_VERIFY_URL,
              learnMoreUrl: LEARN_MORE_URL,
            },
          })}
          away={false}
        />
      </TooltipProvider>,
    )

    const verifyLink = screen.getByRole('link', { name: 'Verify account' })
    expect(verifyLink.getAttribute('href')).toBe(UPSTREAM_VERIFY_URL)
    expect(document.body.textContent).not.toContain('Run agy in a terminal')
  })
})
