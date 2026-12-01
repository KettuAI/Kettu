import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { OnboardingStep } from '@shared/settings'

let mockOnboardingStep: OnboardingStep = 'agents'
let mockCloudEnabled = false
let mockAgents: AgentStatus[] = []

vi.mock('motion/react', () => ({
  AnimatePresence: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  motion: {
    div: ({
      children,
      className,
      role,
      'aria-modal': ariaModal,
      'aria-label': ariaLabel,
    }: Record<string, unknown>) =>
      createElement(
        'div',
        {
          className,
          role,
          'aria-modal': ariaModal,
          'aria-label': ariaLabel,
        },
        children as ReactNode,
      ),
  },
  useIsPresent: () => true,
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}))

vi.mock('@base-ui/react/radio', () => ({
  Radio: {
    Root: ({ children, className }: { children?: ReactNode; className?: string }) =>
      createElement('div', { className, role: 'radio' }, children),
  },
}))

vi.mock('@base-ui/react/radio-group', () => ({
  RadioGroup: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement('div', { className, role: 'radiogroup' }, children),
}))

vi.mock('@renderer/components/affect/app-shell', () => ({
  Icon: () => createElement('span', { 'data-icon': '' }),
}))

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentTile: ({ agent }: { agent: string }) => createElement('span', { 'data-agent-tile': agent }),
}))

vi.mock('@renderer/components/brand', () => ({
  BrandIcon: ({ className }: { className?: string }) =>
    createElement('span', { 'data-brand': '', className }),
}))

vi.mock('@renderer/components/ui/button', () => ({
  Button: ({
    children,
    disabled,
    className,
  }: {
    children?: ReactNode
    disabled?: boolean
    className?: string
  }) => createElement('button', { type: 'button', disabled, className }, children),
}))

vi.mock('@renderer/components/ui/spinner', () => ({
  RingSpinner: () => createElement('span', { 'data-spinner': '' }),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: vi.fn(),
}))

vi.mock('@renderer/features/session/new-session/agent-guide', () => ({
  AgentGuide: () => createElement('div', { 'data-agent-guide': '' }),
}))

vi.mock('@renderer/features/session/new-session/guide-statuses', () => ({
  useGuideStatuses: () => [],
}))

vi.mock('@renderer/features/session/new-session/picker', () => ({
  agentLine: () => ({ text: 'Ready in terminal' }),
}))

vi.mock('@renderer/features/session/new-session/start-options', () => ({
  agentNeed: () => null,
}))

vi.mock('@renderer/features/settings/cloud-section', () => ({
  SelfHostedMark: () => createElement('span', { 'data-self-hosted': '' }),
}))

vi.mock('@renderer/features/settings/sections', () => ({
  Language: () => createElement('div', { role: 'combobox' }, 'English'),
}))

vi.mock('@renderer/hooks/use-limit-view', () => ({
  useLimitView: () => 'remaining',
}))

vi.mock('@renderer/lib/host', () => ({
  errorMessage: (error: unknown) => String(error),
}))

vi.mock('@renderer/lib/platform', () => ({
  hasBand: false,
}))

vi.mock('@renderer/stores/account', () => ({
  cancelSignIn: vi.fn(),
  signIn: vi.fn(),
  useAccountStore: (selector: (state: { status: null }) => unknown) => selector({ status: null }),
}))

vi.mock('@renderer/features/github-star/star-prompts', () => ({
  OnboardingStar: () => createElement('div', { className: 'kob-panel kstar-onb' }, 'Star Kettu'),
}))

vi.mock('@renderer/stores/agents', () => ({
  menuAgents: (_order: string[], byId: Record<string, AgentStatus>) => Object.values(byId),
  useAgentsStore: (
    selector: (state: {
      loaded: boolean
      order: string[]
      byId: Record<string, AgentStatus>
    }) => unknown,
  ) =>
    selector({
      loaded: true,
      order: mockAgents.map((a) => a.id),
      byId: Object.fromEntries(mockAgents.map((a) => [a.id, a])),
    }),
}))

vi.mock('@renderer/stores/settings', () => ({
  prefersReducedMotion: () => true,
  useSettingsStore: Object.assign(
    (
      selector: (state: {
        settings: { onboarding: { step: OnboardingStep }; cloud: { enabled: boolean } }
      }) => unknown,
    ) =>
      selector({
        settings: {
          onboarding: { step: mockOnboardingStep },
          cloud: { enabled: mockCloudEnabled },
        },
      }),
    {
      getState: () => ({
        update: vi.fn(() => Promise.resolve()),
      }),
    },
  ),
}))

vi.mock('./stage', () => ({
  AgentsStage: () => createElement('div', { 'data-stage': 'agents' }),
  BrowserStage: () => createElement('div', { 'data-stage': 'browser' }),
  CloudDiagram: () => createElement('div', { 'data-stage': 'cloud' }),
  FoxStage: () => createElement('div', { 'data-stage': 'fox' }),
  NoAgentsStage: () => createElement('div', { 'data-stage': 'no-agents' }),
}))

const ONBOARDING_DIR = import.meta.dirname

/** Extracts the declaration block for an exact top-level CSS selector. */
function cssRule(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = source.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`))
  expect(match, `expected CSS rule for ${selector}`).not.toBeNull()
  return match![1]
}

/** Extracts the body of an @media rule. */
function mediaBlock(source: string, query: string): string {
  const start = source.indexOf(`@media ${query}`)
  expect(start, `expected @media ${query}`).toBeGreaterThan(-1)
  const open = source.indexOf('{', start)
  let depth = 1
  let idx = open + 1
  while (idx < source.length && depth > 0) {
    if (source[idx] === '{') depth++
    else if (source[idx] === '}') depth--
    idx++
  }
  return source.slice(open + 1, idx - 1)
}

function makeAgent(index: number): AgentStatus {
  return {
    id: `agent-${index}`,
    name: `Agent ${index}`,
  } as unknown as AgentStatus
}

describe('Onboarding Step 3 scroll containment and pinned footer layout (#3375)', () => {
  const css = readFileSync(path.join(ONBOARDING_DIR, 'onboarding.css'), 'utf8')

  beforeEach(() => {
    mockOnboardingStep = 'agents'
    mockCloudEnabled = false
    mockAgents = Array.from({ length: 9 }, (_, i) => makeAgent(i + 1))
  })

  it('bounds .kob-split row height with minmax(0, 1fr) so tall lists scroll instead of clipping', () => {
    const splitRule = cssRule(css, '.kob-split')
    expect(splitRule).toContain('display: grid;')
    expect(splitRule).toContain('grid-template-rows: minmax(0, 1fr);')
    expect(splitRule).toContain('height: 100%;')

    const leftRule = cssRule(css, '.kob-left')
    expect(leftRule).toContain('min-height: 0;')
    expect(leftRule).toContain('flex-direction: column;')
    expect(leftRule).toContain('overflow: hidden;')

    const stageRule = cssRule(css, '.kob-stage')
    expect(stageRule).toContain('min-height: 0;')
  })

  it('scrolls .kob-body independently while pinning .kob-head and .kob-foot and centering short steps safely', () => {
    const headRule = cssRule(css, '.kob-head')
    expect(headRule).toContain('flex: none;')

    const footRule = cssRule(css, '.kob-foot')
    expect(footRule).toContain('flex: none;')

    const bodyRule = cssRule(css, '.kob-body')
    expect(bodyRule).toContain('flex: 1;')
    expect(bodyRule).toContain('min-height: 0;')
    expect(bodyRule).toContain('overflow-y: auto;')
    // justify-content: center on a scroll container clips the top when content overflows.
    expect(bodyRule).not.toContain('justify-content: center')

    const innerRule = cssRule(css, '.kob-body__in')
    expect(innerRule).toContain('flex: none;')
    expect(innerRule).toContain('margin-block: auto;')
  })

  it('marks .kob-body as no-drag for wheel/scrollbar input while keeping the top titlebar draggable', () => {
    const noDragMatches = [...css.matchAll(/([^{}]+)\{[^}]*-webkit-app-region:\s*no-drag;/g)]
    expect(noDragMatches.length).toBeGreaterThan(0)
    const noDragSelectors = noDragMatches.map((m) => m[1]).join('\n')

    expect(noDragSelectors).toContain('.kob-body')
    expect(noDragSelectors).not.toMatch(/\.kob-left\s*(?:,|$)/m)
    expect(noDragSelectors).not.toContain('.kob-head')
    expect(css).not.toMatch(/-webkit-app-region:\s*drag\b/)
  })

  it('keeps narrow breakpoint centering aligned across header, scrollable stack, and pinned footer', () => {
    const narrow = mediaBlock(css, '(max-width: 820px)')
    expect(narrow).toContain('grid-template-columns: minmax(0, 1fr);')
    expect(narrow).toContain('.kob-head')
    expect(narrow).toContain('.kob-body__in')
    expect(narrow).toContain('.kob-foot')
    expect(narrow).toContain('max-width: 560px;')
    expect(narrow).toContain('margin-inline: auto;')
  })

  it('renders Step 3 with 9 agents inside .kob-body__in and keeps .kob-foot outside the scroller', async () => {
    const { default: Onboarding } = await import('./onboarding')
    const html = renderToStaticMarkup(createElement(Onboarding))

    expect(html).toContain('class="kob app-region-drag"')
    expect(html).toContain('<div class="kob-body"><div class="kob-body__in">')

    const bodyStart = html.indexOf('<div class="kob-body">')
    const footStart = html.indexOf('<footer class="kob-foot">')
    expect(bodyStart).toBeGreaterThan(-1)
    expect(footStart).toBeGreaterThan(bodyStart)

    const bodyMarkup = html.slice(bodyStart, footStart)
    const footMarkup = html.slice(footStart)

    const agentRows = bodyMarkup.match(/class="kob-agent"/g) ?? []
    expect(agentRows).toHaveLength(9)
    expect(bodyMarkup).toContain('kstar-onb')
    expect(bodyMarkup).not.toContain('agents.start')

    expect(footMarkup).toContain('back')
    expect(footMarkup).toContain('agents.start')
    expect(footMarkup).not.toContain('disabled=""')
  })

  it('renders Welcome with the same split scroll container and pinned footer structure', async () => {
    mockOnboardingStep = 'welcome'
    const { default: Onboarding } = await import('./onboarding')
    const html = renderToStaticMarkup(createElement(Onboarding))

    expect(html).toContain('<div class="kob-body"><div class="kob-body__in">')
    expect(html).toContain('welcome.title')
    expect(html).toContain('<footer class="kob-foot">')
    expect(html).toContain('kob-lang')
  })
})
