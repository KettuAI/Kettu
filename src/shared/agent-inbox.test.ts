import { describe, expect, it } from 'vitest'
import {
  AGENT_INBOX_KINDS,
  AGENT_INBOX_RENDER_KINDS,
  agentInboxToneOf,
  collectAgentInboxBlobHashes,
  defaultAgentInboxAnswerLabel,
  defaultAgentInboxRenderKind,
  formatAgentInboxFollowUpPrompt,
  isSafeAgentInboxUrl,
  parseAgentInboxItem,
  shouldNotifySessionOnInboxAnswer,
  validateAgentInboxAnswer,
  validateAgentInboxArtifactsInput,
  validateAgentInboxFacts,
  validateAgentInboxLink,
  validateAgentInboxOptionsInput,
  validateAgentInboxSuggestions,
  validateAgentInboxTitle,
  type AgentInboxAnswer,
  type AgentInboxItem,
  type AgentInboxKind,
} from './agent-inbox'
import { isOtherHostMethod } from './host-sessions'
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
      expect(forbiddenToDevices(method, { id: 'ibx-1' })).toBe(false)
    }
    expect(isReadMethod('agentInbox.list')).toBe(true)
    expect(isReadMethod('agentInbox.answer')).toBe(false)
    expect(isReadMethod('agentInbox.markRead')).toBe(false)
    expect(isReadMethod('agentInbox.markAllRead')).toBe(false)
    expect(isReadMethod('agentInbox.later')).toBe(false)
    expect(isReadMethod('agentInbox.reopen')).toBe(false)
    expect(isReadMethod('agentInbox.archive')).toBe(false)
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

    const prompt = formatAgentInboxFollowUpPrompt(item, { option: 'cozy', text: 'more padding' })
    expect(prompt).toContain('Picked compact card density')
    expect(prompt).toContain('"cozy" (Cozy)')
    expect(prompt).toContain('User note: more padding')

    expect(collectAgentInboxBlobHashes(item).sort()).toEqual([HASH_A, HASH_B, HASH_C].sort())

    // Round-trip persisted item parsing (including `renderKind: 'report'`)
    const parsed = parseAgentInboxItem(item)
    expect(parsed).toEqual(item)
    const parsedReport = parseAgentInboxItem({
      ...item,
      kind: 'report',
      renderKind: 'report',
      options: undefined,
      autoGenerated: true,
    })
    expect(parsedReport).toMatchObject({
      kind: 'report',
      renderKind: 'report',
      autoGenerated: true,
    })

    // Done item without `done` payload is rejected
    expect(parseAgentInboxItem({ ...item, status: 'done' })).toBeNull()
    // Unknown kind is rejected
    expect(parseAgentInboxItem({ ...item, kind: 'unknown' })).toBeNull()
  })
})
