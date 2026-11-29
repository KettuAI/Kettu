import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import enTasks from '@shared/locales/en/tasks.json'
import zhTasks from '@shared/locales/zh-CN/tasks.json'
import { WORKFLOW_FORMAT, type RoundView, type TaskView } from '@shared/workflow'
import { NeedCards } from './needs'

interface CapturedApprovalProps {
  title: string
  description?: ReactNode
  preview?: ReactNode
}

interface CapturedMarkdownProps {
  markdown: string
  className?: string
}

const captured = {
  approval: null as CapturedApprovalProps | null,
  markdowns: [] as CapturedMarkdownProps[],
  clear() {
    this.approval = null
    this.markdowns = []
  },
}

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    i18n: { language: 'en' },
  }),
}))

vi.mock('@renderer/components/affect/approval-card', () => ({
  ApprovalCard: (props: CapturedApprovalProps) => {
    captured.approval = props
    return createElement(
      'div',
      { 'data-testid': 'approval-card' },
      createElement('h3', { 'data-testid': 'approval-title' }, props.title),
      createElement('p', { 'data-testid': 'approval-desc' }, props.description),
      createElement('div', { 'data-testid': 'approval-preview' }, props.preview),
    )
  },
}))

vi.mock('@renderer/features/session/markdown', () => ({
  Markdown: (props: CapturedMarkdownProps) => {
    captured.markdowns.push(props)
    return createElement(
      'div',
      { 'data-testid': 'markdown', className: props.className },
      props.markdown,
    )
  },
}))

vi.mock('@renderer/features/session/clamp', () => ({
  Clamp: ({ maxHeight, children }: { maxHeight: number; children: ReactNode }) =>
    createElement(
      'div',
      { 'data-testid': 'clamp', 'data-max-height': String(maxHeight) },
      children,
    ),
}))

vi.mock('@renderer/features/artifacts/use-comments', () => ({
  useComments: () => ({ threads: [] }),
}))

vi.mock('@renderer/features/shell/glyph', () => ({
  Glyph: () => null,
}))

vi.mock('@renderer/lib/host', () => ({
  host: vi.fn(),
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/lib/host-paths', () => ({
  hostOfPath: () => null,
}))

vi.mock('@renderer/lib/use-now', () => ({
  useNow: () => 1_700_000_000_000,
}))

vi.mock('@renderer/stores/agents', () => ({
  agentName: (agentId: string) => (agentId === 'codex' ? 'Codex' : agentId),
}))

vi.mock('@renderer/stores/sessions', () => ({
  useSessionsStore: <T>(selector: (state: { byId: Record<string, unknown> }) => T) =>
    selector({ byId: {} }),
}))

vi.mock('@renderer/stores/tasks', () => ({
  useTasksStore: { getState: () => ({ receive: vi.fn(), hosts: {} }) },
}))

vi.mock('@renderer/stores/view', () => ({
  openSession: vi.fn(),
}))

vi.mock('./pin-editor', () => ({
  PinEditor: () => null,
}))

vi.mock('./timeline', () => ({
  DocumentChip: ({ label, children }: { label: string; children?: ReactNode }) =>
    createElement('button', { type: 'button', 'data-testid': 'document-chip' }, children ?? label),
}))

function makeTaskView(overrides: Partial<TaskView> & { rounds: RoundView[] }): TaskView {
  return {
    id: 'task-1',
    projectPath: '/repo',
    title: 'Design review task',
    workflowId: 'wf-1',
    workflowName: 'Standard Flow',
    status: 'running',
    end: null,
    steps: [],
    at: 1,
    needsYou: true,
    error: false,
    running: true,
    branch: null,
    worktreePath: null,
    agents: ['codex'],
    pinnedAt: null,
    archivedAt: null,
    unread: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    text: 'Ship the feature',
    pace: 'balanced',
    paceReason: null,
    workflow: {
      format: WORKFLOW_FORMAT,
      name: 'Standard Flow',
      description: 'Test workflow',
      locales: {},
      sendBackLimit: 3,
      steps: [
        {
          id: 'plan',
          name: 'Design Plan',
          prompt: 'Write the plan',
          by: 'agent',
          handIn: 'document',
          outcomes: [{ name: 'Ready', to: ['build'], end: null, limit: null }],
          youReview: true,
          hint: null,
          reviewOf: [],
          tools: { mcp: [], skills: [] },
        },
        {
          id: 'build',
          name: 'Build',
          prompt: 'Implement it',
          by: 'agent',
          handIn: 'note',
          outcomes: [{ name: 'Done', to: [], end: 'done', limit: null }],
          youReview: false,
          hint: null,
          reviewOf: [],
          tools: { mcp: [], skills: [] },
        },
        {
          id: 'approve-copy',
          name: 'Confirm Copy',
          prompt: '### Checklist\n\n- Check tone\n- Confirm dates',
          by: 'you',
          handIn: 'outcome',
          outcomes: [{ name: 'Approved', to: [], end: 'done', limit: null }],
          youReview: false,
          hint: null,
          reviewOf: [],
          tools: { mcp: [], skills: [] },
        },
      ],
    },
    workflowHash: 'hash-1',
    pins: {},
    notes: [],
    waiting: [],
    arrows: [],
    needs: [{ kind: 'review', stepId: 'plan', roundId: 'round-1' }],
    from: null,
    ...overrides,
  }
}

function makeRound(overrides: Partial<RoundView> = {}): RoundView {
  return {
    id: 'round-1',
    stepId: 'plan',
    n: 1,
    state: 'reviewing',
    by: { agentId: 'codex', model: null, effort: null },
    pickedBy: { kind: 'first' },
    reason: null,
    sessionId: 'sess-1',
    branch: null,
    queuedAt: 1_700_000_000_000,
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_010_000,
    outcome: 'Ready',
    note: '## Summary\n\n- Updated schema\n- Added **unit tests**\n\n```ts\nconst ok = true\n```',
    document: { artifactId: 'art-1', version: 2, title: 'Architecture Plan' },
    sentBack: null,
    stuck: null,
    asking: false,
    merge: null,
    ...overrides,
  }
}

beforeEach(() => {
  captured.clear()
})

describe('ReviewCard Markdown note rendering (#3243)', () => {
  it('keeps description concise and renders round.note with Markdown inside preview', () => {
    const note =
      '## Summary\n\n- Updated schema\n- Added **unit tests**\n\n```ts\nconst ok = true\n```'
    const view = makeTaskView({ rounds: [makeRound({ note })] })

    const html = renderToStaticMarkup(createElement(NeedCards, { view }))

    // Header description stays a concise one-line summary without mashed-in note text.
    expect(captured.approval?.description).toBe(
      'review.reported:{"agent":"Codex","outcome":"Ready"}',
    )
    expect(String(captured.approval?.description)).not.toContain('## Summary')

    // Reported note renders via Markdown with compact styling inside a selectable Clamp block.
    expect(captured.markdowns).toEqual([{ markdown: note, className: 'markdown-compact' }])
    expect(html).toContain('data-selectable=""')
    expect(html).toContain('data-testid="clamp" data-max-height="200"')
    expect(html).toContain('data-testid="markdown" class="markdown-compact"')

    // Note preview appears before the document chip and send-back textarea.
    const markdownPos = html.indexOf('data-testid="markdown"')
    const docPos = html.indexOf('data-testid="document-chip"')
    const fieldPos = html.indexOf('<textarea')
    expect(markdownPos).toBeGreaterThan(-1)
    expect(docPos).toBeGreaterThan(markdownPos)
    expect(fieldPos).toBeGreaterThan(docPos)
  })

  it('omits the Markdown block when round.note is null or whitespace-only', () => {
    for (const note of [null, '', '   \n\t  ']) {
      captured.clear()
      const view = makeTaskView({ rounds: [makeRound({ note })] })
      const html = renderToStaticMarkup(createElement(NeedCards, { view }))

      expect(captured.approval?.description).toBe(
        'review.reported:{"agent":"Codex","outcome":"Ready"}',
      )
      expect(captured.markdowns).toEqual([])
      expect(html).not.toContain('data-testid="markdown"')
    }
  })

  it('continues rendering PersonCard step prompts with Markdown', () => {
    const view = makeTaskView({
      rounds: [makeRound({ id: 'round-p', stepId: 'approve-copy', state: 'person', by: null })],
      needs: [{ kind: 'person', stepId: 'approve-copy', roundId: 'round-p' }],
    })

    const html = renderToStaticMarkup(createElement(NeedCards, { view }))

    expect(captured.markdowns).toEqual([
      {
        markdown: '### Checklist\n\n- Check tone\n- Confirm dates',
        className: 'markdown-compact',
      },
    ])
    expect(html).toContain('data-testid="clamp" data-max-height="120"')
  })

  it('keeps en and zh-CN tasks review locale keys clean and synchronized', () => {
    expect(enTasks.review.reported).toBeTruthy()
    expect(zhTasks.review.reported).toBeTruthy()
    expect('reportedNote' in enTasks.review).toBe(false)
    expect('reportedNote' in zhTasks.review).toBe(false)
    expect(Object.keys(zhTasks.review).sort()).toEqual(Object.keys(enTasks.review).sort())
  })
})
