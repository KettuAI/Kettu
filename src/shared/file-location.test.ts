import { describe, expect, it } from 'vitest'
import {
  filterProjectPaths,
  projectTurnPaths,
  relativeToRoot,
  resolveFilePath,
} from './file-location'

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

  it('normalizes Windows turn paths with backslashes, drive-letter case, and remote host prefixes', () => {
    const hostA = '0123456789abcdef0123456789abcdef'
    const hostB = 'fedcba9876543210fedcba9876543210'
    const winRoot = 'D:\\repo'

    expect(relativeToRoot('D:\\repo\\.spec\\changes\\example\\spec.md', winRoot)).toBe(
      '.spec/changes/example/spec.md',
    )
    expect(relativeToRoot('d:\\Repo\\src\\a.ts', winRoot)).toBe('src/a.ts')
    expect(relativeToRoot('D:\\repo-other\\src\\a.ts', winRoot)).toBeNull()
    expect(relativeToRoot('C:\\Users\\dev\\notes.md', winRoot)).toBeNull()

    const turned = projectTurnPaths(
      [
        { path: 'D:\\repo\\.spec\\changes\\example\\spec.md', deleted: false },
        { path: 'd:\\repo\\src\\a.ts', deleted: false },
        { path: '/D:/repo/src/b.ts', deleted: false },
        { path: 'src\\relative.ts', deleted: false },
        { path: 'D:\\repo\\src\\removed.ts', deleted: true },
        { path: 'C:\\Users\\dev\\outside.md', deleted: false },
      ],
      winRoot,
    )
    expect([...turned]).toEqual([
      '.spec/changes/example/spec.md',
      'src/a.ts',
      'src/b.ts',
      'src/relative.ts',
    ])

    // Filtered project file list matches normalized Windows turn paths (including case differences).
    const listedFiles = [
      '.spec/changes/example/spec.md',
      'src/A.ts',
      'src/b.ts',
      'src/relative.ts',
      'src/untouched.ts',
    ]
    expect(filterProjectPaths(listedFiles, turned, winRoot)).toEqual([
      '.spec/changes/example/spec.md',
      'src/A.ts',
      'src/b.ts',
      'src/relative.ts',
    ])

    // Remote kettu-host: roots accept both host-qualified and host-unqualified paths on the same host,
    // and reject paths qualified for another host.
    const remoteWinRoot = `kettu-host:${hostA}:D:\\repo`
    const remoteTurned = projectTurnPaths(
      [
        { path: 'D:\\repo\\src\\a.ts' },
        { path: `kettu-host:${hostA}:d:\\repo\\src\\b.ts` },
        { path: `kettu-host:${hostB}:D:\\repo\\src\\other-host.ts` },
      ],
      remoteWinRoot,
    )
    expect([...remoteTurned]).toEqual(['src/a.ts', 'src/b.ts'])
    expect(filterProjectPaths(['src/A.ts', 'src/b.ts'], remoteTurned, remoteWinRoot)).toEqual([
      'src/A.ts',
      'src/b.ts',
    ])

    const remotePosixRoot = `kettu-host:${hostA}:/home/dev/repo`
    expect(relativeToRoot(`kettu-host:${hostA}:/home/dev/repo/src/app.ts`, remotePosixRoot)).toBe(
      'src/app.ts',
    )
    expect(
      relativeToRoot(`kettu-host:${hostB}:/home/dev/repo/src/app.ts`, remotePosixRoot),
    ).toBeNull()
    expect(
      relativeToRoot(`kettu-host:${hostA}:/home/dev/repo/src/app.ts`, '/home/dev/repo'),
    ).toBeNull()

    // POSIX projects preserve case-sensitive matching when filtering file paths.
    expect(
      filterProjectPaths(['src/A.ts', 'src/a.ts'], new Set(['src/a.ts']), '/home/dev/repo'),
    ).toEqual(['src/a.ts'])
  })
})
