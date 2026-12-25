// Display-time handling of saved historical agent messages containing leading `<thinking>` tags
// or `[reasoning unavailable]` placeholders (#10978), without mutating stored entry markdown.

import { cleanup, render, waitFor } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { exportItems, type ExportWords } from '@renderer/features/session/conversation-markdown'
import { AgentEntry } from '@renderer/features/session/entries/basic'
import { applyLanguage } from '@renderer/lib/i18n'
import { useThreadsStore } from '@renderer/stores/threads'
import { mountGuard, seedStores, settle } from './fixtures'

MotionGlobalConfig.skipAnimations = true

const SESSION = 'legacy-thinking'

const EXPORT_WORDS: ExportWords = {
  you: 'You',
  kettu: 'Kettu',
  from: (title) => title,
  fromParent: 'Parent',
  attachments: 'Attachments',
  image: (n) => `Image ${n}`,
  audio: 'Audio',
  video: 'Video',
  subagent: 'Subagent',
  startedSession: (title) => title ?? 'Session',
  emptyReply: '(empty)',
  failed: 'failed',
  cancelled: 'cancelled',
  separator: ' · ',
}

let guard: ReturnType<typeof mountGuard>

function seedEntries(entries: readonly ThreadEntry[]): void {
  const replica = {
    status: 'ready',
    error: null,
    older: null,
    loadingOlder: false,
    olderFailure: null,
    gap: null,
    plan: null,
    state: {
      order: entries.map((e) => e.id),
      byId: Object.fromEntries(entries.map((e) => [e.id, e])),
      session: {
        id: SESSION,
        agentId: 'codex',
        projectPath: '/repo',
        status: 'ready',
        origin: 'user',
        parentId: null,
        title: 'Legacy history',
        commands: [],
        config: [],
        queue: [],
        turnStartedAt: null,
      },
    },
  }
  useThreadsStore.setState({ replicas: { [SESSION]: replica } as never })
}

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  guard.restore()
})

describe('display-time leading <thinking> handling for saved history (#10978)', () => {
  it('renders leading <thinking> as a thought block and drops placeholders without mutating stored markdown', async () => {
    const rawWithBody = '<thinking>**Checking files**</thinking>\n\nVisible answer.'
    const rawSoloThought = '<thinking>**Only thinking before tool**</thinking>'
    const rawPlaceholder = '<thinking>[reasoning unavailable]</thinking>'
    const rawMidBody = 'Keep `<thinking>inline</thinking>` and <thinking>mid</thinking> verbatim.'
    const rawFenced = '```xml\n<thinking>in fence</thinking>\n```'

    const entries: ThreadEntry[] = [
      { kind: 'agent', id: 'e1', markdown: rawWithBody, attachments: [], streaming: false },
      { kind: 'agent', id: 'e2', markdown: rawSoloThought, attachments: [], streaming: false },
      { kind: 'agent', id: 'e3', markdown: rawPlaceholder, attachments: [], streaming: false },
      { kind: 'agent', id: 'e4', markdown: rawMidBody, attachments: [], streaming: false },
      { kind: 'agent', id: 'e5', markdown: rawFenced, attachments: [], streaming: false },
    ]
    seedEntries(entries)

    const { container } = render(
      <TooltipProvider>
        <div data-testid="e1">
          <AgentEntry sessionId={SESSION} entryId="e1" />
        </div>
        <div data-testid="e2">
          <AgentEntry sessionId={SESSION} entryId="e2" />
        </div>
        <div data-testid="e3">
          <AgentEntry sessionId={SESSION} entryId="e3" />
        </div>
        <div data-testid="e4">
          <AgentEntry sessionId={SESSION} entryId="e4" />
        </div>
        <div data-testid="e5">
          <AgentEntry sessionId={SESSION} entryId="e5" />
        </div>
      </TooltipProvider>,
      guard.rootOptions,
    )

    await waitFor(() => {
      const e1 = container.querySelector('[data-testid="e1"]')!
      expect(e1.textContent).toContain('Checking files')
      expect(e1.textContent).toContain('Visible answer.')
      expect(e1.textContent).not.toContain('<thinking>')
      expect(e1.querySelector('[data-agent-message]')?.textContent).toContain('Visible answer.')
      expect(e1.querySelector('[data-agent-message]')?.textContent).not.toContain('Checking files')
    })

    // Solo thought renders only the thought view, with no empty agent answer block.
    const e2 = container.querySelector('[data-testid="e2"]')!
    expect(e2.textContent).toContain('Only thinking before tool')
    expect(e2.textContent).not.toContain('<thinking>')
    expect(e2.querySelector('[data-agent-message]')).toBeNull()

    // Placeholder-only legacy entry renders nothing at all.
    const e3 = container.querySelector('[data-testid="e3"]')!
    expect(e3.textContent?.trim()).toBe('')
    expect(e3.querySelector('[data-agent-message]')).toBeNull()

    // Mid-body, inline code, and fenced code tags remain verbatim in the agent body.
    const e4 = container.querySelector('[data-testid="e4"]')!
    expect(e4.querySelector('[data-agent-message]')?.textContent).toContain(
      '<thinking>inline</thinking>',
    )
    expect(e4.querySelector('[data-agent-message]')?.textContent).toContain('verbatim.')

    const e5 = container.querySelector('[data-testid="e5"]')!
    expect(e5.querySelector('[data-agent-message]')?.textContent).toContain(
      '<thinking>in fence</thinking>',
    )

    // Saved history in the store is never rewritten.
    const storedById = useThreadsStore.getState().replicas[SESSION]!.state!.byId
    expect(storedById.e1?.kind === 'agent' && storedById.e1.markdown).toBe(rawWithBody)
    expect(storedById.e2?.kind === 'agent' && storedById.e2.markdown).toBe(rawSoloThought)
    expect(storedById.e3?.kind === 'agent' && storedById.e3.markdown).toBe(rawPlaceholder)

    // Exporting saved history also strips leading <thinking> and preserves mid-body/fenced tags.
    const exported = exportItems(entries, {
      toolLabel: () => ({ verb: null, target: null, kind: 'title' }),
      sessionTitle: () => null,
      words: EXPORT_WORDS,
    })
    expect(exported).toEqual([
      { kind: 'reply', text: 'Visible answer.' },
      { kind: 'reply', text: rawMidBody },
      { kind: 'reply', text: rawFenced },
    ])
  })
})
