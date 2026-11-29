import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PlanEntry, ThreadState } from '@shared/thread'

const state = vi.hoisted(() => ({
  isWeb: false,
  noHover: false,
  phone: false,
  planEntry: null as PlanEntry | null,
  hoverCardProps: [] as Record<string, unknown>[],
  popoverTriggerProps: [] as Record<string, unknown>[],
  popoverContentProps: [] as Record<string, unknown>[],
}))

vi.mock('motion/react', () => ({
  AnimatePresence: ({ children }: { children?: ReactNode }) => children,
  motion: {
    div: ({ children, className }: { children?: ReactNode; className?: string }) =>
      createElement('div', { className }, children),
    span: ({ children, className }: { children?: ReactNode; className?: string }) =>
      createElement('span', { className }, children),
  },
  useReducedMotion: () => true,
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}))

vi.mock('@renderer/lib/platform', () => ({
  get isWeb() {
    return state.isWeb
  },
}))

vi.mock('@renderer/hooks/use-no-hover', () => ({
  useNoHover: () => state.noHover,
}))

vi.mock('@renderer/features/shell/narrow', () => ({
  usePhoneWindow: () => state.phone,
}))

vi.mock('@renderer/components/affect/agent-steering', () => ({
  AgentSteering: ({ title }: { title: string }) =>
    createElement('div', { 'data-mock-steering': title }),
}))

vi.mock('@renderer/components/ui/hover-card', () => ({
  HoverCard: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) => {
    state.hoverCardProps.push(props)
    return createElement('div', { 'data-mock-hover-card': '' }, children)
  },
  HoverCardTrigger: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-mock-hover-trigger': '' }, children),
  HoverCardContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-mock-hover-content': '' }, children),
}))

vi.mock('@renderer/components/ui/popover', () => ({
  Popover: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-mock-popover': '' }, children),
  PopoverTrigger: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) => {
    state.popoverTriggerProps.push(props)
    return createElement('div', { 'data-mock-popover-trigger': '' }, children)
  },
  PopoverContent: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) => {
    state.popoverContentProps.push(props)
    return createElement('div', { 'data-mock-popover-content': '' }, children)
  },
}))

vi.mock('@renderer/stores/threads', () => ({
  useThreadsStore: Object.assign(
    <T>(
      selector: (s: {
        replicas: Record<string, { state: ThreadState | null; plan: PlanEntry | null }>
      }) => T,
    ) => {
      const plan = state.planEntry
      const threadState = plan
        ? ({
            order: [plan.id],
            byId: { [plan.id]: plan },
            session: { waitingBackground: false },
          } as unknown as ThreadState)
        : null
      return selector({
        replicas: {
          s1: {
            state: threadState,
            plan,
          },
        },
      })
    },
    { subscribe: () => () => {} },
  ),
}))

import { PlanChip } from './plan-chip'

describe('PlanChip interaction mode (#3244)', () => {
  beforeEach(() => {
    state.isWeb = false
    state.noHover = false
    state.phone = false
    state.hoverCardProps = []
    state.popoverTriggerProps = []
    state.popoverContentProps = []
    state.planEntry = {
      id: 'plan-1',
      kind: 'plan',
      items: [
        { content: 'Inspect header', status: 'completed', priority: 'medium' },
        { content: 'Fix tap behavior', status: 'in_progress', priority: 'high' },
        { content: 'Verify web layout', status: 'pending', priority: 'low' },
      ],
    }
  })

  it('keeps HoverCard on desktop app', () => {
    const html = renderToStaticMarkup(
      createElement(PlanChip, { sessionId: 's1', status: 'running' }),
    )
    expect(html).toContain('data-mock-hover-card')
    expect(html).not.toContain('data-mock-popover')
  })

  it('keeps HoverCard on wide desktop web with hover pointer', () => {
    state.isWeb = true
    const html = renderToStaticMarkup(
      createElement(PlanChip, { sessionId: 's1', status: 'running' }),
    )
    expect(html).toContain('data-mock-hover-card')
    expect(html).not.toContain('data-mock-popover')
  })

  it('switches to click-only Popover on web phone viewport', () => {
    state.isWeb = true
    state.phone = true
    const html = renderToStaticMarkup(
      createElement(PlanChip, { sessionId: 's1', status: 'running' }),
    )
    expect(html).toContain('data-mock-popover')
    expect(html).not.toContain('data-mock-hover-card')
    expect(state.popoverTriggerProps[0]?.openOnHover).toBeUndefined()
    expect(state.popoverContentProps[0]?.collisionPadding).toBe(8)
  })

  it('switches to click-only Popover on touch / no-hover devices', () => {
    state.isWeb = true
    state.noHover = true
    const html = renderToStaticMarkup(
      createElement(PlanChip, { sessionId: 's1', status: 'running' }),
    )
    expect(html).toContain('data-mock-popover')
    expect(html).not.toContain('data-mock-hover-card')
    expect(state.popoverTriggerProps[0]?.openOnHover).toBeUndefined()
  })

  it('does not switch to Popover on desktop app even when narrow if hover is available', () => {
    state.isWeb = false
    state.phone = true
    state.noHover = false
    const html = renderToStaticMarkup(
      createElement(PlanChip, { sessionId: 's1', status: 'running' }),
    )
    expect(html).toContain('data-mock-hover-card')
    expect(html).not.toContain('data-mock-popover')
  })
})
