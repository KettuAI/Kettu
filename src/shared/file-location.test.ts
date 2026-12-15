import { describe, expect, it } from 'vitest'
import { relativeToRoot, resolveFilePath } from './file-location'

describe('file-location', () => {
  it('normalizes legacy /C:/... and /C%3A/... Windows paths inside and outside a project', () => {
    const root = 'C:\\Users\\Administrator\\repo'

    expect(relativeToRoot('/C:/Users/Administrator/repo/src/index.ts', root)).toBe('src/index.ts')
    expect(relativeToRoot('/c%3A/Users/Administrator/repo/docs/my%20note.md', root)).toBe(
      'docs/my note.md',
    )
    expect(resolveFilePath(root, '/C:/Users/Administrator/repo/src/index.ts')).toEqual({
      absolutePath: 'C:\\Users\\Administrator\\repo\\src\\index.ts',
      relativePath: 'src/index.ts',
    })

    // Outside-project file reported in URL pathname form still resolves to a native Windows path.
    expect(resolveFilePath(root, '/C:/Users/Administrator/.gemini/rules/AGENTS.md')).toEqual({
      absolutePath: 'C:\\Users\\Administrator\\.gemini\\rules\\AGENTS.md',
      relativePath: null,
    })
    expect(resolveFilePath(root, '/c%3A/Users/Administrator/My%20Docs/notes.md')).toEqual({
      absolutePath: 'C:\\Users\\Administrator\\My Docs\\notes.md',
      relativePath: null,
    })
  })

  it('handles remote kettu-host Windows roots while leaving POSIX paths untouched', () => {
    const hostId = '0123456789abcdef0123456789abcdef'
    const remoteWinRoot = `kettu-host:${hostId}:C:\\Work\\app`
    expect(resolveFilePath(remoteWinRoot, '/C:/Work/app/src/main.ts')).toEqual({
      absolutePath: 'C:\\Work\\app\\src\\main.ts',
      relativePath: 'src/main.ts',
    })
    expect(resolveFilePath(remoteWinRoot, '/D:/shared/spec.md')).toEqual({
      absolutePath: 'D:\\shared\\spec.md',
      relativePath: null,
    })

    // POSIX projects never rewrite leading-slash paths.
    const posixRoot = '/Users/dev/repo'
    expect(resolveFilePath(posixRoot, '/Users/dev/repo/src/app.ts')).toEqual({
      absolutePath: '/Users/dev/repo/src/app.ts',
      relativePath: 'src/app.ts',
    })
    expect(resolveFilePath(posixRoot, '/C:/literal/posix/file.md')).toEqual({
      absolutePath: '/C:/literal/posix/file.md',
      relativePath: null,
    })
    const remotePosixRoot = `kettu-host:${hostId}:/home/dev/repo`
    expect(resolveFilePath(remotePosixRoot, '/C:/literal/linux/file.md')).toEqual({
      absolutePath: '/C:/literal/linux/file.md',
      relativePath: null,
    })
  })
})
