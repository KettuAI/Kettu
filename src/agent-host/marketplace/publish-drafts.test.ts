import { describe, expect, it } from 'vitest'
import { parsePublishDraftsFile } from './publish-drafts'

function rawDraft(kind: string, id: string) {
  return {
    id,
    path: `/tmp/${id}`,
    manifest: {
      slug: id,
      name: id,
      kind,
      version: '1.0.0',
    },
    listingId: null,
    sessionId: null,
    sessionTitle: null,
    agentId: null,
    createdAt: 1_700_000_000_000,
    error: null,
    problems: [],
  }
}

describe('parsePublishDraftsFile', () => {
  it('keeps publishable kinds and drops legacy plugin drafts', () => {
    const parsed = parsePublishDraftsFile({
      version: 1,
      drafts: [
        rawDraft('agent-plugin', 'kept-plugin'),
        rawDraft('skill', 'kept-skill'),
        rawDraft('plugin', 'legacy-harness-plugin'),
        rawDraft('unknown-kind', 'bad-kind'),
      ],
      origins: {},
    })
    expect(typeof parsed).not.toBe('string')
    if (typeof parsed === 'string') return
    expect(parsed.drafts.map((d) => d.id)).toEqual(['kept-plugin', 'kept-skill'])
  })

  it('rejects non-array drafts field', () => {
    expect(parsePublishDraftsFile({ version: 1, drafts: null })).toContain('drafts')
  })
})
