import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isSpentDraft, type PublishDraftEdits, type PublishManifest } from '@shared/market-publish'
import { PublishDrafts, parsePublishDraftsFile } from './publish-drafts'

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

describe('the publish page’s edits', () => {
  const dirs: string[] = []
  afterEach(async () => {
    while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true })
  })
  async function store(): Promise<{ dir: string; open: () => PublishDrafts }> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-drafts-'))
    dirs.push(dir)
    return {
      dir,
      open: () =>
        new PublishDrafts(
          dir,
          () => {},
          () => 1_770_000_000_000,
        ),
    }
  }
  const manifest: PublishManifest = {
    slug: 'pr-description',
    name: 'pr-description',
    kind: 'skill',
    description: 'Writes PR descriptions.',
    version: '1.0.0',
  }
  const edits: PublishDraftEdits = {
    language: 'en',
    name: 'PR description',
    description: 'Writes a pull request description from the diff.',
    locales: { 'zh-CN': { name: 'PR 描述', description: '按改动写 PR 描述。' } },
    about: '#### What it does',
    categories: ['development', 'documents'],
    notes: null,
    visibility: 'link',
    examples: ['Write the description for this branch'],
    homepage: null,
    license: 'MIT',
    updatedAt: 1_770_000_000_000,
  }

  it('keeps them across a restart, with a draft made for a folder that had none', async () => {
    const { open } = await store()
    const first = open()
    const saved = await first.saveEdits('/home/me/skill', null, manifest, edits)
    await first.flush()
    const again = open()
    await again.ready
    const [read] = again.list()
    expect(read).toMatchObject({ id: saved.id, path: '/home/me/skill', manifest, error: null })
    expect(read?.edits).toEqual(edits)
  })

  it.each([null, '', ' \t', 'Revised notes'])(
    'keeps notes %j distinct from an untouched edit after saving and restarting',
    async (notes) => {
      const { open } = await store()
      const first = open()
      await first.saveEdits('/home/me/skill', 'abcdefghij', manifest, {
        ...edits,
        notes,
        unsaved: {},
      })
      await first.flush()
      const again = open()
      await again.ready
      const [read] = again.list()
      expect(read?.edits?.notes).toBe(notes)
      expect(read).toBeDefined()
      expect(isSpentDraft(read!, null)).toBe(notes === null)
    },
  )

  it('keeps a refused draft’s id and reason when its edits change', async () => {
    const { open } = await store()
    const drafts = open()
    const refused = await drafts.put({
      path: '/home/me/skill',
      manifest,
      listingId: null,
      sessionId: 'sess-1',
      sessionTitle: 'Publish it',
      agentId: 'codex',
      error: 'Asks for a token it never uses',
    })
    const saved = await drafts.saveEdits('/home/me/skill', null, manifest, edits)
    expect(saved).toMatchObject({ id: refused.id, sessionId: 'sess-1', error: refused.error })
    expect(drafts.list()).toHaveLength(1)
  })

  it('keeps them when a refused or put-off version takes the draft’s place', async () => {
    const { open } = await store()
    const drafts = open()
    const next = {
      path: '/home/me/skill',
      manifest,
      listingId: null,
      sessionId: null,
      sessionTitle: null,
      agentId: null,
    }
    await drafts.saveEdits('/home/me/skill', null, manifest, edits)
    await drafts.put({ ...next, error: 'Too many requests' })
    await drafts.put({ ...next, sessionId: 'sess-1', error: null })
    await drafts.put({ ...next, path: '/home/me/other', error: null })
    await drafts.flush()
    const again = open()
    await again.ready
    const [other, kept, ...rest] = again.list()
    expect(rest).toEqual([])
    expect(kept).toMatchObject({ path: '/home/me/skill', sessionId: 'sess-1', error: null })
    expect(kept?.edits).toEqual(edits)
    expect(other).not.toHaveProperty('edits')
  })

  it('drops edits that do not parse and keeps the draft, and fields that do not fit', () => {
    const parsed = parsePublishDraftsFile({
      version: 1,
      drafts: [
        { ...rawDraft('skill', 'bad-edits'), edits: { language: 'not a code', name: 1 } },
        {
          ...rawDraft('skill', 'long-about'),
          edits: { ...edits, about: 'x'.repeat(20_001), categories: ['a', 'b', 'c', 'Not A Slug'] },
        },
      ],
      origins: {},
    })
    if (typeof parsed === 'string') throw new Error(parsed)
    expect(parsed.drafts[0]).not.toHaveProperty('edits')
    expect(parsed.drafts[1]?.edits).toMatchObject({ about: null, categories: ['a', 'b'] })
  })
})
