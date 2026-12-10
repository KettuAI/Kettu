import { describe, expect, it } from 'vitest'
import {
  buildNfcPathMap,
  classifyReplyProjectRef,
  isBareFileWithLine,
  parseReplyFileRef,
  safeDecodePercent,
  type ReplyProjectIndex,
} from './reply-file-link'

const MAC_ROOT = '/Users/dev/project'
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
})
