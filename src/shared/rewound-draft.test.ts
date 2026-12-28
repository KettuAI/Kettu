import { describe, expect, it } from 'vitest'
import type { SessionMentionRef } from './bot-session-mentions'
import type { HostMentionRef } from './host-mentions'
import type { ModelMentionRef } from './model-mentions'
import type { DelegateTarget, DraftQuote } from './prompt-stash'
import { formatRewoundDraftMetadata, splitRewoundDraftMetadata } from './rewound-draft'

const QUOTE_1: DraftQuote = {
  id: 'q12345678',
  text: 'PASSAGE 1',
  entryId: 'e-reply-1',
  start: 12,
  end: 21,
  turnNumber: 2,
}

const QUOTE_2: DraftQuote = {
  id: 'q87654321',
  text: 'PASSAGE 2\n\nWith </kettu-rewound-draft> & "quotes" \\ <tag>',
  entryId: 'e-reply-2',
  start: 0,
  end: 58,
  turnNumber: 3,
}

const MODEL_1: ModelMentionRef = {
  kind: 'model',
  id: 'm11223344',
  agentId: 'claude-code',
  agentName: 'Claude Code',
  harnessId: 'claude-code',
  modelId: 'claude-opus-4-6',
  modelName: 'Opus 4.6',
  effort: 'high',
  effortLabel: 'High',
  mode: 'default',
  modeLabel: 'Ask',
  providerId: 'prov-1',
  providerName: 'Anthropic Proxy',
}

const SESSION_1: SessionMentionRef = {
  kind: 'session',
  id: 's11223344',
  sessionId: 'sess-ref-1',
  hostId: null,
  clientHostId: null,
  projectPath: '/repo/kettu',
  projectName: 'kettu',
  title: 'Auth refactor',
}

const HOST_1: HostMentionRef = {
  kind: 'host',
  id: 'h11223344',
  hostId: 'host-remote-1',
  clientHostId: 'host-remote-1',
  name: 'friendMac',
  platform: 'darwin',
  status: 'online',
}

const DELEGATE_1: DelegateTarget = {
  agentId: 'codex',
  name: 'Codex',
  hostId: 'host-remote-1',
}

describe('rewound draft metadata round-trip', () => {
  it('leaves plain drafts untouched when no metadata is referenced', () => {
    expect(formatRewoundDraftMetadata('Plain draft text', {})).toBe('Plain draft text')
    expect(
      formatRewoundDraftMetadata('Plain draft text', {
        quotes: [QUOTE_1],
        modelMentions: [MODEL_1],
        sessionMentions: [SESSION_1],
        delegateTarget: null,
      }),
    ).toBe('Plain draft text')
    expect(formatRewoundDraftMetadata('', {})).toBe('')
    expect(splitRewoundDraftMetadata('Plain draft text')).toBeNull()
    expect(splitRewoundDraftMetadata('')).toBeNull()
  })

  it('round-trips 1 and 2 inline quotes with full source metadata, multiline text, and special tags', () => {
    const oneText = `[[quote:${QUOTE_1.id}]] Explain this part`
    const oneEncoded = formatRewoundDraftMetadata(oneText, { quotes: [QUOTE_1] })
    expect(oneEncoded).toContain('<kettu-rewound-draft>')
    expect(splitRewoundDraftMetadata(oneEncoded)).toEqual({
      text: oneText,
      quotes: [QUOTE_1],
      modelMentions: [],
      hostMentions: [],
      sessionMentions: [],
      delegateTarget: null,
    })

    const twoText = `[[quote:${QUOTE_1.id}]] compare with [[quote:${QUOTE_2.id}]]`
    const twoEncoded = formatRewoundDraftMetadata(twoText, {
      quotes: [QUOTE_2, QUOTE_1, QUOTE_2],
    })
    // Escaped angle brackets ensure embedded closing tags never corrupt the single-line wrapper.
    expect(twoEncoded.split('\n').at(-1)).not.toContain(
      '</kettu-rewound-draft></kettu-rewound-draft>',
    )
    expect(splitRewoundDraftMetadata(twoEncoded)).toEqual({
      text: twoText,
      // Ordered by appearance in text and deduplicated.
      quotes: [QUOTE_1, QUOTE_2],
      modelMentions: [],
      hostMentions: [],
      sessionMentions: [],
      delegateTarget: null,
    })
  })

  it('preserves exact trailing whitespace and blank lines on quote-only drafts', () => {
    const trailingSpace = `[[quote:${QUOTE_1.id}]] `
    const encodedSpace = formatRewoundDraftMetadata(trailingSpace, { quotes: [QUOTE_1] })
    expect(splitRewoundDraftMetadata(encodedSpace)).toEqual({
      text: trailingSpace,
      quotes: [QUOTE_1],
      modelMentions: [],
      hostMentions: [],
      sessionMentions: [],
      delegateTarget: null,
    })

    const trailingNewlines = `[[quote:${QUOTE_1.id}]]\n\n`
    const encodedNewlines = formatRewoundDraftMetadata(trailingNewlines, { quotes: [QUOTE_1] })
    expect(splitRewoundDraftMetadata(encodedNewlines)).toEqual({
      text: trailingNewlines,
      quotes: [QUOTE_1],
      modelMentions: [],
      hostMentions: [],
      sessionMentions: [],
      delegateTarget: null,
    })
  })

  it('round-trips full metadata (quotes, model mentions, host mentions, session mentions, delegate target) and delegate-only empty text', () => {
    const text = `[[quote:${QUOTE_1.id}]] ask [[model:${MODEL_1.id}]] on [[host:${HOST_1.id}]] about [[session:${SESSION_1.id}]]`
    const encoded = formatRewoundDraftMetadata(text, {
      quotes: [QUOTE_1],
      modelMentions: [MODEL_1],
      hostMentions: [HOST_1],
      sessionMentions: [SESSION_1],
      delegateTarget: DELEGATE_1,
    })
    expect(splitRewoundDraftMetadata(encoded)).toEqual({
      text,
      quotes: [QUOTE_1],
      modelMentions: [MODEL_1],
      hostMentions: [HOST_1],
      sessionMentions: [SESSION_1],
      delegateTarget: DELEGATE_1,
    })

    // Empty text with only a delegation target still encodes and decodes back to empty text.
    const delegateOnly = formatRewoundDraftMetadata('', { delegateTarget: DELEGATE_1 })
    expect(splitRewoundDraftMetadata(delegateOnly)).toEqual({
      text: '',
      quotes: [],
      modelMentions: [],
      hostMentions: [],
      sessionMentions: [],
      delegateTarget: DELEGATE_1,
    })
  })

  it('filters tokens against tokenSourceText so tokens inside appended blocks are not accidentally captured', () => {
    const rawComposerText = `[[quote:${QUOTE_1.id}]] check spec`
    const withArtifactBlock = `${rawComposerText}\n\nAttached artifact (use \`read_artifact\` to inspect):\n- [Spec [[quote:${QUOTE_2.id}]]](kettu://artifact/art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3) (\`art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3\`, document)`
    const encoded = formatRewoundDraftMetadata(
      withArtifactBlock,
      { quotes: [QUOTE_1, QUOTE_2] },
      rawComposerText,
    )
    const parsed = splitRewoundDraftMetadata(encoded)
    expect(parsed).toEqual({
      text: withArtifactBlock,
      quotes: [QUOTE_1],
      modelMentions: [],
      hostMentions: [],
      sessionMentions: [],
      delegateTarget: null,
    })
  })

  it('handles CRLF inputs and normalizes line breaks in quote text', () => {
    const quoteWithCrlf: DraftQuote = { id: 'qcrlf1', text: 'line 1\r\nline 2' }
    const encoded = formatRewoundDraftMetadata('[[quote:qcrlf1]] hi', {
      quotes: [quoteWithCrlf],
    }).replace(/\n/g, '\r\n')
    expect(splitRewoundDraftMetadata(encoded)).toEqual({
      text: '[[quote:qcrlf1]] hi',
      quotes: [{ id: 'qcrlf1', text: 'line 1\nline 2' }],
      modelMentions: [],
      hostMentions: [],
      sessionMentions: [],
      delegateTarget: null,
    })
  })

  it('fails closed and leaves user text untouched on malformed, unreferenced, or non-separated tags', () => {
    // Missing blank-line separator.
    expect(
      splitRewoundDraftMetadata(
        `[[quote:${QUOTE_1.id}]] hi\n<kettu-rewound-draft>{"v":1,"quotes":[{"id":"${QUOTE_1.id}","text":"PASSAGE 1"}]}</kettu-rewound-draft>`,
      ),
    ).toBeNull()

    // Invalid JSON / wrong version / empty metadata object.
    expect(
      splitRewoundDraftMetadata('hello\n\n<kettu-rewound-draft>not-json</kettu-rewound-draft>'),
    ).toBeNull()
    expect(
      splitRewoundDraftMetadata(
        `[[quote:${QUOTE_1.id}]]\n\n<kettu-rewound-draft>{"v":2,"quotes":[{"id":"${QUOTE_1.id}","text":"PASSAGE 1"}]}</kettu-rewound-draft>`,
      ),
    ).toBeNull()
    expect(
      splitRewoundDraftMetadata('hello\n\n<kettu-rewound-draft>{"v":1}</kettu-rewound-draft>'),
    ).toBeNull()

    // Unreferenced quote id only (no matching token in body).
    expect(
      splitRewoundDraftMetadata(
        `hello\n\n<kettu-rewound-draft>{"v":1,"quotes":[{"id":"${QUOTE_1.id}","text":"PASSAGE 1"}]}</kettu-rewound-draft>`,
      ),
    ).toBeNull()

    // Invalid field shapes fail closed.
    expect(
      splitRewoundDraftMetadata(
        `[[quote:${QUOTE_1.id}]]\n\n<kettu-rewound-draft>{"v":1,"quotes":"bad"}</kettu-rewound-draft>`,
      ),
    ).toBeNull()
    expect(
      splitRewoundDraftMetadata(
        `[[quote:${QUOTE_1.id}]]\n\n<kettu-rewound-draft>{"v":1,"quotes":[{"id":"${QUOTE_1.id}","text":"PASSAGE 1"}],"delegateTarget":{"agentId":"bad"}}</kettu-rewound-draft>`,
      ),
    ).toBeNull()

    // Literal tag inside user text is preserved when a real metadata footer is appended.
    const userWithLiteralTag = `[[quote:${QUOTE_1.id}]] literal\n\n<kettu-rewound-draft>{"v":1,"quotes":[{"id":"${QUOTE_1.id}","text":"FAKE"}]}</kettu-rewound-draft>`
    const encoded = formatRewoundDraftMetadata(userWithLiteralTag, { quotes: [QUOTE_1] })
    const parsed = splitRewoundDraftMetadata(encoded)
    expect(parsed?.text).toBe(userWithLiteralTag)
    expect(parsed?.quotes).toEqual([QUOTE_1])
  })
})
