import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { buildView, type HostState } from './view'

function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'antigravity',
    projectPath: '/work/kettu',
    scratch: false,
    title: `Session ${id}`,
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 1,
    updatedAt: 1_000,
    parentId: null,
    origin: 'user',
    routine: null,
    description: null,
    missing: false,
    branch: null,
    pr: null,
    cache: null,
    model: null,
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: null,
    ...overrides,
  }
}

function hostOf(sessions: SessionSummary[]): HostState {
  return {
    key: 'local',
    host: null,
    sessions: new Map(sessions.map((s) => [s.id, s])),
    agents: new Map(),
    options: new Map(),
    requests: new Map(),
    tasks: new Map(),
  }
}

describe('island buildView with waiting_background sessions (#2855)', () => {
  it('treats waiting_background as non-running until the session wakes back up', () => {
    const waiting = makeSummary('agy-bg', {
      status: 'running',
      phase: 'waiting_background',
      turnStartedAt: null,
      stillRunning: { commands: 0, subagents: 1, reportsBack: true },
      updatedAt: 5_000,
    })
    const idleView = buildView([hostOf([waiting])], 6_000).view
    expect(idleView.summary.running).toBe(0)
    const idleRow = idleView.rows.find((row) => row.sessionId === 'agy-bg')
    expect(idleRow?.status).toBe('idle')
    expect(idleRow?.group).toBe('idle')
    expect(idleRow?.phase).toBeNull()

    const woken = {
      ...waiting,
      phase: 'writing' as const,
      turnStartedAt: 6_500,
      stillRunning: null,
    }
    const runningView = buildView([hostOf([woken])], 7_000).view
    expect(runningView.summary.running).toBe(1)
    const runningRow = runningView.rows.find((row) => row.sessionId === 'agy-bg')
    expect(runningRow?.status).toBe('running')
    expect(runningRow?.group).toBe('running')
    expect(runningRow?.phase).toBe('write')
  })
})

describe('native island multi-agent marks and layout (#3234, #3353)', () => {
  const islandDir = join(import.meta.dirname, '../../../native/island/Sources')

  it('renders MarkStack with frameless silhouette cutouts instead of opaque backing tiles', () => {
    const signals = readFileSync(join(islandDir, 'Signals.swift'), 'utf8')
    const theme = readFileSync(join(islandDir, 'Theme.swift'), 'utf8')
    const markStackBlock = /struct MarkStack: View \{[\s\S]*?\n\}/.exec(signals)?.[0] ?? ''

    expect(markStackBlock).toContain('MarkSilhouetteCutout')
    expect(markStackBlock).toContain('.blendMode(.destinationOut)')
    expect(markStackBlock).toContain('.compositingGroup()')
    expect(markStackBlock).not.toContain('Theme.surface')
    expect(markStackBlock).not.toContain('Color.black')
    expect(markStackBlock).not.toContain('RoundedRectangle')
    expect(theme).toMatch(/static let markOverlap:\s*CGFloat\s*=\s*4\.8/)
    expect(theme).toMatch(/static let markHaloRadius:\s*CGFloat\s*=\s*1\.35/)
    expect(theme).toMatch(/static let openWidth:\s*CGFloat\s*=\s*432/)
    expect(theme).toMatch(/static let panelRail:\s*CGFloat\s*=\s*16/)
  })

  it('reuses frameless MarkStack for multi-agent NoticeRow marks without circular backdrops', () => {
    const views = readFileSync(join(islandDir, 'Views.swift'), 'utf8')
    const leadBlock =
      /@ViewBuilder private var lead: some View \{[\s\S]*?\n {2}\}/.exec(views)?.[0] ?? ''

    expect(leadBlock).toContain('MarkStack(agents: notice.marks.map(\\.agent)')
    expect(leadBlock).not.toContain('Theme.surface')
    expect(leadBlock).not.toContain('Circle()')
  })
})
