import { describe, expect, it } from 'vitest'
import {
  decodeFileUriPath,
  disambiguateMentionChipLabels,
  hasMentionBasenameCollision,
  matchAttachmentForMention,
  minimalDisambiguatedPaths,
  resolveMentionAttachName,
  resolveMentionInsertName,
  type MentionAttachmentLike,
} from './composer-mentions'

describe('hasMentionBasenameCollision', () => {
  it('detects colliding basenames across directories in a single-folder project', () => {
    const files = ['src/layout/index.vue', 'src/views/foo/index.vue', 'src/app.ts']

    expect(
      hasMentionBasenameCollision({ path: 'src/layout/index.vue', folder: false }, files),
    ).toBe(true)
    expect(
      hasMentionBasenameCollision({ path: 'src/views/foo/index.vue', folder: false }, files),
    ).toBe(true)
    expect(hasMentionBasenameCollision({ path: 'src/app.ts', folder: false }, files)).toBe(false)
  })

  it('matches basenames case-insensitively and handles folders with trailing slashes', () => {
    const files = ['src/a/Readme.md', 'docs/readme.md']
    const folders = ['src/components/', 'packages/ui/components/', 'src/utils/']

    expect(hasMentionBasenameCollision({ path: 'src/a/Readme.md', folder: false }, files)).toBe(
      true,
    )
    expect(hasMentionBasenameCollision({ path: 'src/components', folder: true }, folders)).toBe(
      true,
    )
    expect(hasMentionBasenameCollision({ path: 'src/utils', folder: true }, folders)).toBe(false)
  })

  it('detects collision against already-attached draft files with the same basename', () => {
    const uniqueProjectFiles = ['src/layout/index.vue', 'src/app.ts']
    const attachedDropped = [{ name: 'index.vue', kind: 'file' }]
    const attachedOtherPath = [
      { name: 'src/views/foo/index.vue', kind: 'file', path: 'src/views/foo/index.vue' },
    ]
    const attachedSameUnique = [{ name: 'app.ts', kind: 'file', path: 'src/app.ts' }]
    const attachedPastedText = [{ name: 'index.vue', kind: 'text' }]

    expect(
      hasMentionBasenameCollision(
        { path: 'src/layout/index.vue', folder: false },
        uniqueProjectFiles,
        attachedDropped,
      ),
    ).toBe(true)
    expect(
      hasMentionBasenameCollision(
        { path: 'src/layout/index.vue', folder: false },
        uniqueProjectFiles,
        attachedOtherPath,
      ),
    ).toBe(true)
    expect(
      hasMentionBasenameCollision(
        { path: 'src/app.ts', folder: false },
        uniqueProjectFiles,
        attachedSameUnique,
      ),
    ).toBe(false)
    expect(
      hasMentionBasenameCollision(
        { path: 'src/layout/index.vue', folder: false },
        uniqueProjectFiles,
        attachedPastedText,
      ),
    ).toBe(false)
  })
})

describe('resolveMentionInsertName & resolveMentionAttachName', () => {
  const projectFiles = ['src/layout/index.vue', 'src/views/foo/index.vue', 'src/app.ts']

  it('keeps bare basename for unique single-folder files and disambiguates colliding ones', () => {
    expect(
      resolveMentionInsertName({ path: 'src/app.ts', folder: false }, '/work/app', {
        peerPaths: projectFiles,
      }),
    ).toBe('app.ts')
    expect(
      resolveMentionAttachName({ path: 'src/app.ts', folder: false }, '/work/app', {
        peerPaths: projectFiles,
      }),
    ).toBeUndefined()

    expect(
      resolveMentionInsertName({ path: 'src/layout/index.vue', folder: false }, '/work/app', {
        peerPaths: projectFiles,
      }),
    ).toBe('src/layout/index.vue')
    expect(
      resolveMentionAttachName({ path: 'src/layout/index.vue', folder: false }, '/work/app', {
        peerPaths: projectFiles,
      }),
    ).toBe('src/layout/index.vue')

    expect(
      resolveMentionInsertName({ path: 'src/views/foo/index.vue', folder: false }, '/work/app', {
        peerPaths: projectFiles,
      }),
    ).toBe('src/views/foo/index.vue')
    expect(
      resolveMentionAttachName({ path: 'src/views/foo/index.vue', folder: false }, '/work/app', {
        peerPaths: projectFiles,
      }),
    ).toBe('src/views/foo/index.vue')
  })

  it('honors precomputed row.disambiguate flag and handles root-level vs nested collisions', () => {
    expect(
      resolveMentionInsertName(
        { path: 'src/layout/index.vue', folder: false, disambiguate: true },
        '/work/app',
      ),
    ).toBe('src/layout/index.vue')
    expect(
      resolveMentionAttachName(
        { path: 'src/layout/index.vue', folder: false, disambiguate: true },
        '/work/app',
      ),
    ).toBe('src/layout/index.vue')

    const rootAndNested = ['index.vue', 'src/index.vue']
    expect(
      resolveMentionInsertName({ path: 'index.vue', folder: false }, '/work/app', {
        peerPaths: rootAndNested,
      }),
    ).toBe('index.vue')
    expect(
      resolveMentionAttachName({ path: 'index.vue', folder: false }, '/work/app', {
        peerPaths: rootAndNested,
      }),
    ).toBeUndefined()
    expect(
      resolveMentionInsertName({ path: 'src/index.vue', folder: false }, '/work/app', {
        peerPaths: rootAndNested,
      }),
    ).toBe('src/index.vue')
    expect(
      resolveMentionAttachName({ path: 'src/index.vue', folder: false }, '/work/app', {
        peerPaths: rootAndNested,
      }),
    ).toBe('src/index.vue')
  })

  it('disambiguates colliding single-folder directories while preserving trailing slash', () => {
    const folders = ['src/components/', 'packages/ui/components/']
    expect(
      resolveMentionInsertName({ path: 'src/components', folder: true }, '/work/app', {
        peerPaths: folders,
      }),
    ).toBe('src/components/')
    expect(
      resolveMentionAttachName({ path: 'src/components', folder: true }, '/work/app', {
        peerPaths: folders,
      }),
    ).toBe('src/components')
  })

  it('preserves multi-folder insertion and attach naming for current and external roots', () => {
    expect(
      resolveMentionInsertName(
        { path: 'src/index.ts', folder: false, rootPath: '/work/kettu', rootLabel: 'kettu' },
        '/work/kettu',
      ),
    ).toBe('src/index.ts')
    expect(
      resolveMentionAttachName(
        { path: 'src/index.ts', folder: false, rootPath: '/work/kettu', rootLabel: 'kettu' },
        '/work/kettu',
      ),
    ).toBe('src/index.ts')

    expect(
      resolveMentionInsertName(
        { path: 'src/api.ts', folder: false, rootPath: '/work/cloud', rootLabel: 'cloud' },
        '/work/kettu',
      ),
    ).toBe('cloud/src/api.ts')
    expect(
      resolveMentionAttachName(
        { path: 'src/api', folder: true, rootPath: '/work/cloud', rootLabel: 'cloud' },
        '/work/kettu',
      ),
    ).toBe('cloud/src/api')
  })
})

describe('matchAttachmentForMention', () => {
  it('resolves two same-basename files to their distinct attachments by path', () => {
    const attachments: MentionAttachmentLike[] = [
      {
        key: 'a1',
        name: 'src/layout/index.vue',
        path: 'src/layout/index.vue',
        kind: 'file',
        attachment: { uri: 'file:///work/app/src/layout/index.vue' },
      },
      {
        key: 'a2',
        name: 'src/views/foo/index.vue',
        path: 'src/views/foo/index.vue',
        kind: 'file',
        attachment: { uri: 'file:///work/app/src/views/foo/index.vue' },
      },
    ]

    expect(matchAttachmentForMention('src/layout/index.vue', attachments)?.key).toBe('a1')
    expect(matchAttachmentForMention('src/views/foo/index.vue', attachments)?.key).toBe('a2')
    expect(matchAttachmentForMention('./src/views/foo/index.vue', attachments)?.key).toBe('a2')
  })

  it('matches restored draft tiles whose names fell back to basenames via file:// URI suffix', () => {
    const restored: MentionAttachmentLike[] = [
      {
        key: 'r1',
        name: 'index.vue',
        kind: 'file',
        attachment: { uri: 'file:///work/app/src/layout/index.vue' },
      },
      {
        key: 'r2',
        name: 'index.vue',
        kind: 'file',
        attachment: { uri: 'file:///work/app/src/views/foo/index.vue' },
      },
    ]

    expect(matchAttachmentForMention('src/layout/index.vue', restored)?.key).toBe('r1')
    expect(matchAttachmentForMention('src/views/foo/index.vue', restored)?.key).toBe('r2')
  })

  it('matches Windows file:// URIs case-insensitively and ignores text attachments', () => {
    const winRestored: MentionAttachmentLike[] = [
      {
        key: 't1',
        name: 'src/layout/index.vue',
        kind: 'text',
      },
      {
        key: 'w1',
        name: 'index.vue',
        kind: 'file',
        attachment: { uri: 'file:///C:/Users/Dev/App/src/layout/index.vue' },
      },
      {
        key: 'w2',
        name: 'index.vue',
        kind: 'file',
        attachment: { uri: 'file:///C:/Users/Dev/App/src/views/foo%20bar/index.vue' },
      },
    ]

    expect(decodeFileUriPath('file:///C:/Users/Dev/App/src/layout/index.vue')).toBe(
      'C:/Users/Dev/App/src/layout/index.vue',
    )
    expect(matchAttachmentForMention('src/layout/index.vue', winRestored)?.key).toBe('w1')
    expect(matchAttachmentForMention('src/views/foo bar/index.vue', winRestored)?.key).toBe('w2')
  })

  it('matches root-level file and nested file of the same basename without cross-wiring', () => {
    const attachments: MentionAttachmentLike[] = [
      { key: 'a1', name: 'src/index.vue', path: 'src/index.vue', kind: 'file' },
      { key: 'a2', name: 'index.vue', path: 'index.vue', kind: 'file' },
    ]

    expect(matchAttachmentForMention('index.vue', attachments)?.key).toBe('a2')
    expect(matchAttachmentForMention('src/index.vue', attachments)?.key).toBe('a1')
  })
})

describe('minimalDisambiguatedPaths & disambiguateMentionChipLabels', () => {
  it('computes minimal distinguishing parent paths for colliding basenames', () => {
    const map = minimalDisambiguatedPaths([
      'src/layout/index.vue',
      'src/views/foo/index.vue',
      'src/app.ts',
    ])

    expect(map.get('src/layout/index.vue')).toBe('layout/index.vue')
    expect(map.get('src/views/foo/index.vue')).toBe('foo/index.vue')
    expect(map.get('src/app.ts')).toBe('app.ts')
  })

  it('expands parent segments until shared intermediate folders are distinguished', () => {
    const map = minimalDisambiguatedPaths([
      'packages/a/src/index.ts',
      'packages/b/src/index.ts',
      'packages/c/index.ts',
    ])

    expect(map.get('packages/a/src/index.ts')).toBe('a/src/index.ts')
    expect(map.get('packages/b/src/index.ts')).toBe('b/src/index.ts')
    expect(map.get('packages/c/index.ts')).toBe('c/index.ts')
  })

  it('handles root-level vs nested and ancestor-suffix paths cleanly', () => {
    const rootVsNested = minimalDisambiguatedPaths(['index.vue', 'src/index.vue'])
    expect(rootVsNested.get('index.vue')).toBe('index.vue')
    expect(rootVsNested.get('src/index.vue')).toBe('src/index.vue')

    const nestedSameParent = minimalDisambiguatedPaths(['a/index.vue', 'x/a/index.vue'])
    expect(nestedSameParent.get('a/index.vue')).toBe('a/index.vue')
    expect(nestedSameParent.get('x/a/index.vue')).toBe('x/a/index.vue')
  })

  it('keeps duplicate mentions of the exact same file path compact and only disambiguates distinct paths', () => {
    const sameFile = [
      { kind: 'file', label: 'index.vue', path: 'src/layout/index.vue' },
      { kind: 'file', label: 'index.vue', path: 'src/layout/index.vue' },
    ]
    disambiguateMentionChipLabels(sameFile)
    expect(sameFile.map((chip) => chip.label)).toEqual(['index.vue', 'index.vue'])

    const differentFiles = [
      { kind: 'file', label: 'index.vue', path: 'src/layout/index.vue' },
      { kind: 'file', label: 'index.vue', path: 'src/views/foo/index.vue' },
      { kind: 'folder', label: 'src/', path: 'src' },
    ]
    disambiguateMentionChipLabels(differentFiles)
    expect(differentFiles.map((chip) => chip.label)).toEqual([
      'layout/index.vue',
      'foo/index.vue',
      'src/',
    ])
  })
})
