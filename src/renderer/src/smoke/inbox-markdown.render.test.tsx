// Security boundary test for Inbox message body Markdown rendering:
// headings, lists, tables, code, and https links render cleanly while titles stay plain text and
// scripts, remote images, raw HTML, inline SVG, and javascript: links never run or load.

import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentInboxItem } from '@shared/agent-inbox'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import InboxPage from '@renderer/features/inbox/inbox-page'
import { useInboxUiStore } from '@renderer/features/inbox/inbox-store'
import { loadMarkdown } from '@renderer/features/session/markdown/preload'
import { applyLanguage } from '@renderer/lib/i18n'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { useRemindersStore } from '@renderer/stores/reminders'
import { openOverview } from '@renderer/stores/view'
import { seedStores, settle } from './fixtures'

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await loadMarkdown()
  useInboxUiStore.setState({
    selectedSenderKey: null,
    narrowOpened: false,
    heldUnreadSenderKey: null,
    sentReplies: {},
    drafts: {},
    busyBySender: {},
    requestCardOpen: false,
    activeRequestKey: null,
    enlargedDecision: null,
    inboxToast: null,
  })
  useAgentInboxStore.setState({
    byId: {},
    hosts: {},
    mutedByHost: {},
    supportsV2ByHost: { local: true },
    loadedHosts: { local: true },
    loaded: true,
    error: null,
    remoteErrors: {},
  })
  useRemindersStore.setState({ byId: {}, openBySession: {} })
  openOverview()
})

afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
})

describe('Inbox message Markdown rendering and safety', () => {
  it('renders headings, lists, tables, code, and links while blocking scripts, remote images, raw HTML, and keeping titles plain text', async () => {
    const xssGlobal = window as unknown as Record<string, unknown>
    delete xssGlobal['__inboxXss']

    const item: AgentInboxItem = {
      id: 'ibx-md-safe-1',
      sessionId: 'running',
      sender: { kind: 'session', id: 'running' },
      agentId: 'codex',
      kind: 'report',
      renderKind: 'report',
      title: '### Plain **title** <script>window.__inboxXss = "title"</script>',
      context: [
        '## Release summary',
        '',
        '- Checked migrations',
        '- Verified `pnpm typecheck`',
        '',
        '| Check | Result |',
        '| --- | --- |',
        '| Tests | Passed |',
        '',
        '```ts',
        'export const ready = true',
        '```',
        '',
        'Read [the docs](https://example.com/docs) or [bad link](javascript:alert(1)).',
        '',
        '![Remote tracker](https://evil.example/pixel.png)',
        '',
        '<script>window.__inboxXss = "block"</script>',
        'Inline <script>window.__inboxXss = "inline"</script> text.',
        '<img src="https://evil.example/raw.png" onerror="window.__inboxXss = \'img\'" />',
        '<picture><source srcset="https://evil.example/src.png" /><img src="https://evil.example/pic.png" /></picture>',
        '<svg onload="window.__inboxXss = \'svg\'"><circle r="5" /></svg>',
        '<iframe src="https://evil.example/embed"></iframe>',
        '<div data-raw-html="1"><b>Raw HTML tag</b></div>',
      ].join('\n'),
      taskTitle: 'Release check',
      createdAt: 1_770_000_200_000,
      updatedAt: 1_770_000_200_000,
      unread: false,
      status: 'open',
    }

    useAgentInboxStore.setState({
      byId: { [item.id]: item },
      hosts: { [item.id]: null },
      supportsV2ByHost: { local: true },
      loadedHosts: { local: true },
      loaded: true,
    })

    const { container } = render(
      <TooltipProvider>
        <InboxPage />
      </TooltipProvider>,
    )
    await settle()

    const titleEl = container.querySelector('.k-ib-read__title')
    expect(titleEl).not.toBeNull()
    expect(titleEl?.textContent).toBe(item.title)
    expect(titleEl?.querySelector('strong, script, h3')).toBeNull()

    const body = container.querySelector('.k-ib-read__body')
    expect(body).not.toBeNull()

    await waitFor(() => {
      expect(body?.querySelector('h2')?.textContent).toContain('Release summary')
    })

    // Markdown structures render cleanly (preserving streamdown markers for list bullets/indent).
    const listItems = body?.querySelectorAll('li[data-streamdown="list-item"]')
    expect(listItems?.length).toBeGreaterThanOrEqual(2)
    expect(body?.querySelector('table')).not.toBeNull()
    expect(body?.textContent).toContain('Tests')
    expect(body?.textContent).toContain('Passed')
    expect(body?.querySelector('code')?.textContent).toContain('pnpm typecheck')
    expect(body?.textContent).toContain('export const ready = true')

    // Safe https link renders as an anchor; javascript: link does not.
    const docsLink = body?.querySelector('a[href="https://example.com/docs"]')
    expect(docsLink?.textContent).toBe('the docs')
    const badAnchors = [...(body?.querySelectorAll('a') ?? [])].filter((a) =>
      (a.getAttribute('href') ?? '').toLowerCase().startsWith('javascript:'),
    )
    expect(badAnchors).toEqual([])
    expect(body?.textContent).toContain('bad link')

    // Remote image renders as a link instead of an <img> element so nothing loads automatically.
    expect(body?.querySelector('img')).toBeNull()
    expect(body?.querySelector('picture')).toBeNull()
    expect(body?.querySelector('source')).toBeNull()
    expect(body?.querySelector('a[href="https://evil.example/pixel.png"]')?.textContent).toBe(
      'Remote tracker',
    )

    // Scripts, iframes, raw HTML elements, and hostile inline SVG never render or execute.
    expect(body?.querySelector('script')).toBeNull()
    expect(body?.querySelector('iframe')).toBeNull()
    expect(body?.querySelector('[data-raw-html]')).toBeNull()
    expect(body?.querySelector('b')).toBeNull()
    expect(body?.querySelector('svg[onload], circle')).toBeNull()
    expect(body?.textContent).not.toContain('window.__inboxXss')
    expect(xssGlobal['__inboxXss']).toBeUndefined()
  })
})
