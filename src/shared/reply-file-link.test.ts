import { describe, expect, it } from 'vitest'
import type { Project } from './agent-host'
import type { BotGrant } from './bots'
import {
  buildNfcPathMap,
  classifyReplyProjectRef,
  collectReplyFileCandidates,
  isBareFileWithLine,
  isPlainLocalPath,
  lookupReplyPathCheck,
  parseOutsideFileRef,
  parseReplyFileRef,
  resolveBotGrantedFileRoots,
  safeDecodePercent,
  shouldPreserveFileLinkLabel,
  shouldVerifyReplyLink,
  type ReplyPathCheck,
  type ReplyProjectIndex,
} from './reply-file-link'

const MAC_ROOT = '/Users/dev/project'
const REMOTE_HOST_ID = '0123456789abcdef0123456789abcdef'
const REMOTE_MAC_ROOT = `kettu-host:${REMOTE_HOST_ID}:/Users/dev/project`
const WIN_ROOT = 'C:\\Users\\dev\\project'

function makeIndex(partial: Partial<ReplyProjectIndex> = {}): ReplyProjectIndex {
  const known = partial.known ?? new Set<string>()
  const knownFolders = partial.knownFolders ?? new Set<string>()
  const ignored = partial.ignored ?? []
  const ignoredFolders = partial.ignoredFolders ?? []
  return {
    known,
    knownFolders,
    ignored,
    ignoredFolders,
    normalizedKnown: partial.normalizedKnown ?? buildNfcPathMap(known),
    normalizedIgnored: partial.normalizedIgnored ?? buildNfcPathMap(ignored),
    normalizedFolders: partial.normalizedFolders ?? buildNfcPathMap(knownFolders),
    truncated: partial.truncated ?? false,
  }
}

describe('isBareFileWithLine', () => {
  it('matches root-level filenames with line numbers or ranges', () => {
    expect(isBareFileWithLine('report.xlsx:1')).toBe(true)
    expect(isBareFileWithLine('README.md:12')).toBe(true)
    expect(isBareFileWithLine('index.ts:10:5')).toBe(true)
    expect(isBareFileWithLine('app.tsx:10-20')).toBe(true)
    expect(isBareFileWithLine('notes.md:10–20')).toBe(true)
  })

  it('rejects URI schemes, IPv4/localhost ports, and zero line numbers', () => {
    expect(isBareFileWithLine('https://example.com')).toBe(false)
    expect(isBareFileWithLine('mailto:user@example.com')).toBe(false)
    expect(isBareFileWithLine('kettu-artifact://abc')).toBe(false)
    expect(isBareFileWithLine('vscode://file/tmp/a')).toBe(false)
    expect(isBareFileWithLine('tel:12345')).toBe(false)
    expect(isBareFileWithLine('127.0.0.1:8080')).toBe(false)
    expect(isBareFileWithLine('app.localhost:3000')).toBe(false)
    expect(isBareFileWithLine('report.xlsx:0')).toBe(false)
  })
})

describe('safeDecodePercent', () => {
  it('decodes UTF-8 sequences while preserving literal % and skipping encoded separators', () => {
    expect(safeDecodePercent('%E6%9C%88%E6%8A%A5.xlsx')).toBe('月报.xlsx')
    expect(safeDecodePercent('100%月报.xlsx')).toBe('100%月报.xlsx')
    expect(safeDecodePercent('100%25%E6%9C%88%E6%8A%A5.xlsx')).toBe('100%月报.xlsx')
    expect(safeDecodePercent('a%2Fb%5Cc%00.xlsx')).toBe('a%2Fb%5Cc%00.xlsx')
  })
})

describe('parseReplyFileRef', () => {
  it('parses CJK and Excel workbook links across relative, absolute, and file:// forms', () => {
    expect(parseReplyFileRef('月报.xlsx', MAC_ROOT, true, 'darwin')).toEqual({
      path: '月报.xlsx',
      line: null,
      absolute: false,
      explicitRelative: false,
      trailingSlash: false,
    })

    expect(parseReplyFileRef('./月报.xlsx', MAC_ROOT, true, 'darwin')).toEqual({
      path: '月报.xlsx',
      line: null,
      absolute: false,
      explicitRelative: true,
      trailingSlash: false,
    })

    expect(
      parseReplyFileRef('./reports/2026%20%E6%9C%88%E6%8A%A5.xlsx', MAC_ROOT, true, 'darwin'),
    ).toEqual({
      path: 'reports/2026 月报.xlsx',
      line: null,
      absolute: false,
      explicitRelative: true,
      trailingSlash: false,
    })

    expect(
      parseReplyFileRef(
        'file:///Users/dev/project/%E6%9C%88%E6%8A%A5.xlsx',
        MAC_ROOT,
        true,
        'darwin',
      ),
    ).toEqual({
      path: '月报.xlsx',
      line: null,
      absolute: true,
      explicitRelative: false,
      trailingSlash: false,
    })

    expect(
      parseReplyFileRef(
        'file://localhost/Users/dev/project/reports/月报.xlsx',
        MAC_ROOT,
        true,
        'darwin',
      ),
    ).toEqual({
      path: 'reports/月报.xlsx',
      line: null,
      absolute: true,
      explicitRelative: false,
      trailingSlash: false,
    })
  })

  it('strips workbook sheet fragments and query parameters while preserving line targets', () => {
    expect(parseReplyFileRef('月报.xlsx#Sheet1', MAC_ROOT, true, 'darwin')).toEqual({
      path: '月报.xlsx',
      line: null,
      absolute: false,
      explicitRelative: false,
      trailingSlash: false,
    })

    expect(
      parseReplyFileRef('file:///Users/dev/project/月报.xlsx#Summary', MAC_ROOT, true, 'darwin'),
    ).toEqual({
      path: '月报.xlsx',
      line: null,
      absolute: true,
      explicitRelative: false,
      trailingSlash: false,
    })

    expect(parseReplyFileRef('./月报.xlsx?v=2#Sheet1', MAC_ROOT, true, 'darwin')).toEqual({
      path: '月报.xlsx',
      line: null,
      absolute: false,
      explicitRelative: true,
      trailingSlash: false,
    })

    expect(parseReplyFileRef('report.xlsx:1', MAC_ROOT, true, 'darwin')).toEqual({
      path: 'report.xlsx',
      line: 1,
      absolute: false,
      explicitRelative: false,
      trailingSlash: false,
    })

    expect(parseReplyFileRef('src/app.ts?raw=1#L12-L20', MAC_ROOT, true, 'darwin')).toEqual({
      path: 'src/app.ts',
      line: 12,
      endLine: 20,
      absolute: false,
      explicitRelative: false,
      trailingSlash: false,
    })
  })

  it('handles literal % and encoded # in filenames without failing', () => {
    expect(parseReplyFileRef('100%月报.xlsx', MAC_ROOT, true, 'darwin')).toEqual({
      path: '100%月报.xlsx',
      line: null,
      absolute: false,
      explicitRelative: false,
      trailingSlash: false,
    })

    expect(
      parseReplyFileRef('file:///Users/dev/project/100%月报.xlsx', MAC_ROOT, true, 'darwin'),
    ).toEqual({
      path: '100%月报.xlsx',
      line: null,
      absolute: true,
      explicitRelative: false,
      trailingSlash: false,
    })

    expect(parseReplyFileRef('月报%231.xlsx', MAC_ROOT, true, 'darwin')).toEqual({
      path: '月报#1.xlsx',
      line: null,
      absolute: false,
      explicitRelative: false,
      trailingSlash: false,
    })

    // Inline code keeps literal `#` unless it is a trailing `#L...` line reference.
    expect(parseReplyFileRef('月报#1.xlsx', MAC_ROOT, false, 'darwin')).toEqual({
      path: '月报#1.xlsx',
      line: null,
      absolute: false,
      explicitRelative: false,
      trailingSlash: false,
    })
  })

  it('normalizes macOS /private aliases, case differences, NFC roots, double slashes, and internal ..', () => {
    expect(parseReplyFileRef('/private/tmp/work/月报.xlsx', '/tmp/work', true, 'darwin')).toEqual({
      path: '月报.xlsx',
      line: null,
      absolute: true,
      explicitRelative: false,
      trailingSlash: false,
    })

    expect(parseReplyFileRef('/tmp/work/月报.xlsx', '/private/tmp/work', true, 'darwin')).toEqual({
      path: '月报.xlsx',
      line: null,
      absolute: true,
      explicitRelative: false,
      trailingSlash: false,
    })

    expect(
      parseReplyFileRef('/private/var/tmp/work/月报.xlsx', '/var/tmp/work', true, 'darwin'),
    ).toEqual({
      path: '月报.xlsx',
      line: null,
      absolute: true,
      explicitRelative: false,
      trailingSlash: false,
    })

    expect(
      parseReplyFileRef('/Users/Dev/Project/月报.xlsx', '/Users/dev/project', true, 'darwin'),
    ).toEqual({
      path: '月报.xlsx',
      line: null,
      absolute: true,
      explicitRelative: false,
      trailingSlash: false,
    })

    const nfdRoot = `/Users/dev/${'Cafe\u0301'}`
    const nfcLink = `/Users/dev/${'Caf\u00e9'}/月报.xlsx`
    expect(parseReplyFileRef(nfcLink, nfdRoot, true, 'darwin')?.path).toBe('月报.xlsx')

    expect(
      parseReplyFileRef('/Users/dev/project//scripts/../月报.xlsx', MAC_ROOT, true, 'darwin'),
    ).toEqual({
      path: '月报.xlsx',
      line: null,
      absolute: true,
      explicitRelative: false,
      trailingSlash: false,
    })

    // Remote macOS host-qualified roots must also fold /private aliases, case, NFC, and ~/.
    expect(
      parseReplyFileRef(
        '/private/var/folders/ab/work/batch2_skc_review.html',
        `kettu-host:${REMOTE_HOST_ID}:/var/folders/ab/work`,
        true,
        'darwin',
      ),
    ).toEqual({
      path: 'batch2_skc_review.html',
      line: null,
      absolute: true,
      explicitRelative: false,
      trailingSlash: false,
    })

    expect(
      parseReplyFileRef(
        '/Users/Dev/Project/batch2_skc_review.html',
        REMOTE_MAC_ROOT,
        true,
        'darwin',
      ),
    ).toEqual({
      path: 'batch2_skc_review.html',
      line: null,
      absolute: true,
      explicitRelative: false,
      trailingSlash: false,
    })

    expect(
      parseReplyFileRef(
        `file:///Users/Dev/Project/batch2_skc_review.html`,
        REMOTE_MAC_ROOT,
        true,
        'darwin',
      ),
    ).toEqual({
      path: 'batch2_skc_review.html',
      line: null,
      absolute: true,
      explicitRelative: false,
      trailingSlash: false,
    })

    expect(
      parseReplyFileRef(
        `/Users/dev/${'Caf\u00e9'}/batch2_skc_review.html`,
        `kettu-host:${REMOTE_HOST_ID}:/Users/dev/${'Cafe\u0301'}`,
        true,
        'darwin',
      )?.path,
    ).toBe('batch2_skc_review.html')
  })

  it('expands ~/ paths only when they resolve strictly inside projectPath', () => {
    expect(parseReplyFileRef('~/project/月报.xlsx', MAC_ROOT, true, 'darwin')).toEqual({
      path: '月报.xlsx',
      line: null,
      absolute: true,
      explicitRelative: false,
      trailingSlash: false,
    })

    expect(parseReplyFileRef('~/Desktop/月报.xlsx', MAC_ROOT, true, 'darwin')).toBeNull()
    expect(parseReplyFileRef('~/project/../secret.xlsx', MAC_ROOT, true, 'darwin')).toBeNull()
    expect(parseReplyFileRef('~/月报.xlsx', '/tmp/project', true, 'darwin')).toBeNull()
  })

  it('supports Windows drive paths and file:// URIs', () => {
    expect(
      parseReplyFileRef('c:\\users\\dev\\project\\reports\\月报.xlsx', WIN_ROOT, true, 'win32'),
    ).toEqual({
      path: 'reports/月报.xlsx',
      line: null,
      absolute: true,
      explicitRelative: false,
      trailingSlash: false,
    })

    expect(
      parseReplyFileRef(
        'file:///C:/Users/dev/project/%E6%9C%88%E6%8A%A5.xlsx#Sheet1',
        WIN_ROOT,
        true,
        'win32',
      ),
    ).toEqual({
      path: '月报.xlsx',
      line: null,
      absolute: true,
      explicitRelative: false,
      trailingSlash: false,
    })
  })

  it('rejects out-of-root escapes, remote hosts, NUL bytes, and URL schemes', () => {
    expect(parseReplyFileRef('../secret.xlsx', MAC_ROOT, true, 'darwin')).toBeNull()
    expect(parseReplyFileRef('reports/../../secret.xlsx', MAC_ROOT, true, 'darwin')).toBeNull()
    expect(
      parseReplyFileRef('/Users/dev/project/../secret.xlsx', MAC_ROOT, true, 'darwin'),
    ).toBeNull()
    expect(parseReplyFileRef('/Users/dev/project2/月报.xlsx', MAC_ROOT, true, 'darwin')).toBeNull()
    expect(
      parseReplyFileRef('file:///Users/dev/project/%2e%2e/secret.xlsx', MAC_ROOT, true, 'darwin'),
    ).toBeNull()
    expect(
      parseReplyFileRef('file://evil.example/share/月报.xlsx', MAC_ROOT, true, 'darwin'),
    ).toBeNull()
    expect(parseReplyFileRef('https://example.com/月报.xlsx', MAC_ROOT, true, 'darwin')).toBeNull()
    expect(parseReplyFileRef('javascript:alert(1)', MAC_ROOT, true, 'darwin')).toBeNull()
    expect(parseReplyFileRef('kettu-artifact://abc', MAC_ROOT, true, 'darwin')).toBeNull()
    expect(parseReplyFileRef('/Users/dev/project/bad\0.xlsx', MAC_ROOT, true, 'darwin')).toBeNull()
    expect(parseReplyFileRef('//server/share/月报.xlsx', MAC_ROOT, true, 'darwin')).toBeNull()
    // On Linux, case-mismatched absolute roots stay rejected.
    expect(
      parseReplyFileRef('/Users/Dev/Project/月报.xlsx', '/Users/dev/project', true, 'linux'),
    ).toBeNull()
  })
})

describe('classifyReplyProjectRef', () => {
  it('resolves newly generated explicit ./ links even before files.list refreshes', () => {
    const ref = parseReplyFileRef('./月报.xlsx', MAC_ROOT, true, 'darwin')!
    expect(classifyReplyProjectRef(ref, undefined, undefined, true)).toEqual({
      kind: 'file',
      path: '月报.xlsx',
    })
    // Secondary workspace roots must not claim unindexed relative paths.
    expect(classifyReplyProjectRef(ref, makeIndex(), undefined, true, false)).toBeNull()
  })

  it('matches NFC links against NFD macOS disk entries while preserving the exact disk path', () => {
    const nfdName = 're\u0301sume\u0301.xlsx'
    const nfcName = 'r\u00e9sum\u00e9.xlsx'
    const index = makeIndex({ known: new Set([nfdName]) })
    const ref = parseReplyFileRef(nfcName, MAC_ROOT, true, 'darwin')!
    expect(classifyReplyProjectRef(ref, index, undefined, true)).toEqual({
      kind: 'file',
      path: nfdName,
    })
  })

  it('matches truncated project indexes for local file links while rejecting bare web domains', () => {
    const index = makeIndex({ truncated: true })
    const workbook = parseReplyFileRef('月报.xlsx', MAC_ROOT, true, 'darwin')!
    expect(classifyReplyProjectRef(workbook, index, undefined, true)).toEqual({
      kind: 'file',
      path: '月报.xlsx',
    })

    const domain = parseReplyFileRef('example.com', MAC_ROOT, true, 'darwin')!
    expect(classifyReplyProjectRef(domain, index, undefined, true)).toBeNull()

    const domainWithPath = parseReplyFileRef('docs.example.com/guide', MAC_ROOT, true, 'darwin')!
    expect(classifyReplyProjectRef(domainWithPath, index, undefined, true)).toBeNull()
  })

  it('matches ignored files, ignored-folder files, and absolute paths in inline code without matching folders', () => {
    const index = makeIndex({
      known: new Set(['README.md']),
      knownFolders: new Set(['reports', 'output']),
      ignored: ['月报.xlsx'],
      ignoredFolders: ['output'],
    })

    const ignoredInline = parseReplyFileRef('月报.xlsx', MAC_ROOT, false, 'darwin')!
    expect(classifyReplyProjectRef(ignoredInline, index, undefined, false)).toEqual({
      kind: 'file',
      path: '月报.xlsx',
    })

    const ignoredFolderFile = parseReplyFileRef('output/月报.xlsx', MAC_ROOT, false, 'darwin')!
    expect(classifyReplyProjectRef(ignoredFolderFile, index, undefined, false)).toEqual({
      kind: 'file',
      path: 'output/月报.xlsx',
    })

    const absInline = parseReplyFileRef(
      '/Users/dev/project/新月报.xlsx',
      MAC_ROOT,
      false,
      'darwin',
    )!
    expect(classifyReplyProjectRef(absInline, index, undefined, false)).toEqual({
      kind: 'file',
      path: '新月报.xlsx',
    })

    // Folders stay plain inline code when not written as Markdown links.
    const folderInline = parseReplyFileRef('reports', MAC_ROOT, false, 'darwin')!
    expect(classifyReplyProjectRef(folderInline, index, undefined, false)).toBeNull()
    const absFolderInline = parseReplyFileRef(
      '/Users/dev/project/reports',
      MAC_ROOT,
      false,
      'darwin',
    )!
    expect(classifyReplyProjectRef(absFolderInline, index, undefined, false)).toBeNull()
  })

  it('distinguishes folder links from file links and never classifies line targets as folders', () => {
    const index = makeIndex({ knownFolders: new Set(['reports']) })
    const folderLink = parseReplyFileRef('./reports/', MAC_ROOT, true, 'darwin')!
    expect(classifyReplyProjectRef(folderLink, index, undefined, true)).toEqual({
      kind: 'folder',
      path: 'reports',
    })

    const unindexedExplicitFolder = parseReplyFileRef('./exports/', MAC_ROOT, true, 'darwin')!
    expect(classifyReplyProjectRef(unindexedExplicitFolder, index, undefined, true)).toEqual({
      kind: 'folder',
      path: 'exports',
    })

    const lineOnFolder = parseReplyFileRef('reports:1', MAC_ROOT, true, 'darwin')
    expect(lineOnFolder).toBeNull()
  })

  it('falls back to case-insensitive index matching on macOS/Windows while preserving disk casing and keeping Linux case-sensitive (#5602)', () => {
    const index = makeIndex({
      known: new Set(['Reports/Batch2_SKC_Review.html', 'docs/ReadMe.md', 'docs/readme.md']),
      knownFolders: new Set(['Reports', 'Output']),
      ignored: ['Dist/Export.html'],
      ignoredFolders: ['Output'],
    })
    const folderReads = {
      Output: { status: 'read' as const, files: ['Output/QA-1.jpg'], folders: ['Output/SubDir'] },
    }

    const htmlRef = parseReplyFileRef('reports/batch2_skc_review.html', MAC_ROOT, true, 'darwin')!
    expect(classifyReplyProjectRef(htmlRef, index, folderReads, true, true, 'darwin')).toEqual({
      kind: 'file',
      path: 'Reports/Batch2_SKC_Review.html',
    })
    expect(classifyReplyProjectRef(htmlRef, index, folderReads, true, true, 'win32')).toEqual({
      kind: 'file',
      path: 'Reports/Batch2_SKC_Review.html',
    })
    expect(classifyReplyProjectRef(htmlRef, index, folderReads, true, true, 'linux')).toBeNull()

    // Exact casing always wins when both variants exist.
    const exactRef = parseReplyFileRef('docs/readme.md', MAC_ROOT, true, 'darwin')!
    expect(classifyReplyProjectRef(exactRef, index, folderReads, true, true, 'darwin')).toEqual({
      kind: 'file',
      path: 'docs/readme.md',
    })

    // Ignored files, ignored folders, and read folder entries also fold case on darwin/win32.
    const ignoredRef = parseReplyFileRef('dist/export.html', MAC_ROOT, false, 'darwin')!
    expect(classifyReplyProjectRef(ignoredRef, index, folderReads, false, true, 'darwin')).toEqual({
      kind: 'file',
      path: 'Dist/Export.html',
    })

    const readEntryRef = parseReplyFileRef('output/qa-1.jpg', MAC_ROOT, true, 'darwin')!
    expect(classifyReplyProjectRef(readEntryRef, index, folderReads, true, true, 'darwin')).toEqual(
      {
        kind: 'file',
        path: 'Output/QA-1.jpg',
      },
    )

    const insideIgnoredRef = parseReplyFileRef('output/new_report.html', MAC_ROOT, true, 'darwin')!
    expect(
      classifyReplyProjectRef(insideIgnoredRef, index, folderReads, true, true, 'darwin'),
    ).toEqual({
      kind: 'file',
      path: 'output/new_report.html',
    })
    expect(
      classifyReplyProjectRef(insideIgnoredRef, index, folderReads, true, true, 'linux'),
    ).toBeNull()
  })

  it('resolves unindexed ordinary relative links once verified on disk across Windows and POSIX while rejecting missing targets, bare domains, and out-of-root paths (#6769)', () => {
    const staleIndex = makeIndex({ known: new Set(['README.md']) })
    const checks: Record<string, ReplyPathCheck> = {
      'docs/报告.md': { status: 'exists', kind: 'file', path: 'docs/报告.md' },
      'docs/报告.docx': { status: 'exists', kind: 'file', path: 'docs/报告.docx' },
      'docs/报告.pdf': { status: 'exists', kind: 'file', path: 'docs/报告.pdf' },
      'docs/不存在.md': { status: 'missing' },
      exports: { status: 'exists', kind: 'folder', path: 'exports' },
    }

    // Windows & POSIX ordinary relative paths (including backslash and root-relative forms) stay
    // null before verification and resolve identically to `./` and `file:///` once verified.
    for (const [root, platform] of [
      [WIN_ROOT, 'win32'],
      [MAC_ROOT, 'darwin'],
      ['/srv/project', 'linux'],
    ] as const) {
      for (const href of ['docs/报告.md', 'docs/报告.docx', 'docs/报告.pdf']) {
        const plainRef = parseReplyFileRef(href, root, true, platform)!
        expect(shouldVerifyReplyLink(plainRef)).toBe(true)
        // Before verification, unindexed ordinary relative links must not be guessed.
        expect(
          classifyReplyProjectRef(plainRef, undefined, undefined, true, true, platform),
        ).toBeNull()
        expect(
          classifyReplyProjectRef(plainRef, staleIndex, undefined, true, true, platform),
        ).toBeNull()
        // Once verified on disk, they resolve identically with or without a loaded index, and even
        // on secondary multi-root folders (`allowUnindexed = false`).
        expect(
          classifyReplyProjectRef(plainRef, undefined, undefined, true, true, platform, checks),
        ).toEqual({ kind: 'file', path: href })
        expect(
          classifyReplyProjectRef(plainRef, staleIndex, undefined, true, false, platform, checks),
        ).toEqual({ kind: 'file', path: href })
      }

      const missingRef = parseReplyFileRef('docs/不存在.md', root, true, platform)!
      expect(shouldVerifyReplyLink(missingRef)).toBe(true)
      expect(
        classifyReplyProjectRef(missingRef, undefined, undefined, true, true, platform, checks),
      ).toBeNull()
      // A confirmed missing disk check also suppresses false positives on truncated indexes or `./`.
      expect(
        classifyReplyProjectRef(
          missingRef,
          makeIndex({ truncated: true }),
          undefined,
          true,
          true,
          platform,
          checks,
        ),
      ).toBeNull()
      const explicitMissing = parseReplyFileRef('./docs/不存在.md', root, true, platform)!
      expect(
        classifyReplyProjectRef(
          explicitMissing,
          staleIndex,
          undefined,
          true,
          true,
          platform,
          checks,
        ),
      ).toBeNull()
    }

    // Windows backslash relative path and line-targeted reference resolve cleanly once verified.
    const winBackslash = parseReplyFileRef('docs\\报告.md#L12-L20', WIN_ROOT, true, 'win32')!
    expect(
      classifyReplyProjectRef(winBackslash, undefined, undefined, true, true, 'win32', checks),
    ).toEqual({ kind: 'file', path: 'docs/报告.md' })

    // Verified folders resolve as folders for links, stay null for line targets and inline code,
    // and trailing-slash links on verified files stay rejected.
    const folderRef = parseReplyFileRef('exports', WIN_ROOT, true, 'win32')!
    expect(
      classifyReplyProjectRef(folderRef, undefined, undefined, true, true, 'win32', checks),
    ).toEqual({ kind: 'folder', path: 'exports' })
    const folderSlashRef = parseReplyFileRef('exports/', WIN_ROOT, true, 'win32')!
    expect(
      classifyReplyProjectRef(folderSlashRef, undefined, undefined, true, true, 'win32', checks),
    ).toEqual({ kind: 'folder', path: 'exports' })
    const folderLineRef = parseReplyFileRef('exports#L1', WIN_ROOT, true, 'win32')!
    expect(
      classifyReplyProjectRef(folderLineRef, undefined, undefined, true, true, 'win32', checks),
    ).toBeNull()
    const folderInlineRef = parseReplyFileRef('exports', WIN_ROOT, false, 'win32')!
    expect(
      classifyReplyProjectRef(folderInlineRef, undefined, undefined, false, true, 'win32', checks),
    ).toBeNull()
    const fileWithTrailingSlash = parseReplyFileRef('docs/报告.md/', WIN_ROOT, true, 'win32')!
    expect(
      classifyReplyProjectRef(
        fileWithTrailingSlash,
        undefined,
        undefined,
        true,
        true,
        'win32',
        checks,
      ),
    ).toBeNull()

    // Case-insensitive pathCheck lookup applies on Windows/macOS and stays strict on Linux.
    const upperRef = parseReplyFileRef('DOCS/报告.MD', WIN_ROOT, true, 'win32')!
    expect(lookupReplyPathCheck(checks, upperRef.path, 'win32')).toEqual(checks['docs/报告.md'])
    expect(lookupReplyPathCheck(checks, upperRef.path, 'darwin')).toEqual(checks['docs/报告.md'])
    expect(lookupReplyPathCheck(checks, upperRef.path, 'linux')).toBeUndefined()
    expect(
      classifyReplyProjectRef(upperRef, undefined, undefined, true, true, 'win32', checks),
    ).toEqual({ kind: 'file', path: 'docs/报告.md' })
    expect(
      classifyReplyProjectRef(upperRef, undefined, undefined, true, true, 'linux', checks),
    ).toBeNull()

    // Bare web domains are never eligible for on-demand probing and never resolve unindexed.
    for (const domain of ['example.com', 'docs.example.com/guide', 'kettu.ai/docs']) {
      const domainRef = parseReplyFileRef(domain, WIN_ROOT, true, 'win32')!
      expect(shouldVerifyReplyLink(domainRef)).toBe(false)
      expect(
        classifyReplyProjectRef(domainRef, undefined, undefined, true, true, 'win32', checks),
      ).toBeNull()
    }

    // Out-of-project paths and unsupported URI schemes stay rejected at parse time.
    for (const blocked of [
      '../docs/报告.md',
      'docs/../../secret.md',
      'D:\\other\\报告.md',
      'file:///D:/other/报告.md',
      'file://evil.example/share/报告.md',
      'vscode://file/C:/Users/dev/project/docs/报告.md',
      'javascript:alert(1)',
    ]) {
      expect(parseReplyFileRef(blocked, WIN_ROOT, true, 'win32')).toBeNull()
    }
  })
})

describe('shouldPreserveFileLinkLabel', () => {
  it('preserves author-written short aliases and custom descriptions on local file links', () => {
    expect(
      shouldPreserveFileLinkLabel('#01', {
        path: 'docs/long-example-filename.md',
        rawHref: 'file:///Users/dev/project/docs/long-example-filename.md#L10',
      }),
    ).toBe(true)

    expect(
      shouldPreserveFileLinkLabel('#67', {
        path: 'docs/consensus.md',
        rawHref: 'C:/ExampleProject/docs/consensus.md:67',
      }),
    ).toBe(true)

    expect(
      shouldPreserveFileLinkLabel('见第 10 行', {
        path: 'docs/long-example-filename.md',
        rawHref: './docs/long-example-filename.md#L10-L20',
      }),
    ).toBe(true)

    expect(
      shouldPreserveFileLinkLabel('#L10', {
        path: 'docs/long-example-filename.md',
        rawHref: 'docs/long-example-filename.md#L10',
      }),
    ).toBe(true)

    expect(
      shouldPreserveFileLinkLabel('session/index.ts', {
        path: 'src/features/session/index.ts',
        rawHref: 'src/features/session/index.ts',
      }),
    ).toBe(true)

    expect(
      shouldPreserveFileLinkLabel('notes.md (L10)', {
        path: 'docs/notes.md',
        rawHref: 'file:///Users/dev/project/docs/notes.md#L10',
      }),
    ).toBe(true)

    expect(
      shouldPreserveFileLinkLabel('Plan', {
        path: '/Users/dev/.claude/plans/my-plan.md',
        rawHref: 'file:///Users/dev/.claude/plans/my-plan.md#L5',
      }),
    ).toBe(true)
  })

  it('uses the default filename and line chip when the label only echoes the path, filename, or href', () => {
    expect(
      shouldPreserveFileLinkLabel('', {
        path: 'docs/long-example-filename.md',
        rawHref: 'docs/long-example-filename.md:10',
      }),
    ).toBe(false)

    expect(
      shouldPreserveFileLinkLabel('   ', {
        path: 'docs/long-example-filename.md',
      }),
    ).toBe(false)

    expect(
      shouldPreserveFileLinkLabel('long-example-filename.md', {
        path: 'docs/long-example-filename.md',
        rawHref: 'docs/long-example-filename.md:10',
      }),
    ).toBe(false)

    expect(
      shouldPreserveFileLinkLabel('long-example-filename.md:10', {
        path: 'docs/long-example-filename.md',
        rawHref: 'docs/long-example-filename.md#L10',
      }),
    ).toBe(false)

    expect(
      shouldPreserveFileLinkLabel('long-example-filename.md#L10-L20', {
        path: 'docs/long-example-filename.md',
        rawHref: 'docs/long-example-filename.md#L10-L20',
      }),
    ).toBe(false)

    expect(
      shouldPreserveFileLinkLabel('./docs/long-example-filename.md', {
        path: 'docs/long-example-filename.md',
        rawHref: './docs/long-example-filename.md',
      }),
    ).toBe(false)

    expect(
      shouldPreserveFileLinkLabel('file:///Users/dev/project/docs/long-example-filename.md#L10', {
        path: 'docs/long-example-filename.md',
        rawHref: 'file:///Users/dev/project/docs/long-example-filename.md#L10',
      }),
    ).toBe(false)

    expect(
      shouldPreserveFileLinkLabel('c:\\exampleproject\\docs\\long-example-filename.md:10', {
        path: 'docs/long-example-filename.md',
        rawHref: 'C:/ExampleProject/docs/long-example-filename.md:10',
      }),
    ).toBe(false)

    expect(
      shouldPreserveFileLinkLabel('file:///C:/ExampleProject/docs/long-example-filename.md:10', {
        path: 'docs/long-example-filename.md',
        rawHref: 'C:/ExampleProject/docs/long-example-filename.md:10',
      }),
    ).toBe(false)

    expect(
      shouldPreserveFileLinkLabel('%E6%9C%88%E6%8A%A5.xlsx', {
        path: 'reports/月报.xlsx',
        rawHref: './reports/%E6%9C%88%E6%8A%A5.xlsx',
      }),
    ).toBe(false)

    expect(
      shouldPreserveFileLinkLabel('docs/', {
        path: 'docs',
        rawHref: './docs/',
      }),
    ).toBe(false)
  })
})

describe('resolveBotGrantedFileRoots & collectReplyFileCandidates (#7893)', () => {
  const HOST_B = 'b'.repeat(32)
  const HOST_C = 'c'.repeat(32)
  const BOT_WS = '/Users/dev/.kettu/bots/bot-1/workspace'
  const PROJECT_A = '/Users/dev/ProjectA'
  const PROJECT_A_EXTRA = '/Users/dev/ProjectA-shared'
  const REPORTS_DIR = '/Users/dev/Reports'
  const NESTED_REPORTS = '/Users/dev/Reports/Q4'

  const localProjects: Pick<Project, 'path' | 'folders' | 'missing' | 'missingFolders'>[] = [
    {
      path: PROJECT_A,
      folders: [PROJECT_A_EXTRA, '/Users/dev/ProjectA-missing'],
      missing: false,
      missingFolders: ['/Users/dev/ProjectA-missing'],
    },
    { path: '/Users/dev/ProjectB', missing: false },
    { path: '/Users/dev/MissingProj', missing: true },
    { path: `kettu-host:${HOST_B}:/srv/RemoteProj`, missing: false },
  ]

  it('resolves Bot project, extra folder, and computer grants on the matching host deepest-first', () => {
    const grants: BotGrant[] = [
      { kind: 'project', hostId: null, path: PROJECT_A, level: 'full' },
      { kind: 'folder', hostId: null, path: REPORTS_DIR, level: 'read' },
      { kind: 'folder', hostId: null, path: NESTED_REPORTS, level: 'write' },
      // Mismatched remote host grant must be ignored on local host.
      { kind: 'folder', hostId: HOST_B, path: '/Users/dev/RemoteOnly', level: 'full' },
      { kind: 'project', hostId: HOST_B, path: '/srv/RemoteProj', level: 'full' },
      // Non-place grants must be ignored.
      { kind: 'ssh', serverId: 'srv-1', level: 'exec' },
      { kind: 'mcp_tool', server: 'kettu', tool: 'list_targets' },
    ]

    const roots = resolveBotGrantedFileRoots({
      sessionHostId: null,
      botHomeHostId: null,
      grants,
      projects: localProjects,
      platform: 'darwin',
    })

    expect(roots).toEqual([PROJECT_A_EXTRA, NESTED_REPORTS, PROJECT_A, REPORTS_DIR])
    expect(roots).not.toContain('/Users/dev/RemoteOnly')
    expect(roots).not.toContain('/srv/RemoteProj')
    expect(roots).not.toContain('/Users/dev/ProjectA-missing')

    // Computer grant on matching host expands all non-missing registered projects on that host only.
    const computerRoots = resolveBotGrantedFileRoots({
      sessionHostId: null,
      botHomeHostId: null,
      grants: [{ kind: 'computer', hostId: null, level: 'commands' }],
      projects: localProjects,
      platform: 'darwin',
    })
    expect(computerRoots).toContain(PROJECT_A)
    expect(computerRoots).toContain(PROJECT_A_EXTRA)
    expect(computerRoots).toContain('/Users/dev/ProjectB')
    expect(computerRoots).not.toContain('/Users/dev/MissingProj')
    expect(computerRoots).not.toContain(`kettu-host:${HOST_B}:/srv/RemoteProj`)
  })

  it('enforces strict hostId matching for remote Bots and cross-host sessions', () => {
    const remoteGrants: BotGrant[] = [
      // On HOST_B, hostId === null refers to HOST_B itself.
      { kind: 'project', hostId: null, path: '/srv/RemoteProj', level: 'full' },
      { kind: 'folder', hostId: null, path: '/srv/Reports', level: 'read' },
      // A grant targeting another paired computer HOST_C must NOT match HOST_B.
      { kind: 'folder', hostId: HOST_C, path: '/srv/OtherHost', level: 'full' },
    ]

    expect(
      resolveBotGrantedFileRoots({
        sessionHostId: HOST_B,
        botHomeHostId: HOST_B,
        grants: remoteGrants,
        projects: localProjects,
        platform: 'linux',
      }),
    ).toEqual([`kettu-host:${HOST_B}:/srv/RemoteProj`, `kettu-host:${HOST_B}:/srv/Reports`])

    // Cross-host session (sessionHostId !== botHomeHostId) returns no Bot-granted roots.
    expect(
      resolveBotGrantedFileRoots({
        sessionHostId: null,
        botHomeHostId: HOST_B,
        grants: remoteGrants,
        projects: localProjects,
        platform: 'darwin',
      }),
    ).toEqual([])
    expect(
      resolveBotGrantedFileRoots({
        sessionHostId: HOST_B,
        botHomeHostId: null,
        grants: [{ kind: 'folder', hostId: HOST_B, path: '/srv/Reports', level: 'read' }],
        projects: localProjects,
        platform: 'linux',
      }),
    ).toEqual([])
  })

  it('rejects unsafe grant paths (root directories, traversal, relative paths, NUL bytes)', () => {
    const badGrants: BotGrant[] = [
      { kind: 'folder', hostId: null, path: '/', level: 'read' },
      { kind: 'folder', hostId: null, path: 'C:\\', level: 'read' },
      { kind: 'folder', hostId: null, path: 'relative/dir', level: 'read' },
      { kind: 'folder', hostId: null, path: '/Users/dev/../etc', level: 'read' },
      { kind: 'folder', hostId: null, path: '/Users/dev/bad\0dir', level: 'read' },
    ]
    expect(
      resolveBotGrantedFileRoots({
        sessionHostId: null,
        botHomeHostId: null,
        grants: badGrants,
        projects: [],
        platform: 'darwin',
      }),
    ).toEqual([])
  })

  it('resolves file:// and absolute links inside Bot grants while blocking outside, relative, traversal, and sibling prefix paths', () => {
    const grantedRoots = [NESTED_REPORTS, PROJECT_A, REPORTS_DIR]
    const collect = (text: string, link = true, roots = grantedRoots) =>
      collectReplyFileCandidates({
        text,
        workspaceRoots: [BOT_WS],
        grantedRoots: roots,
        link,
        platformForRoot: () => 'darwin',
      })

    // file:// URI inside granted project.
    const projUri = collect(`file://${PROJECT_A}/outputs/%E7%BB%93%E6%9E%9C.xlsx`)
    expect(projUri).toHaveLength(1)
    expect(projUri[0]).toMatchObject({
      root: PROJECT_A,
      source: 'bot_grant',
      ref: { path: 'outputs/结果.xlsx', absolute: true, line: null },
    })

    // Absolute path inside granted extra folder (nested deepest root wins).
    const nested = collect(`${NESTED_REPORTS}/汇报.pptx`)
    expect(nested[0]).toMatchObject({
      root: NESTED_REPORTS,
      source: 'bot_grant',
      ref: { path: '汇报.pptx', absolute: true, line: null },
    })

    // Absolute path with line range inside granted project.
    const withLines = collect(`${PROJECT_A}/src/index.ts#L12-L24`)
    expect(withLines[0]).toMatchObject({
      root: PROJECT_A,
      source: 'bot_grant',
      ref: { path: 'src/index.ts', line: 12, endLine: 24, absolute: true },
    })

    // Workspace file still resolves with source: 'workspace'.
    const wsFile = collect(`${BOT_WS}/notes/summary.md`)
    expect(wsFile).toHaveLength(1)
    expect(wsFile[0]).toMatchObject({ root: BOT_WS, source: 'workspace' })

    // Relative links NEVER bind to Bot-granted roots (only workspace root).
    const rel = collect('outputs/结果.xlsx')
    expect(rel).toHaveLength(1)
    expect(rel[0]).toMatchObject({ root: BOT_WS, source: 'workspace' })

    // Blocked paths: outside workspace & grants, sibling prefix, traversal, encoded traversal, remote file URI.
    expect(collect('/tmp/secret.txt')).toEqual([])
    expect(collect('file:///tmp/secret.txt')).toEqual([])
    expect(collect('/Users/dev/Reports-2/secret.txt')).toEqual([])
    expect(collect('file:///Users/dev/Reports-2/secret.txt')).toEqual([])
    expect(collect(`${REPORTS_DIR}/../secret.txt`)).toEqual([])
    expect(collect(`file://${REPORTS_DIR}/../secret.txt`)).toEqual([])
    expect(collect(`file://${REPORTS_DIR}/%2e%2e/secret.txt`)).toEqual([])
    expect(collect('file://evil.example/Users/dev/Reports/a.txt')).toEqual([])

    // Regular (non-Bot) session with no grantedRoots remains strictly restricted to workspace.
    expect(collect(`file://${PROJECT_A}/outputs/结果.xlsx`, true, [])).toEqual([])
    expect(collect(`${REPORTS_DIR}/汇报.pptx`, true, [])).toEqual([])
  })
})

describe('parseOutsideFileRef (#9048)', () => {
  const DEMO = '/Users/alice/projects/demo'
  const mac = (text: string, link = false) => parseOutsideFileRef(text, [DEMO], link, 'darwin')
  const win = (text: string, link = false) => parseOutsideFileRef(text, [WIN_ROOT], link, 'win32')
  const at = (path: string, line: number | null = null, endLine: number | null = null) => ({
    path,
    line,
    endLine,
  })

  it('names outside files in inline code and links, and leaves the project its own', () => {
    expect(mac(`${DEMO}/docs/月度报表.html`)).toBeNull()
    expect(mac('/Users/alice/Downloads/月度报表.html')).toEqual(
      at('/Users/alice/Downloads/月度报表.html'),
    )
    expect(mac('/Users/alice/Downloads/report.html')).toEqual(
      at('/Users/alice/Downloads/report.html'),
    )
    expect(mac('~/Downloads/report.html')).toEqual(at('~/Downloads/report.html'))
    expect(mac('/Users/alice/Downloads/月度报表.html', true)).toEqual(
      at('/Users/alice/Downloads/月度报表.html'),
    )
    expect(mac('file:///Users/alice/Downloads/report.html', true)).toEqual(
      at('/Users/alice/Downloads/report.html'),
    )

    for (const inside of [DEMO, `${DEMO}/`, `${DEMO}/a b.md`, '~/projects/demo/a b.md']) {
      expect(mac(inside)).toBeNull()
      expect(mac(inside, true)).toBeNull()
    }
    // The project's own parser still refuses them all.
    expect(parseReplyFileRef('/Users/alice/Downloads/report.html', DEMO, true, 'darwin')).toBeNull()
  })

  it('reads spaces, parentheses, percent escapes and line suffixes', () => {
    expect(mac('/Users/alice/My Files/报表 (1).html:12')).toEqual(
      at('/Users/alice/My Files/报表 (1).html', 12),
    )
    expect(mac('/Users/alice/My%20Files/%E6%8A%A5%E8%A1%A8.html#L3-L9', true)).toEqual(
      at('/Users/alice/My Files/报表.html', 3, 9),
    )
    expect(mac('file:///Users/alice/a%23b%3F.txt', true)).toEqual(at('/Users/alice/a#b?.txt'))
    expect(mac('/Users/alice/100%.txt')).toEqual(at('/Users/alice/100%.txt'))
    expect(win('D:\\Out put\\报表.xlsx:7')).toEqual(at('D:\\Out put\\报表.xlsx', 7))
    expect(win('file:///D:/Out%20put/a.txt', true)).toEqual(at('D:/Out put/a.txt'))
  })

  it('never names a network share, another host, a device or a climbing path', () => {
    for (const link of [false, true]) {
      for (const text of [
        '\\\\server\\share\\a.txt',
        '//server/share/a.txt',
        '/\\server\\share\\a.txt',
        '\\\\?\\C:\\a.txt',
        '\\\\?\\UNC\\server\\share\\a.txt',
        '\\\\.\\PhysicalDrive0',
        '\\??\\C:\\a.txt',
        '\\Windows\\a.txt',
        'file://server/share/a.txt',
        'file:////server/share/a.txt',
        'file:\\\\server\\share\\a.txt',
        'https://example.com/a.txt',
        '../a.txt',
        'a.txt',
        '~',
        '~bob/a.txt',
      ]) {
        expect(mac(text, link)).toBeNull()
        expect(win(text, link)).toBeNull()
      }
      for (const text of [
        '/net/server/a.txt',
        '/Network/Servers/a.txt',
        '/System/Volumes/Data/net/server/a.txt',
        '/System/Volumes/Data/home/bob/a.txt',
        '/dev/disk0',
        '/dev/fd/3',
        `${DEMO}/../secret.txt`,
        '~/../bob/a.txt',
      ]) {
        expect(mac(text, link)).toBeNull()
      }
      for (const text of [
        'C:\\out\\NUL',
        'C:\\out\\com1.txt',
        'C:\\out\\a.txt:stream',
        'C:\\out\\..\\a.txt',
        'C:\\out\\a.txt.',
        'C:\\',
        '/Users/alice/a.txt',
      ]) {
        expect(win(text, link)).toBeNull()
      }
    }
    // Encoded separators stay the plain characters of a local name.
    expect(mac('file:///%5C%5Cserver/share/a.txt', true)).toEqual(at('/%5C%5Cserver/share/a.txt'))
    expect(mac('/compact')).toBeNull()
  })

  it('takes the rules of a remote session from its host, or its folder until that is known', () => {
    expect(parseOutsideFileRef('/srv/out/a.txt', [REMOTE_MAC_ROOT], false, 'darwin')).toEqual(
      at('/srv/out/a.txt'),
    )
    const remoteWin = `kettu-host:${REMOTE_HOST_ID}:${WIN_ROOT}`
    expect(parseOutsideFileRef('D:\\out\\a.txt', [remoteWin], false)).toEqual(at('D:\\out\\a.txt'))
    expect(parseOutsideFileRef('/srv/out/a.txt', [remoteWin], false)).toBeNull()
  })

  it('checks a plain path the same way for the host', () => {
    expect(isPlainLocalPath('/home/bob/a.txt', 'linux')).toBe(true)
    expect(isPlainLocalPath('/home/bob/a.txt', 'darwin')).toBe(false)
    expect(isPlainLocalPath('/tmp/a\nb', 'linux')).toBe(false)
    expect(isPlainLocalPath('~/a.txt', 'linux')).toBe(false)
  })
})
