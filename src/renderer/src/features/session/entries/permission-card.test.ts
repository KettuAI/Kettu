import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { KETTU_ALLOW_SESSION_OPTION_ID } from '@shared/permission-modes'
import type { ToolEntry } from '@shared/thread'
import { modeLook, nextMode } from '../composer/modes'
import { PermissionEntry } from './permission-card'

type CapturedPermissionRequestProps = {
  scopes?: readonly ('once' | 'always' | 'timed')[]
  trailingActions?: ReactNode
  labels?: {
    allow?: (scope: 'once' | 'always' | 'timed') => ReactNode
    result?: () => { headline: string; note: string }
  }
}

const captured: { last: CapturedPermissionRequestProps | null } = { last: null }

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  Trans: ({ i18nKey }: { i18nKey: string }) => createElement('span', null, i18nKey),
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}))

vi.mock('@renderer/components/affect/app-shell', () => ({
  Icon: () => null,
}))

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentMark: () => null,
}))

vi.mock('@renderer/components/affect/permission-request', () => ({
  PermissionRequest: (props: CapturedPermissionRequestProps) => {
    captured.last = props
    const primaryAllow = props.scopes?.[0] ? props.labels?.allow?.(props.scopes[0]) : null
    const result = props.labels?.result?.()
    return createElement(
      'div',
      { 'data-testid': 'permission-request' },
      primaryAllow
        ? createElement('button', { type: 'button', 'data-testid': 'primary-allow' }, primaryAllow)
        : null,
      props.trailingActions,
      result
        ? createElement(
            'div',
            { 'data-testid': 'permission-result' },
            createElement('span', { 'data-testid': 'headline' }, result.headline),
            createElement('span', { 'data-testid': 'note' }, result.note),
          )
        : null,
    )
  },
}))

vi.mock('@renderer/stores/sessions', () => ({
  useSessionsStore: <T>(
    selector: (state: { byId: Record<string, { agentId: string; projectPath: string }> }) => T,
  ) => selector({ byId: { s1: { agentId: 'pi', projectPath: '/repo' } } }),
}))

vi.mock('@renderer/stores/routines', () => ({
  useRoutinesStore: <T>(selector: (state: { byId: Record<string, never> }) => T) =>
    selector({ byId: {} }),
}))

vi.mock('./helpers', () => ({
  codeSpans: (text: string) => [{ text, code: false }],
  labelText: () => 'tool',
  respondToPermission: vi.fn(),
  toolLabel: () => ({ kind: 'tool', verb: 'Run', target: 'mcp_tool' }),
}))

vi.mock('./tool-call', () => ({
  StepCard: () => null,
}))

vi.mock('./tool-call-model', () => ({
  KIND_GLYPH: new Proxy({}, { get: () => null }),
  stepFacts: () => null,
  useToolCallLabels: () => ({}),
}))

vi.mock('./tool-parts', () => ({
  ContentBlock: () => null,
  ToolMedia: () => null,
}))

vi.mock('./use-answering', () => ({
  useAnswering: () => ({
    answering: null,
    error: null,
    away: false,
    send: vi.fn(),
  }),
}))

vi.mock('./use-diff-stats', () => ({
  cachedStats: () => null,
  useDiffStats: () => undefined,
}))

function makeEntry(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    id: 'tool-1',
    kind: 'tool',
    title: 'Run MCP tool',
    toolKind: 'other',
    status: 'in_progress',
    locations: [],
    content: [],
    permission: null,
    permissionResult: null,
    ...overrides,
  }
}

describe('PermissionEntry session-scoped Always allow (#3312)', () => {
  beforeEach(() => {
    captured.last = null
  })

  it('keeps allow_once as the primary action and renders Always allow in this session as the trailing action', () => {
    const pendingEntry = makeEntry({
      permission: {
        requestId: 'req-1',
        options: [
          { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          {
            id: KETTU_ALLOW_SESSION_OPTION_ID,
            name: 'Always allow in this session',
            kind: 'allow_always',
            description: 'Switch this session to Full access',
          },
          { id: 'reject', name: 'Deny', kind: 'reject_once' },
        ],
      },
    })

    const pendingHtml = renderToStaticMarkup(
      createElement(PermissionEntry, {
        ref: null,
        sessionId: 's1',
        entry: pendingEntry,
        projectPath: '/repo',
        agentName: 'Pi',
        media: [],
      }),
    )
    expect(captured.last?.scopes).toEqual(['once'])
    expect(pendingHtml).toContain('permission.card.allowOnce')
    expect(pendingHtml).toContain('permission.card.allowSession')
    expect(pendingHtml).toContain('title="Switch this session to Full access"')
  })

  it('renders dedicated session-scoped folded headline and note once answered', () => {
    const answeredEntry = makeEntry({
      permission: null,
      permissionResult: {
        optionId: KETTU_ALLOW_SESSION_OPTION_ID,
        kind: 'allow_always',
      },
    })
    const answeredHtml = renderToStaticMarkup(
      createElement(PermissionEntry, {
        ref: null,
        sessionId: 's1',
        entry: answeredEntry,
        projectPath: '/repo',
        agentName: 'Pi',
        media: [],
      }),
    )
    expect(answeredHtml).toContain('permission.answer.allowSession')
    expect(answeredHtml).toContain(
      'permission.card.note.allowSession:{&quot;agent&quot;:&quot;Pi&quot;}',
    )
  })

  it('treats workflow full-access as a full look and skips it during Shift+Tab cycling', () => {
    expect(modeLook('ask')).toBe('asks')
    expect(modeLook('accept-edits')).toBe('edits')
    expect(modeLook('auto')).toBe('auto')
    expect(modeLook('full-access')).toBe('full')

    const choices = [
      { value: 'ask' },
      { value: 'accept-edits' },
      { value: 'auto' },
      { value: 'full-access' },
    ]
    expect(nextMode(choices, 'ask')).toBe('accept-edits')
    expect(nextMode(choices, 'accept-edits')).toBe('auto')
    expect(nextMode(choices, 'auto')).toBe('ask')
  })
})
