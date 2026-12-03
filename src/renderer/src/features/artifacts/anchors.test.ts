import { describe, expect, it, vi } from 'vitest'
import type { CommentAnchor, CommentThread } from '@shared/artifact-comments'
import { ARTIFACT_ENTRY } from '@shared/artifact-files'

vi.mock('@renderer/lib/i18n', () => ({
  i18n: {
    t: (key: string, params?: Record<string, unknown>) => {
      if (key === 'artifacts:prompt.comments') {
        return `Please address comments on ${params?.id} v${params?.version}.`
      }
      if (key === 'artifacts:prompt.data') {
        return `Data between ${params?.mark}.`
      }
      return key
    },
  },
}))

import { commentsPrompt } from './anchors'

const ANCHOR: CommentAnchor = {
  version: 2,
  path: ARTIFACT_ENTRY,
  page: null,
  offset: 18,
  tag: 'button',
  text: 'Save',
  missing: false,
}

const ARTIFACT = {
  id: 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
  title: 'Checkout',
  version: 2,
}

function makeThread(
  comments: CommentThread['comments'],
  patch: Partial<CommentThread> = {},
): CommentThread {
  return {
    id: 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D1',
    anchor: ANCHOR,
    comments,
    resolvedAt: null,
    sentAt: null,
    sentTo: null,
    ...patch,
  }
}

describe('commentsPrompt', () => {
  it('keeps a single unsent comment concise on one line', () => {
    const prompt = commentsPrompt(ARTIFACT, [
      makeThread([
        {
          n: 0,
          author: { person: 'owner', session: null },
          createdAt: 1,
          sentAt: null,
          body: 'Make this button orange',
        },
      ]),
    ])

    expect(prompt).toContain('1. (thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D1) Make this button orange')
    expect(prompt).not.toContain('Previous:')
    expect(prompt).not.toContain('New follow-up:')
  })

  it('includes all unsent messages in a brand-new multi-message thread', () => {
    const prompt = commentsPrompt(ARTIFACT, [
      makeThread([
        {
          n: 0,
          author: { person: 'owner', session: null },
          createdAt: 1,
          sentAt: null,
          body: 'Make this button orange',
        },
        {
          n: 1,
          author: { person: 'owner', session: null },
          createdAt: 2,
          sentAt: null,
          body: 'Also round the corners',
        },
      ]),
    ])

    expect(prompt).toContain(
      '1. (thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D1) Make this button orange\nAlso round the corners',
    )
  })

  it('separates prior sent/agent context from multiple new unsent follow-up messages', () => {
    const prompt = commentsPrompt(ARTIFACT, [
      makeThread([
        {
          n: 0,
          author: { person: 'owner', session: null },
          createdAt: 1,
          sentAt: 5,
          body: 'Make button blue',
        },
        {
          n: 1,
          author: { person: 'owner', session: 's1' },
          createdAt: 6,
          sentAt: null,
          body: 'Changed it to blue in v2.',
        },
        {
          n: 2,
          author: { person: 'owner', session: null },
          createdAt: 7,
          sentAt: null,
          body: 'Make it darker blue\nmatching the header',
        },
        {
          n: 3,
          author: { person: 'owner', session: null },
          createdAt: 8,
          sentAt: null,
          body: 'Increase border radius to 8px',
        },
      ]),
    ])

    expect(prompt).toContain(
      [
        '1. (thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D1)',
        '  Previous:',
        '  - User: Make button blue',
        '  - Agent: Changed it to blue in v2.',
        '  New follow-up:',
        '  - Make it darker blue',
        '    matching the header',
        '  - Increase border radius to 8px',
      ].join('\n'),
    )
  })

  it('formats prior conversation clearly when resending an already-sent thread with no new unsent replies', () => {
    const prompt = commentsPrompt(ARTIFACT, [
      makeThread(
        [
          {
            n: 0,
            author: { person: 'owner', session: null },
            createdAt: 1,
            sentAt: 5,
            body: 'Align icons',
          },
          {
            n: 1,
            author: { person: 'owner', session: 's1' },
            createdAt: 6,
            sentAt: null,
            body: 'Aligned in v2',
          },
        ],
        { sentAt: 5, sentTo: 's1' },
      ),
    ])

    expect(prompt).toContain(
      [
        '1. (thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D1)',
        '  - User: Align icons',
        '  - Agent: Aligned in v2',
      ].join('\n'),
    )
    expect(prompt).not.toContain('New follow-up:')
  })
})
