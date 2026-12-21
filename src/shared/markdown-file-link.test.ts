import { describe, expect, it } from 'vitest'
import { resolveMarkdownFileLink, selectMarkdownFileTarget } from './markdown-file-link'

const POSIX_CTX = {
  projectPath: '/Users/dev/project',
  currentFilePath: 'docs/guides/intro.md',
}

const WINDOWS_CTX = {
  projectPath: 'C:\\Users\\dev\\project',
  currentFilePath: 'docs/guides/intro.md',
}

describe('resolveMarkdownFileLink (#4927)', () => {
  it('resolves sibling and parent-relative file links with optional line numbers', () => {
    expect(resolveMarkdownFileLink('./setup.md', POSIX_CTX)).toEqual({
      path: 'docs/guides/setup.md',
      candidates: ['docs/guides/setup.md'],
      line: null,
      endLine: null,
      trailingSlash: false,
      absolute: false,
    })

    expect(resolveMarkdownFileLink('../../src/main/index.ts#L42', POSIX_CTX)).toEqual({
      path: 'src/main/index.ts',
      candidates: ['src/main/index.ts'],
      line: 42,
      endLine: null,
      trailingSlash: false,
      absolute: false,
    })

    expect(resolveMarkdownFileLink('../../src/main/index.ts#L10-L24', POSIX_CTX)).toEqual({
      path: 'src/main/index.ts',
      candidates: ['src/main/index.ts'],
      line: 10,
      endLine: 24,
      trailingSlash: false,
      absolute: false,
    })

    expect(resolveMarkdownFileLink('../api.ts:18:4', POSIX_CTX)).toEqual({
      path: 'docs/api.ts',
      candidates: ['docs/api.ts'],
      line: 18,
      endLine: null,
      trailingSlash: false,
      absolute: false,
    })

    expect(resolveMarkdownFileLink('../api.ts:18-30', POSIX_CTX)).toEqual({
      path: 'docs/api.ts',
      candidates: ['docs/api.ts'],
      line: 18,
      endLine: 30,
      trailingSlash: false,
      absolute: false,
    })
  })

  it('strips non-line heading fragments and query parameters on linked files', () => {
    expect(resolveMarkdownFileLink('./architecture.md#data-flow', POSIX_CTX)).toEqual({
      path: 'docs/guides/architecture.md',
      candidates: ['docs/guides/architecture.md'],
      line: null,
      endLine: null,
      trailingSlash: false,
      absolute: false,
    })

    expect(resolveMarkdownFileLink('README.md?plain=1#L5', POSIX_CTX)).toEqual({
      path: 'docs/guides/README.md',
      candidates: ['docs/guides/README.md', 'README.md'],
      line: 5,
      endLine: null,
      trailingSlash: false,
      absolute: false,
    })
  })

  it('provides project-root fallback candidate for bare paths inside nested Markdown docs', () => {
    const resolved = resolveMarkdownFileLink('src/shared/files.ts#L12', POSIX_CTX)
    expect(resolved).toEqual({
      path: 'docs/guides/src/shared/files.ts',
      candidates: ['docs/guides/src/shared/files.ts', 'src/shared/files.ts'],
      line: 12,
      endLine: null,
      trailingSlash: false,
      absolute: false,
    })

    const picked = selectMarkdownFileTarget(resolved!, {
      known: new Set(['src/shared/files.ts']),
    })
    expect(picked).toEqual({
      path: 'src/shared/files.ts',
      kind: 'file',
      line: 12,
      endLine: null,
    })
  })

  it('resolves absolute POSIX, Windows, remote-qualified, and file:// links inside the project', () => {
    expect(resolveMarkdownFileLink('/Users/dev/project/src/app.ts:9', POSIX_CTX)).toEqual({
      path: 'src/app.ts',
      candidates: ['src/app.ts'],
      line: 9,
      endLine: null,
      trailingSlash: false,
      absolute: true,
    })

    expect(
      resolveMarkdownFileLink('file:///Users/dev/project/docs/my%20spec.md#L3', POSIX_CTX),
    ).toEqual({
      path: 'docs/my spec.md',
      candidates: ['docs/my spec.md'],
      line: 3,
      endLine: null,
      trailingSlash: false,
      absolute: true,
    })

    expect(resolveMarkdownFileLink('c:\\users\\dev\\project\\src\\win.ts#L7', WINDOWS_CTX)).toEqual(
      {
        path: 'src/win.ts',
        candidates: ['src/win.ts'],
        line: 7,
        endLine: null,
        trailingSlash: false,
        absolute: true,
      },
    )

    expect(
      resolveMarkdownFileLink('file:///C:/Users/dev/project/src/win.ts#L7-L9', WINDOWS_CTX),
    ).toEqual({
      path: 'src/win.ts',
      candidates: ['src/win.ts'],
      line: 7,
      endLine: 9,
      trailingSlash: false,
      absolute: true,
    })

    expect(
      resolveMarkdownFileLink('/srv/repo/src/index.ts#L20', {
        projectPath: 'kettu-host:0123456789abcdef0123456789abcdef:/srv/repo',
        currentFilePath: 'README.md',
      }),
    ).toEqual({
      path: 'src/index.ts',
      candidates: ['src/index.ts'],
      line: 20,
      endLine: null,
      trailingSlash: false,
      absolute: true,
    })
  })

  it('blocks paths escaping the project root and ignores external URLs or same-doc anchors', () => {
    // Escapes above project root via relative traversal
    expect(resolveMarkdownFileLink('../../../etc/passwd', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('../../../../secret.txt#L1', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('~/Documents/notes.md', POSIX_CTX)).toBeNull()

    // Absolute paths outside project root (including same-prefix sibling folder)
    expect(resolveMarkdownFileLink('/Users/dev/project-other/secret.ts', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('/Users/dev/project/../secret.ts', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('file:///Users/dev/other/a.ts', POSIX_CTX)).toBeNull()
    expect(
      resolveMarkdownFileLink('file://remote-host/Users/dev/project/a.ts', POSIX_CTX),
    ).toBeNull()
    expect(resolveMarkdownFileLink('D:\\other\\a.ts', WINDOWS_CTX)).toBeNull()

    // External URLs, dangerous schemes, and same-document anchors
    expect(resolveMarkdownFileLink('#heading', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('https://github.com/KettuAI/Kettu', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('http://localhost:3000/docs', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('mailto:team@kettu.sh', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('javascript:alert(1)', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('//cdn.example.com/a.js', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('   ', POSIX_CTX)).toBeNull()
  })

  it('recognizes folder links with trailing slash or matching known folders', () => {
    const trailing = resolveMarkdownFileLink('../../src/shared/', POSIX_CTX)
    expect(trailing).toEqual({
      path: 'src/shared',
      candidates: ['src/shared'],
      line: null,
      endLine: null,
      trailingSlash: true,
      absolute: false,
    })
    expect(selectMarkdownFileTarget(trailing!)).toEqual({
      path: 'src/shared',
      kind: 'folder',
      line: null,
      endLine: null,
    })

    // Trailing slash combined with line suffix is invalid
    expect(resolveMarkdownFileLink('../../src/shared/#L10', POSIX_CTX)).toBeNull()

    // Known folder without trailing slash resolves as folder when no line is given
    const bareFolder = resolveMarkdownFileLink('src/shared', POSIX_CTX)
    expect(
      selectMarkdownFileTarget(bareFolder!, {
        knownFolders: new Set(['src/shared']),
      }),
    ).toEqual({
      path: 'src/shared',
      kind: 'folder',
      line: null,
      endLine: null,
    })
  })

  it('decodes percent-encoded reserved characters per segment while preserving fragments (#7323)', () => {
    const docsCtx = {
      projectPath: '/Users/dev/project',
      currentFilePath: 'docs/readme.md',
    }
    const index = {
      known: new Set(['docs/plan#1.txt', 'docs/plan%231.txt', 'docs/only#1.txt', 'docs/Q&A.txt']),
    }

    const encodedHash = resolveMarkdownFileLink('./plan%231.txt', docsCtx)
    expect(encodedHash).toEqual({
      path: 'docs/plan#1.txt',
      candidates: ['docs/plan#1.txt'],
      line: null,
      endLine: null,
      trailingSlash: false,
      absolute: false,
    })
    expect(selectMarkdownFileTarget(encodedHash!, index)).toEqual({
      path: 'docs/plan#1.txt',
      kind: 'file',
      line: null,
      endLine: null,
    })

    // Double-encoded `%2523` decodes once to literal `%23`.
    const doubleEncodedHash = resolveMarkdownFileLink('./plan%25231.txt', docsCtx)
    expect(doubleEncodedHash).toEqual({
      path: 'docs/plan%231.txt',
      candidates: ['docs/plan%231.txt'],
      line: null,
      endLine: null,
      trailingSlash: false,
      absolute: false,
    })
    expect(selectMarkdownFileTarget(doubleEncodedHash!, index)).toEqual({
      path: 'docs/plan%231.txt',
      kind: 'file',
      line: null,
      endLine: null,
    })

    expect(resolveMarkdownFileLink('./only%231.txt', docsCtx)?.path).toBe('docs/only#1.txt')
    expect(resolveMarkdownFileLink('./Q%26A.txt', docsCtx)?.path).toBe('docs/Q&A.txt')
    expect(resolveMarkdownFileLink('./one%20two.txt', docsCtx)?.path).toBe('docs/one two.txt')
    expect(resolveMarkdownFileLink('./what%3F.txt', docsCtx)?.path).toBe('docs/what?.txt')
    expect(resolveMarkdownFileLink('./a%3Db%2Bc.txt', docsCtx)?.path).toBe('docs/a=b+c.txt')
    expect(resolveMarkdownFileLink('%231.txt', docsCtx)).toEqual({
      path: 'docs/#1.txt',
      candidates: ['docs/#1.txt', '#1.txt'],
      line: null,
      endLine: null,
      trailingSlash: false,
      absolute: false,
    })

    // Line-number fragments and queries are split before decoding `%23`.
    expect(resolveMarkdownFileLink('./plan%231.txt#L10', docsCtx)).toEqual({
      path: 'docs/plan#1.txt',
      candidates: ['docs/plan#1.txt'],
      line: 10,
      endLine: null,
      trailingSlash: false,
      absolute: false,
    })
    expect(resolveMarkdownFileLink('./plan%231.txt?raw=1#L10-L24', docsCtx)).toEqual({
      path: 'docs/plan#1.txt',
      candidates: ['docs/plan#1.txt'],
      line: 10,
      endLine: 24,
      trailingSlash: false,
      absolute: false,
    })
    // Encoded `%23L10` inside a filename is not mistaken for a `#L10` line fragment.
    expect(resolveMarkdownFileLink('./plan%23L10.txt', docsCtx)).toEqual({
      path: 'docs/plan#L10.txt',
      candidates: ['docs/plan#L10.txt'],
      line: null,
      endLine: null,
      trailingSlash: false,
      absolute: false,
    })

    // Absolute, Windows, and file:// URIs decode reserved characters once too.
    expect(
      resolveMarkdownFileLink('file:///Users/dev/project/docs/plan%231.txt#L10', docsCtx),
    ).toEqual({
      path: 'docs/plan#1.txt',
      candidates: ['docs/plan#1.txt'],
      line: 10,
      endLine: null,
      trailingSlash: false,
      absolute: true,
    })
    expect(
      resolveMarkdownFileLink('file:///Users/dev/project/docs/plan%25231.txt', docsCtx)?.path,
    ).toBe('docs/plan%231.txt')
    expect(
      resolveMarkdownFileLink('c:\\users\\dev\\project\\docs\\plan%231.txt#L7', WINDOWS_CTX),
    ).toEqual({
      path: 'docs/plan#1.txt',
      candidates: ['docs/plan#1.txt'],
      line: 7,
      endLine: null,
      trailingSlash: false,
      absolute: true,
    })
    expect(
      resolveMarkdownFileLink('file:///C:/Users/dev/project/docs/Q%26A.txt', WINDOWS_CTX)?.path,
    ).toBe('docs/Q&A.txt')
  })

  it('preserves percent-encoded leading and trailing spaces while trimming raw outer whitespace (#7327)', () => {
    const docsCtx = {
      projectPath: '/Users/dev/project',
      currentFilePath: 'docs/readme.md',
    }
    const index = {
      known: new Set(['docs/ note.txt', 'docs/note.txt', 'docs/note.txt ']),
    }

    const bareLeading = resolveMarkdownFileLink('%20note.txt', docsCtx)
    const explicitLeading = resolveMarkdownFileLink('./%20note.txt', docsCtx)
    expect(bareLeading).toEqual({
      path: 'docs/ note.txt',
      candidates: ['docs/ note.txt', ' note.txt'],
      line: null,
      endLine: null,
      trailingSlash: false,
      absolute: false,
    })
    expect(explicitLeading).toEqual({
      path: 'docs/ note.txt',
      candidates: ['docs/ note.txt'],
      line: null,
      endLine: null,
      trailingSlash: false,
      absolute: false,
    })
    expect(selectMarkdownFileTarget(bareLeading!, index)).toEqual({
      path: 'docs/ note.txt',
      kind: 'file',
      line: null,
      endLine: null,
    })
    expect(selectMarkdownFileTarget(explicitLeading!, index)).toEqual({
      path: 'docs/ note.txt',
      kind: 'file',
      line: null,
      endLine: null,
    })

    // Raw unencoded surrounding whitespace is trimmed, while encoded `%20` survives.
    expect(resolveMarkdownFileLink('  %20note.txt  ', docsCtx)?.path).toBe('docs/ note.txt')
    expect(resolveMarkdownFileLink('  ./%20note.txt  ', docsCtx)?.path).toBe('docs/ note.txt')

    // Trailing encoded `%20` spaces survive both bare and explicit relative forms, with or without fragments.
    const trailingBare = resolveMarkdownFileLink('note.txt%20', docsCtx)
    expect(trailingBare).toEqual({
      path: 'docs/note.txt ',
      candidates: ['docs/note.txt ', 'note.txt '],
      line: null,
      endLine: null,
      trailingSlash: false,
      absolute: false,
    })
    expect(selectMarkdownFileTarget(trailingBare!, index)).toEqual({
      path: 'docs/note.txt ',
      kind: 'file',
      line: null,
      endLine: null,
    })
    expect(resolveMarkdownFileLink('./note.txt%20   ', docsCtx)?.path).toBe('docs/note.txt ')
    expect(resolveMarkdownFileLink('./note.txt%20#L10', docsCtx)).toEqual({
      path: 'docs/note.txt ',
      candidates: ['docs/note.txt '],
      line: 10,
      endLine: null,
      trailingSlash: false,
      absolute: false,
    })
    expect(resolveMarkdownFileLink('./%20dir/%20note.txt%20', docsCtx)?.path).toBe(
      'docs/ dir/ note.txt ',
    )

    // file:// URIs also preserve encoded leading and trailing spaces.
    expect(
      resolveMarkdownFileLink('file:///Users/dev/project/docs/%20note.txt', docsCtx)?.path,
    ).toBe('docs/ note.txt')
    expect(
      resolveMarkdownFileLink('file:///Users/dev/project/docs/note.txt%20', docsCtx)?.path,
    ).toBe('docs/note.txt ')

    // Query-only and raw whitespace inputs remain rejected.
    expect(resolveMarkdownFileLink('?raw=1', docsCtx)).toBeNull()
    expect(resolveMarkdownFileLink('   ?raw=1#L5   ', docsCtx)).toBeNull()
  })

  it('handles malformed percent sequences safely and blocks encoded traversal or separator smuggling', () => {
    // Malformed percent sequences in relative filenames do not throw and keep literal `%` intact.
    expect(resolveMarkdownFileLink('./bad%ZZ.txt', POSIX_CTX)).toEqual({
      path: 'docs/guides/bad%ZZ.txt',
      candidates: ['docs/guides/bad%ZZ.txt'],
      line: null,
      endLine: null,
      trailingSlash: false,
      absolute: false,
    })
    expect(resolveMarkdownFileLink('./100%_report.md', POSIX_CTX)?.path).toBe(
      'docs/guides/100%_report.md',
    )
    expect(resolveMarkdownFileLink('./100%%231.txt', POSIX_CTX)?.path).toBe(
      'docs/guides/100%#1.txt',
    )
    expect(resolveMarkdownFileLink('./dir%ZZ/plan%231.txt', POSIX_CTX)?.path).toBe(
      'docs/guides/dir%ZZ/plan#1.txt',
    )

    // Strict file:// URI decoding rejects malformed percent sequences.
    expect(
      resolveMarkdownFileLink('file:///Users/dev/project/docs/bad%ZZ.txt', POSIX_CTX),
    ).toBeNull()

    // Encoded dot-dot traversal, encoded path separators, NUL bytes, and home/drive escapes stay blocked.
    expect(resolveMarkdownFileLink('%2e%2e/%2e%2e/%2e%2e/etc/passwd', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('./%2e%2e/%2e%2e/%2e%2e/etc/passwd', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('..%2f..%2f..%2fetc%2fpasswd', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('..%5c..%5c..%5csecret.txt', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('./..%2f..%2f..%2fetc%2fpasswd%ZZ', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('./a%2Fb.txt', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('./a%5Cb.txt', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('./bad%00.txt', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('./bad\0.txt', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('%2Fetc/passwd', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('%7E/Documents/notes.md', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('D%3A/other/a.ts', WINDOWS_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('/Users/dev/project/%2e%2e/secret.txt', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('/Users/dev/project/..%2fsecret.txt', POSIX_CTX)).toBeNull()
    expect(
      resolveMarkdownFileLink('file:///Users/dev/project/%2e%2e/secret.txt', POSIX_CTX),
    ).toBeNull()
    expect(
      resolveMarkdownFileLink('file:///Users/dev/project/docs/a%2Fb.txt', POSIX_CTX),
    ).toBeNull()
    expect(
      resolveMarkdownFileLink('file:///Users/dev/project/docs/bad%00.txt', POSIX_CTX),
    ).toBeNull()
    expect(resolveMarkdownFileLink('/\\host/share/secret.txt', POSIX_CTX)).toBeNull()
    expect(resolveMarkdownFileLink('\\/host/share/secret.txt', POSIX_CTX)).toBeNull()
  })

  it('matches bare relative Markdown links case-insensitively in the document directory on Windows before falling back to root (#7324)', () => {
    const winDocsCtx = {
      projectPath: 'C:\\Users\\dev\\project',
      currentFilePath: 'docs/readme.md',
    }
    const index = {
      known: new Set(['docs/readme.md', 'docs/Guide.txt', 'guide.txt']),
    }

    // Bare relative link, explicit ./ link, and exact-case link all resolve to docs/Guide.txt.
    const bare = resolveMarkdownFileLink('guide.txt', winDocsCtx)!
    const explicit = resolveMarkdownFileLink('./guide.txt', winDocsCtx)!
    const exactCase = resolveMarkdownFileLink('Guide.txt', winDocsCtx)!
    expect(bare.candidates).toEqual(['docs/guide.txt', 'guide.txt'])
    expect(selectMarkdownFileTarget(bare, index)).toEqual({
      path: 'docs/Guide.txt',
      kind: 'file',
      line: null,
      endLine: null,
    })
    expect(selectMarkdownFileTarget(explicit, index)).toEqual({
      path: 'docs/Guide.txt',
      kind: 'file',
      line: null,
      endLine: null,
    })
    expect(selectMarkdownFileTarget(exactCase, index)).toEqual({
      path: 'docs/Guide.txt',
      kind: 'file',
      line: null,
      endLine: null,
    })

    // Line ranges and backslash-separated bare paths also prefer the document directory on Windows.
    const backslashLink = resolveMarkdownFileLink('sub\\guide.txt#L12-L20', {
      projectPath: 'kettu-host:0123456789abcdef0123456789abcdef:C:\\Users\\dev\\project',
      currentFilePath: 'docs\\readme.md',
    })!
    expect(
      selectMarkdownFileTarget(backslashLink, {
        known: new Set(['docs/Sub/Guide.txt', 'sub/guide.txt']),
      }),
    ).toEqual({
      path: 'docs/Sub/Guide.txt',
      kind: 'file',
      line: 12,
      endLine: 20,
    })

    // UNC Windows root and explicit platform override work identically, including ignored/open/folderReads/folders.
    const uncBare = resolveMarkdownFileLink('guide.txt', {
      projectPath: '\\\\server\\share\\project',
      currentFilePath: 'docs/readme.md',
    })!
    expect(
      selectMarkdownFileTarget(uncBare, {
        ignored: ['docs/Guide.txt'],
        known: new Set(['guide.txt']),
      }),
    ).toEqual({
      path: 'docs/Guide.txt',
      kind: 'file',
      line: null,
      endLine: null,
    })

    expect(
      selectMarkdownFileTarget(
        { ...bare },
        {
          known: new Set(['guide.txt']),
          folderReads: {
            Docs: { status: 'read', files: ['Docs/Guide.txt'], folders: [] },
          },
          platform: 'win32',
        },
      ),
    ).toEqual({
      path: 'Docs/Guide.txt',
      kind: 'file',
      line: null,
      endLine: null,
    })

    const bareFolder = resolveMarkdownFileLink('sub', winDocsCtx)!
    expect(
      selectMarkdownFileTarget(bareFolder, {
        knownFolders: new Set(['docs/Sub', 'sub']),
      }),
    ).toEqual({
      path: 'docs/Sub',
      kind: 'folder',
      line: null,
      endLine: null,
    })

    // Falls back to root when the document directory genuinely has no match in any case.
    expect(
      selectMarkdownFileTarget(bare, {
        known: new Set(['docs/readme.md', 'Guide.txt']),
      }),
    ).toEqual({
      path: 'Guide.txt',
      kind: 'file',
      line: null,
      endLine: null,
    })

    // macOS also matches case-insensitively and handles NFC/NFD normalization, while preferring exact matches.
    const posixDocsCtx = {
      projectPath: '/Users/dev/project',
      currentFilePath: 'docs/readme.md',
    }
    const macBare = resolveMarkdownFileLink('guide.txt', posixDocsCtx)!
    expect(
      selectMarkdownFileTarget(macBare, {
        known: new Set(['docs/Guide.txt', 'guide.txt']),
        platform: 'darwin',
      }),
    ).toEqual({
      path: 'docs/Guide.txt',
      kind: 'file',
      line: null,
      endLine: null,
    })
    expect(
      selectMarkdownFileTarget(macBare, {
        known: new Set(['docs/guide.txt', 'docs/Guide.txt']),
        openPaths: new Set(['docs/Guide.txt']),
        platform: 'darwin',
      }),
    ).toEqual({
      path: 'docs/guide.txt',
      kind: 'file',
      line: null,
      endLine: null,
    })
    const nfcLink = resolveMarkdownFileLink('caf\u00e9.txt', posixDocsCtx)!
    expect(
      selectMarkdownFileTarget(nfcLink, {
        known: new Set(['docs/cafe\u0301.txt', 'caf\u00e9.txt']),
        normalizedKnown: new Map([['docs/caf\u00e9.txt', 'docs/cafe\u0301.txt']]),
        platform: 'darwin',
      }),
    ).toEqual({
      path: 'docs/cafe\u0301.txt',
      kind: 'file',
      line: null,
      endLine: null,
    })

    // Linux stays strictly case-sensitive and falls back to exact root match when doc-dir differs in case.
    expect(
      selectMarkdownFileTarget(macBare, {
        known: new Set(['docs/Guide.txt', 'guide.txt']),
        platform: 'linux',
      }),
    ).toEqual({
      path: 'guide.txt',
      kind: 'file',
      line: null,
      endLine: null,
    })
  })
})
