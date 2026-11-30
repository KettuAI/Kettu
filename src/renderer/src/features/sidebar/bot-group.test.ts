import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TFunction } from 'i18next'
import { describe, expect, it } from 'vitest'
import type { BotView } from '@shared/bots'
import { SEARCH_ACTIONS } from '../search/search-model'
import { botSidebarSubtitle } from './bot-group-model'

function sampleBot(overrides: Partial<BotView> = {}): BotView {
  return {
    id: 'bot_1',
    name: 'Dev Manager',
    handle: 'dev-manager',
    description: '',
    avatar: { kind: 'preset', preset: 'architect', palette: 'fox' },
    agentId: 'claude-code',
    model: null,
    effort: null,
    authorizedHosts: [],
    unassignedTargetPolicy: 'ask',
    targetMode: 'local',
    targets: [],
    scope: { level: 'commands', web: true },
    limits: { maxConcurrent: 3, maxDaily: 50, timeLimitMinutes: 60, maxUnattendedRounds: 10 },
    paused: false,
    mainSessionId: null,
    createdAt: 0,
    updatedAt: 0,
    roleMarkdown: '',
    status: 'idle',
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 0,
    lastActivityAt: null,
    ...overrides,
  }
}

const mockT = ((key: string, options?: Record<string, unknown>): string => {
  if (options && 'count' in options) return `${key}:${String(options.count)}`
  return key
}) as unknown as TFunction<'bots'>

describe('BotsGroup persistent sidebar presence', () => {
  const source = readFileSync(join(import.meta.dirname, 'bot-group.tsx'), 'utf8')

  it('keeps the Bots section visible when loaded with 0 Bots so users can create their first Bot', () => {
    expect(source).not.toContain('bots.length === 0) return null')
    expect(source).toContain('if (!loaded) return null')
    expect(source).toContain('bots.length === 0 ?')
    expect(source).toContain('openBotEditor(null)')
  })

  it('renders persistent Bot rows with a 32px avatar and dedicated two-line row class instead of the 30px session item', () => {
    expect(source).toContain('size={32}')
    expect(source).toContain('surface="sidebar"')
    expect(source).toContain('kettu-bot-row')
    expect(source).toContain('min-h-[46px]')
    expect(source).toContain('ml-[23px]')
  })

  it('exposes newBot in the global Cmd+K search action list', () => {
    expect(SEARCH_ACTIONS).toContain('newBot')
  })

  it('derives the sidebar subtitle by priority across paused, needs_you, offline, working, and idle states', () => {
    expect(
      botSidebarSubtitle(sampleBot({ paused: true, needsYouCount: 2 }), ['TG'], mockT),
    ).toEqual({
      text: 'status.paused',
      tone: 'muted',
    })
    expect(botSidebarSubtitle(sampleBot({ needsYouCount: 2 }), ['Feishu'], mockT)).toEqual({
      text: 'sidebar.subNeedsYou:2 · Feishu',
      tone: 'attention',
    })
    expect(botSidebarSubtitle(sampleBot({ pendingHostCount: 3 }), [], mockT)).toEqual({
      text: 'sidebar.pendingHost:3',
      tone: 'warning',
    })
    expect(
      botSidebarSubtitle(sampleBot({ activeCount: 2 }), ['Feishu', 'TG', 'GH'], mockT),
    ).toEqual({
      text: 'sidebar.subWorking:2 · Feishu / TG',
      tone: 'muted',
    })
    expect(botSidebarSubtitle(sampleBot({ status: 'running' }), [], mockT)).toEqual({
      text: 'status.running',
      tone: 'muted',
    })
    expect(botSidebarSubtitle(sampleBot(), ['Feishu'], mockT)).toEqual({
      text: 'sidebar.subReady · Feishu',
      tone: 'muted',
    })
    expect(
      botSidebarSubtitle(sampleBot({ description: 'Coordinates cross-project work' }), [], mockT),
    ).toEqual({
      text: 'Coordinates cross-project work',
      tone: 'muted',
    })
    expect(botSidebarSubtitle(sampleBot(), [], mockT)).toEqual({
      text: 'sidebar.subReady · @dev-manager',
      tone: 'muted',
    })
  })
})
