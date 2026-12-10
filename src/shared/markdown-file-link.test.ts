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
})
