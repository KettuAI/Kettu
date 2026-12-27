import { describe, expect, it } from 'vitest'
import {
  AGENT_INBOX_ARCHIVED_LABEL,
  AGENT_INBOX_KINDS,
  AGENT_INBOX_RENDER_KINDS,
  AGENT_INBOX_SENDER_KINDS,
  agentInboxToneOf,
  collectAgentInboxBlobHashes,
  defaultAgentInboxAnswerLabel,
  defaultAgentInboxRenderKind,
  formatAgentInboxFollowUpPrompt,
  formatAgentInboxItemsFallbackMarkdown,
  isAgentInboxActionRequired,
  isArchivableInboxReport,
  isArchivedInboxItem,
  isHiddenFromLegacyInbox,
  isSafeAgentInboxUrl,
  parseAgentInboxItem,
  resolveAgentInboxSender,
  shouldNotifySessionOnInboxAnswer,
  unansweredAgentInboxSubItems,
  validateAgentInboxAnswer,
  validateAgentInboxArtifactsInput,
  validateAgentInboxFacts,
  validateAgentInboxItemsInput,
  validateAgentInboxLink,
  validateAgentInboxOptionsInput,
  validateAgentInboxSender,
  validateAgentInboxSuggestions,
  validateAgentInboxTitle,
  type AgentInboxAnswer,
  type AgentInboxItem,
  type AgentInboxKind,
  type AgentInboxSender,
} from './agent-inbox'
import { isDirectRemoteMethod, isOtherHostMethod } from './host-sessions'
import { forbiddenToDevices } from './remote/allow-list'
import { isReadMethod } from './log/requests'

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const HASH_C = 'c'.repeat(64)

const AGENT_INBOX_METHODS = [
  'agentInbox.list',
  'agentInbox.answer',
  'agentInbox.markRead',
  'agentInbox.markAllRead',
  'agentInbox.later',
  'agentInbox.reopen',
  'agentInbox.archive',
  'agentInbox.archiveReports',
  'agentInbox.mute',
  'agentInbox.removeSender',
  'agentInbox.restoreSender',
] as const

describe('shared agent-inbox contract', () => {
  it('maps kinds to semantic tones and default render kinds', () => {
    expect(AGENT_INBOX_KINDS).toEqual(['hand_off', 'default_chosen', 'report', 'failed'])
    expect(AGENT_INBOX_RENDER_KINDS).toEqual(['question', 'pick', 'approval', 'decision', 'report'])

    expect(agentInboxToneOf('hand_off')).toBe('info')
    expect(agentInboxToneOf('default_chosen')).toBe('info')
    expect(agentInboxToneOf('report')).toBe('ok')
    expect(agentInboxToneOf('failed')).toBe('danger')

    expect(defaultAgentInboxRenderKind('hand_off')).toBe('question')
    expect(defaultAgentInboxRenderKind('default_chosen')).toBe('pick')
    expect(defaultAgentInboxRenderKind('report')).toBe('report')
    expect(defaultAgentInboxRenderKind('report', [{ pros: ['fast'] }])).toBe('decision')
    expect(defaultAgentInboxRenderKind('failed')).toBe('question')
    expect(defaultAgentInboxRenderKind('failed', [{ pros: ['fast'] }])).toBe('decision')
  })

  it('permits all agentInbox.* methods across paired hosts and mobile devices', () => {
    for (const method of AGENT_INBOX_METHODS) {
      expect(isOtherHostMethod(method)).toBe(true)
      expect(isDirectRemoteMethod(method)).toBe(true)
      expect(forbiddenToDevices(method, { id: 'ibx-1' })).toBe(false)
    }
    expect(isReadMethod('agentInbox.list')).toBe(true)
    expect(isReadMethod('agentInbox.answer')).toBe(false)
    expect(isReadMethod('agentInbox.markRead')).toBe(false)
    expect(isReadMethod('agentInbox.markAllRead')).toBe(false)
    expect(isReadMethod('agentInbox.later')).toBe(false)
    expect(isReadMethod('agentInbox.reopen')).toBe(false)
    expect(isReadMethod('agentInbox.archive')).toBe(false)
    expect(isReadMethod('agentInbox.archiveReports')).toBe(false)
    expect(isReadMethod('agentInbox.mute')).toBe(false)
    expect(isReadMethod('agentInbox.removeSender')).toBe(false)
    expect(isReadMethod('agentInbox.restoreSender')).toBe(false)
  })

  it('validates and derives senders and parses finished turn metadata', () => {
    expect(AGENT_INBOX_SENDER_KINDS).toEqual(['session', 'routine', 'bot', 'task'])
    expect(validateAgentInboxSender({ kind: 'session', id: 's1' })).toEqual({
      ok: true,
      value: { kind: 'session', id: 's1' },
    })
    expect(validateAgentInboxSender({ kind: 'routine', id: 'r1' })).toEqual({
      ok: true,
      value: { kind: 'routine', id: 'r1' },
    })
    expect(validateAgentInboxSender({ kind: 'bot', id: 'b1' })).toEqual({
      ok: true,
      value: { kind: 'bot', id: 'b1' },
    })
    expect(validateAgentInboxSender({ kind: 'task', id: 't1' })).toEqual({
      ok: true,
      value: { kind: 'task', id: 't1' },
    })
    expect(validateAgentInboxSender({ kind: 'other', id: 'x' })).toMatchObject({ ok: false })
    expect(validateAgentInboxSender({ kind: 'session', id: '' })).toMatchObject({ ok: false })
    expect(validateAgentInboxSender({ kind: 'session', id: 's1', extra: 1 })).toMatchObject({
      ok: false,
    })

    const explicit: AgentInboxSender = { kind: 'bot', id: 'bot-custom' }
    expect(resolveAgentInboxSender({ sessionId: 's1', sender: explicit })).toEqual(explicit)
    expect(resolveAgentInboxSender({ sessionId: 's1', routineId: 'r1', botId: 'b1' })).toEqual({
      kind: 'routine',
      id: 'r1',
    })
    expect(resolveAgentInboxSender({ sessionId: 's1', taskId: 't1' })).toEqual({
      kind: 'task',
      id: 't1',
    })
    expect(resolveAgentInboxSender({ sessionId: 's1', botId: 'b1' })).toEqual({
      kind: 'bot',
      id: 'b1',
    })
    expect(resolveAgentInboxSender({ sessionId: 's1' })).toEqual({
      kind: 'session',
      id: 's1',
    })

    expect(isHiddenFromLegacyInbox({ kind: 'report', autoGenerated: true, sessionId: 's1' })).toBe(
      true,
    )
    expect(
      isHiddenFromLegacyInbox({
        kind: 'report',
        autoGenerated: true,
        sessionId: 's1',
        routineId: 'r1',
      }),
    ).toBe(true)
    expect(isHiddenFromLegacyInbox({ kind: 'report', sessionId: 's1' })).toBe(false)
    expect(isHiddenFromLegacyInbox({ kind: 'failed', autoGenerated: true, sessionId: 's1' })).toBe(
      true,
    )
    expect(
      isHiddenFromLegacyInbox({
        kind: 'failed',
        autoGenerated: true,
        sessionId: 's1',
        botId: 'b1',
      }),
    ).toBe(true)
    expect(
      isHiddenFromLegacyInbox({
        kind: 'failed',
        autoGenerated: true,
        sessionId: 's1',
        routineId: 'r1',
      }),
    ).toBe(false)
    expect(
      isHiddenFromLegacyInbox({
        kind: 'failed',
        autoGenerated: true,
        sessionId: 's1',
        routineId: 'r1',
        botId: 'b1',
      }),
    ).toBe(false)
    expect(
      isHiddenFromLegacyInbox({
        kind: 'failed',
        autoGenerated: true,
        sessionId: 's1',
        taskId: 't1',
      }),
    ).toBe(false)
    expect(isHiddenFromLegacyInbox({ kind: 'failed', sessionId: 's1' })).toBe(false)
    expect(isHiddenFromLegacyInbox({ kind: 'failed', sessionId: 's1', botId: 'b1' })).toBe(false)
    expect(isHiddenFromLegacyInbox({ kind: 'hand_off', sessionId: 's1' })).toBe(false)
  })

  it('distinguishes archived items from other done resolutions with isArchivedInboxItem', () => {
    expect(AGENT_INBOX_ARCHIVED_LABEL).toBe('Archived')

    expect(
      isArchivedInboxItem({
        status: 'done',
        done: {
          answer: 'archive',
          at: 1,
          label: AGENT_INBOX_ARCHIVED_LABEL,
          outcome: AGENT_INBOX_ARCHIVED_LABEL,
        },
      }),
    ).toBe(true)
    expect(
      isArchivedInboxItem({
        status: 'done',
        done: {
          answer: 'archive',
          at: 1,
          label: AGENT_INBOX_ARCHIVED_LABEL,
          outcome: 'Session archived',
        },
      }),
    ).toBe(true)
    expect(
      isArchivedInboxItem({
        status: 'done',
        done: {
          answer: 'archive',
          at: 1,
          label: AGENT_INBOX_ARCHIVED_LABEL,
          outcome: 'Task archived',
        },
      }),
    ).toBe(true)
    expect(
      isArchivedInboxItem({
        status: 'done',
        done: {
          answer: 'archive',
          at: 1,
          label: AGENT_INBOX_ARCHIVED_LABEL,
          outcome: 'Task removed',
        },
      }),
    ).toBe(true)
    expect(
      isArchivedInboxItem({
        status: 'done',
        done: {
          answer: 'archive',
          at: 1,
          label: 'Custom dismiss',
          outcome: AGENT_INBOX_ARCHIVED_LABEL,
        },
      }),
    ).toBe(true)

    for (const label of ['Superseded', 'Handled in session', 'Resolved', 'Retried', 'Cancelled']) {
      expect(
        isArchivedInboxItem({
          status: 'done',
          done: { answer: 'archive', at: 1, label, outcome: label },
        }),
      ).toBe(false)
    }

    expect(
      isArchivedInboxItem({
        status: 'done',
        done: {
          answer: 'approve',
          at: 1,
          label: 'Approved',
          outcome: AGENT_INBOX_ARCHIVED_LABEL,
        },
      }),
    ).toBe(false)
    expect(
      isArchivedInboxItem({
        status: 'open',
        done: {
          answer: 'archive',
          at: 1,
          label: AGENT_INBOX_ARCHIVED_LABEL,
          outcome: AGENT_INBOX_ARCHIVED_LABEL,
        },
      }),
    ).toBe(false)
    expect(isArchivedInboxItem({ status: 'open' })).toBe(false)
  })

  it('identifies archivable open report notifications strictly', () => {
    expect(isArchivableInboxReport({ status: 'open', kind: 'report', autoGenerated: true })).toBe(
      true,
    )
    expect(isArchivableInboxReport({ status: 'open', kind: 'report' })).toBe(true)
    expect(
      isArchivableInboxReport({ status: 'open', kind: 'report', autoGenerated: true }, true),
    ).toBe(true)
    expect(isArchivableInboxReport({ status: 'open', kind: 'report' }, true)).toBe(false)
    expect(isArchivableInboxReport({ status: 'done', kind: 'report', autoGenerated: true })).toBe(
      false,
    )
    expect(isArchivableInboxReport({ status: 'open', kind: 'hand_off' })).toBe(false)
    expect(isArchivableInboxReport({ status: 'open', kind: 'default_chosen' })).toBe(false)
    expect(isArchivableInboxReport({ status: 'open', kind: 'failed', autoGenerated: true })).toBe(
      false,
    )
  })

  it('validates URLs strictly to http and https', () => {
    expect(isSafeAgentInboxUrl('https://github.com/KettuAI/Kettu/pull/5400')).toBe(true)
    expect(isSafeAgentInboxUrl('http://localhost:3000/test')).toBe(true)
    expect(isSafeAgentInboxUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeAgentInboxUrl('file:///etc/passwd')).toBe(false)
    expect(isSafeAgentInboxUrl('data:text/html,<h1>hi</h1>')).toBe(false)
    expect(isSafeAgentInboxUrl('not-a-url')).toBe(false)
    expect(isSafeAgentInboxUrl('')).toBe(false)
  })

  it('validates titles, options, previews, facts, suggestions, links, and artifacts', () => {
    expect(validateAgentInboxTitle('  Shipped PR  ')).toEqual({ ok: true, value: 'Shipped PR' })
    expect(validateAgentInboxTitle('')).toMatchObject({ ok: false })
    expect(validateAgentInboxTitle('a'.repeat(161))).toMatchObject({ ok: false })

    const opts = validateAgentInboxOptionsInput([
      {
        id: 'opt-a',
        title: 'Option A',
        summary: 'Default choice',
        recommended: true,
        pros: ['Simple'],
        cons: ['Less flexible'],
        preview: { artifact: 'art_123', frame: 'frame-1' },
      },
      {
        id: 'opt-b',
        title: 'Option B',
        preview: { image: 'shots/b.png' },
      },
      {
        id: 'opt-c',
        title: 'Option C',
        preview: { html: '<div>Preview C</div>' },
      },
    ])
    expect(opts.ok).toBe(true)

    // Duplicate option ids rejected
    expect(
      validateAgentInboxOptionsInput([
        { id: 'dup', title: 'One' },
        { id: 'dup', title: 'Two' },
      ]),
    ).toMatchObject({ ok: false })

    // Multiple recommended options rejected
    expect(
      validateAgentInboxOptionsInput([
        { id: 'a', title: 'A', recommended: true },
        { id: 'b', title: 'B', recommended: true },
      ]),
    ).toMatchObject({ ok: false })

    // Preview specifying multiple kinds rejected
    expect(
      validateAgentInboxOptionsInput([
        { id: 'a', title: 'A', preview: { image: 'a.png', html: '<p>x</p>' } },
      ]),
    ).toMatchObject({ ok: false })

    // Unknown keys rejected
    expect(validateAgentInboxFacts([{ label: 'PR', value: '#1', extra: true }])).toMatchObject({
      ok: false,
    })
    expect(validateAgentInboxFacts([{ label: 'PR', value: '#1', mono: true }])).toEqual({
      ok: true,
      value: [{ label: 'PR', value: '#1', mono: true }],
    })

    expect(validateAgentInboxSuggestions(['Done', 'Skip for now'])).toEqual({
      ok: true,
      value: ['Done', 'Skip for now'],
    })
    expect(validateAgentInboxSuggestions([''])).toMatchObject({ ok: false })

    expect(
      validateAgentInboxLink({
        label: 'App Store Connect',
        url: 'https://appstoreconnect.apple.com',
        subtitle: 'Submit build 1.2.3',
      }),
    ).toEqual({
      ok: true,
      value: {
        label: 'App Store Connect',
        url: 'https://appstoreconnect.apple.com',
        subtitle: 'Submit build 1.2.3',
      },
    })
    expect(validateAgentInboxLink({ label: 'Bad', url: 'javascript:alert(1)' })).toMatchObject({
      ok: false,
    })

    expect(validateAgentInboxArtifactsInput([{ id: 'art_1', title: 'Spec', version: 2 }])).toEqual({
      ok: true,
      value: [{ id: 'art_1', title: 'Spec', version: 2 }],
    })
    expect(validateAgentInboxArtifactsInput([{ id: 'art_1', version: 0 }])).toMatchObject({
      ok: false,
    })
  })

  it('validates answers strictly', () => {
    expect(validateAgentInboxAnswer('approve')).toEqual({ ok: true, value: 'approve' })
    expect(validateAgentInboxAnswer('decline')).toEqual({ ok: true, value: 'decline' })
    expect(validateAgentInboxAnswer('archive')).toEqual({ ok: true, value: 'archive' })
    expect(validateAgentInboxAnswer({ option: 'a' })).toEqual({ ok: true, value: { option: 'a' } })
    expect(validateAgentInboxAnswer({ text: '  looks good  ' })).toEqual({
      ok: true,
      value: { text: 'looks good' },
    })
    expect(validateAgentInboxAnswer({ option: 'b', text: 'use dark' })).toEqual({
      ok: true,
      value: { option: 'b', text: 'use dark' },
    })
    expect(validateAgentInboxAnswer({})).toMatchObject({ ok: false })
    expect(validateAgentInboxAnswer({ text: '   ' })).toMatchObject({ ok: false })
    expect(validateAgentInboxAnswer({ option: 'a', extra: 1 })).toMatchObject({ ok: false })
    expect(validateAgentInboxAnswer('invalid')).toMatchObject({ ok: false })
  })

  it('decides session follow-up notification accurately across all kinds and answers', () => {
    const options = [
      { id: 'default', title: 'Default', recommended: true },
      { id: 'alt', title: 'Alternative' },
    ]
    const cases: [AgentInboxKind, AgentInboxAnswer, boolean][] = [
      // archive never wakes the session
      ['hand_off', 'archive', false],
      ['default_chosen', 'archive', false],
      ['report', 'archive', false],
      ['failed', 'archive', false],
      // free-text note always wakes the session
      ['default_chosen', { option: 'default', text: 'also bump font size' }, true],
      ['report', { text: 'please add one more test' }, true],
      ['hand_off', { text: 'Submitted build 42' }, true],
      ['failed', { text: 'try with --no-cache' }, true],
      // default_chosen silent keep vs switch
      ['default_chosen', { option: 'default' }, false],
      ['default_chosen', 'approve', false],
      ['default_chosen', { option: 'alt' }, true],
      ['default_chosen', 'decline', true],
      // hand_off always notifies on response
      ['hand_off', 'approve', true],
      ['hand_off', 'decline', true],
      ['hand_off', { option: 'alt' }, true],
      // failed notifies on recovery pick or retry approval, silent on decline
      ['failed', { option: 'default' }, true],
      ['failed', { option: 'alt' }, true],
      ['failed', 'approve', true],
      ['failed', 'decline', false],
      // report notifies on follow-up approve or option pick, silent on decline
      ['report', 'approve', true],
      ['report', { option: 'alt' }, true],
      ['report', 'decline', false],
    ]

    for (const [kind, answer, expected] of cases) {
      expect(shouldNotifySessionOnInboxAnswer({ kind, options }, answer)).toBe(expected)
    }

    // Auto-generated and plain `renderKind: 'report'` items stay silent unless follow-up text or
    // an option is sent; explicit `renderKind: 'approval'` reports still wake on approve (#5553).
    expect(
      shouldNotifySessionOnInboxAnswer(
        { kind: 'report', renderKind: 'report', autoGenerated: true },
        'archive',
      ),
    ).toBe(false)
    expect(
      shouldNotifySessionOnInboxAnswer(
        { kind: 'report', renderKind: 'report', autoGenerated: true },
        'approve',
      ),
    ).toBe(false)
    expect(
      shouldNotifySessionOnInboxAnswer(
        { kind: 'report', renderKind: 'approval', autoGenerated: true },
        'approve',
      ),
    ).toBe(false)
    expect(
      shouldNotifySessionOnInboxAnswer({ kind: 'report', renderKind: 'report' }, 'approve'),
    ).toBe(false)
    expect(
      shouldNotifySessionOnInboxAnswer(
        { kind: 'report', renderKind: 'report', autoGenerated: true },
        { text: 'Add a regression test' },
      ),
    ).toBe(true)
    expect(
      shouldNotifySessionOnInboxAnswer({ kind: 'report', renderKind: 'approval' }, 'approve'),
    ).toBe(true)
    expect(
      shouldNotifySessionOnInboxAnswer({ kind: 'report', renderKind: 'approval' }, 'decline'),
    ).toBe(false)
  })

  it('derives labels, formats follow-up prompts, collects blobs, and parses persisted items', () => {
    const item: AgentInboxItem = {
      id: 'ibx-1234567890ab',
      sessionId: 'sess-1',
      projectPath: '/repo',
      agentId: 'claude-code',
      agentName: 'Claude Code',
      harness: 'claude-code',
      kind: 'default_chosen',
      renderKind: 'pick',
      title: 'Picked compact card density',
      context: 'Used compact density and kept going.',
      taskTitle: 'Polish inbox layout',
      createdAt: 1_000,
      updatedAt: 1_000,
      unread: true,
      status: 'open',
      options: [
        {
          id: 'compact',
          title: 'Compact',
          recommended: true,
          preview: { kind: 'image', blob: HASH_A, mimeType: 'image/png', pngBlob: HASH_A },
        },
        {
          id: 'cozy',
          title: 'Cozy',
          preview: { kind: 'html', htmlBlob: HASH_B, pngBlob: HASH_C, width: 720, height: 480 },
        },
      ],
    }

    expect(defaultAgentInboxAnswerLabel(item, { option: 'compact' })).toBe('Kept the default')
    expect(defaultAgentInboxAnswerLabel(item, { option: 'cozy' })).toBe('Cozy')
    expect(defaultAgentInboxAnswerLabel(item, 'archive')).toBe('Archived')
    expect(defaultAgentInboxAnswerLabel(item, { text: 'a'.repeat(161) })).toBe(`${'a'.repeat(79)}…`)
    expect(defaultAgentInboxAnswerLabel(item, { text: 'b'.repeat(4_000) }).length).toBe(80)

    const optionOnlyPrompt = formatAgentInboxFollowUpPrompt(item, { option: 'cozy' })
    expect(optionOnlyPrompt).toContain('"cozy" (Cozy)')
    expect(optionOnlyPrompt).not.toContain('User note:')

    const prompt = formatAgentInboxFollowUpPrompt(item, { option: 'cozy', text: 'more padding' })
    expect(prompt).toContain('Inbox response to')
    expect(prompt).toContain('Picked compact card density')
    expect(prompt).toContain('"cozy" (Cozy)')
    expect(prompt).toContain('User note: more padding')

    expect(collectAgentInboxBlobHashes(item).sort()).toEqual([HASH_A, HASH_B, HASH_C].sort())

    // Round-trip persisted item parsing derives sender for legacy items and preserves finished metadata.
    const parsed = parseAgentInboxItem(item)
    expect(parsed).toEqual({ ...item, sender: { kind: 'session', id: 'sess-1' } })
    const parsedReport = parseAgentInboxItem({
      ...item,
      kind: 'report',
      renderKind: 'report',
      options: undefined,
      autoGenerated: true,
      finished: {
        steps: 4,
        durationMs: 12_500,
        pullRequests: [
          {
            url: 'https://github.com/KettuAI/Kettu/pull/12546',
            repo: 'KettuAI/Kettu',
            number: 12546,
          },
        ],
      },
    })
    expect(parsedReport).toMatchObject({
      kind: 'report',
      renderKind: 'report',
      autoGenerated: true,
      sender: { kind: 'session', id: 'sess-1' },
      finished: {
        steps: 4,
        durationMs: 12_500,
        pullRequests: [
          {
            url: 'https://github.com/KettuAI/Kettu/pull/12546',
            repo: 'KettuAI/Kettu',
            number: 12546,
          },
        ],
      },
    })

    // Done item without `done` payload is rejected
    expect(parseAgentInboxItem({ ...item, status: 'done' })).toBeNull()
    // Unknown kind is rejected
    expect(parseAgentInboxItem({ ...item, kind: 'unknown' })).toBeNull()
    // Optional `times` field is preserved when positive integer and ignored otherwise.
    expect(parseAgentInboxItem({ ...item, kind: 'failed', times: 3 })?.times).toBe(3)
    expect(parseAgentInboxItem({ ...item, kind: 'failed', times: 0 })?.times).toBeUndefined()
    expect(parseAgentInboxItem({ ...item, kind: 'failed', times: -2 })?.times).toBeUndefined()
    expect(parseAgentInboxItem({ ...item, kind: 'failed', times: '3' })?.times).toBeUndefined()
  })

  it('rejects external frame, embed, and object previews in inbox option HTML (#12210)', () => {
    const makeOptions = (html: string) => [
      { id: 'a', title: 'Option A', preview: { html } },
      { id: 'b', title: 'Option B' },
    ]
    for (const bad of [
      '<iframe src="https://example.com"></iframe>',
      '<iframe/src="https://example.com"></iframe>',
      '<iframe title=a\'b src="https://example.com"></iframe>',
      '<frame src="https://example.com">',
      '<embed src="https://example.com/a.svg">',
      '<object data="https://example.com/a.pdf"></object>',
      '<object/data="https://example.com/a.pdf"></object>',
    ]) {
      const checked = validateAgentInboxOptionsInput(makeOptions(bad))
      expect(checked.ok, `expected rejection for: ${bad}`).toBe(false)
      if (!checked.ok) expect(checked.error).toContain('options[0].preview.html')
    }

    expect(
      validateAgentInboxOptionsInput(makeOptions('<iframe srcdoc="<p>Inline</p>"></iframe>')).ok,
    ).toBe(true)
    expect(validateAgentInboxOptionsInput(makeOptions('<div>Safe preview</div>')).ok).toBe(true)
  })

  it('validates multi-item inputs, answers, fallback Markdown, combined prompt, and persisted round-trip', () => {
    const valid = validateAgentInboxItemsInput([
      {
        id: 'dst',
        title: 'Reminder fires an hour early after DST',
        tag: 'User impact',
        context: 'Uses `+24h` in `src/reminders/schedule.ts`.',
        choices: [
          { id: 'now', title: 'Fix now', recommended: true },
          { id: 'later', title: 'Move to 1.5' },
        ],
      },
      {
        id: 'weekly',
        title: 'Show weekly view on home',
        choices: [
          { id: 'opt', title: 'Make it a setting', recommended: true },
          { id: 'skip', title: 'Skip' },
        ],
      },
    ])
    expect(valid.ok).toBe(true)
    if (!valid.ok || !valid.value) throw new Error('expected valid items')
    const validItems = valid.value

    // Limits and duplicates rejected
    expect(validateAgentInboxItemsInput([])).toMatchObject({ ok: false })
    expect(
      validateAgentInboxItemsInput([
        { id: 'dup', title: 'A', choices: [{ id: 'x', title: 'X' }] },
        { id: 'dup', title: 'B', choices: [{ id: 'y', title: 'Y' }] },
      ]),
    ).toMatchObject({ ok: false })
    expect(
      validateAgentInboxItemsInput([
        {
          id: 'two-rec',
          title: 'Two recommended',
          choices: [
            { id: 'a', title: 'A', recommended: true },
            { id: 'b', title: 'B', recommended: true },
          ],
        },
      ]),
    ).toMatchObject({ ok: false })
    expect(
      validateAgentInboxItemsInput([
        {
          id: 'dup-choice',
          title: 'Dup choice',
          choices: [
            { id: 'a', title: 'A' },
            { id: 'a', title: 'B' },
          ],
        },
      ]),
    ).toMatchObject({ ok: false })
    expect(
      validateAgentInboxItemsInput(
        Array.from({ length: 13 }, (_, i) => ({
          id: `item-${i}`,
          title: `Item ${i}`,
          choices: [{ id: 'c1', title: 'Choice' }],
        })),
      ),
    ).toMatchObject({ ok: false })

    // Answer validation for items & mutual exclusion with option
    expect(
      validateAgentInboxAnswer({
        items: [
          { itemId: 'dst', choiceId: 'now' },
          { itemId: 'weekly', text: 'Ship behind a flag' },
        ],
        text: 'Handle DST first',
      }),
    ).toEqual({
      ok: true,
      value: {
        items: [
          { itemId: 'dst', choiceId: 'now' },
          { itemId: 'weekly', text: 'Ship behind a flag' },
        ],
        text: 'Handle DST first',
      },
    })
    expect(
      validateAgentInboxAnswer({ option: 'a', items: [{ itemId: 'dst', choiceId: 'now' }] }),
    ).toMatchObject({ ok: false })
    expect(
      validateAgentInboxAnswer({
        items: [
          { itemId: 'dst', choiceId: 'now' },
          { itemId: 'dst', choiceId: 'later' },
        ],
      }),
    ).toMatchObject({ ok: false })
    expect(validateAgentInboxAnswer({ items: [{ itemId: 'dst' }] })).toMatchObject({ ok: false })

    // Legacy fallback Markdown combines intro + numbered items and choices
    const fallback = formatAgentInboxItemsFallbackMarkdown('Reviewed 41 items.', validItems)
    expect(fallback).toContain('Reviewed 41 items.')
    expect(fallback).toContain('1. **Reminder fires an hour early after DST** (User impact)')
    expect(fallback).toContain('Fix now (Recommended)')
    expect(fallback).toContain('2. **Show weekly view on home**')

    // Combined follow-up prompt names each item title + answer and optional note
    const multiItem: AgentInboxItem = {
      id: 'ibx-multi',
      sessionId: 's1',
      kind: 'hand_off',
      renderKind: 'question',
      title: '2 decisions for you',
      taskTitle: 'Feedback triage',
      intro: 'Reviewed 41 items.',
      context: fallback,
      items: validItems,
      createdAt: 1_000,
      updatedAt: 1_000,
      unread: true,
      status: 'open',
    }
    expect(isAgentInboxActionRequired(multiItem)).toBe(true)
    expect(unansweredAgentInboxSubItems(multiItem)).toHaveLength(2)

    const combined = formatAgentInboxFollowUpPrompt(multiItem, {
      items: [
        { itemId: 'dst', choiceId: 'now' },
        { itemId: 'weekly', text: 'Ship behind a flag' },
      ],
      text: 'Handle DST first',
    })
    expect(combined).toContain('1. Reminder fires an hour early after DST: Fix now')
    expect(combined).toContain('2. Show weekly view on home: Ship behind a flag')
    expect(combined).toContain('User note: Handle DST first')

    // Persisted round-trip preserves intro, items, and answered sub-item records
    const withPartial: AgentInboxItem = {
      ...multiItem,
      items: [
        {
          ...validItems[0]!,
          answered: { choiceId: 'now', label: 'Fix now', at: 2_000 },
        },
        validItems[1]!,
      ],
    }
    const parsed = parseAgentInboxItem(withPartial)
    expect(parsed).not.toBeNull()
    expect(parsed?.intro).toBe('Reviewed 41 items.')
    expect(parsed?.items).toEqual(withPartial.items)
    expect(unansweredAgentInboxSubItems(parsed!).map((s) => s.id)).toEqual(['weekly'])
  })
})
