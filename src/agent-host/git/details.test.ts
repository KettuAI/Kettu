import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DIFF_SIDE_LIMIT, readCommitDetails, readFileDiff } from './details'
import { CommandError, createExec, type Exec } from './exec'
import { createGitService } from './service'

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test Author',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  LC_ALL: 'C',
}

function gitSync(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim()
}

interface RepoFixture {
  root: string
  repo: string
  exec: Exec
  cleanup(): Promise<void>
}

async function writeRepoFiles(repo: string, files: Record<string, string | Buffer>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repo, ...rel.split('/'))
    await mkdir(path.dirname(full), { recursive: true })
    await writeFile(full, content)
  }
}

async function createRepoFixture(
  initialFiles: Record<string, string | Buffer>,
): Promise<RepoFixture> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-details-')))
  const repo = path.join(root, 'repo')

  gitSync(root, 'init', '-q', '-b', 'main', repo)
  gitSync(repo, 'config', 'core.autocrlf', 'false')
  await writeRepoFiles(repo, initialFiles)
  gitSync(repo, 'add', '-A')
  gitSync(repo, 'commit', '-q', '-m', 'Initial commit')

  const runner = createExec(() => ENV)

  return {
    root,
    repo,
    exec: runner.exec,
    async cleanup() {
      await runner.killAll()
      await rm(root, { recursive: true, force: true })
    },
  }
}

describe('readFileDiff non-blob object handling (#7532)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('treats the parent tree side as absent when a directory is replaced by a same-name file in a commit', async () => {
    const fixture = await createRepoFixture({
      'folder/local': 'initial',
    })
    cleanups.push(() => fixture.cleanup())

    await rm(path.join(fixture.repo, 'folder'), { recursive: true, force: true })
    await writeRepoFiles(fixture.repo, { folder: 'new file' })
    gitSync(fixture.repo, 'add', '-A')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Replace folder with file')
    const commitOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    const details = await readCommitDetails(fixture.exec, fixture.repo, commitOid)
    expect(details.files.map((file) => ({ path: file.path, status: file.status }))).toEqual([
      { path: 'folder', status: 'added' },
      { path: 'folder/local', status: 'deleted' },
    ])

    const addedFileDiff = await readFileDiff(
      fixture.exec,
      fixture.repo,
      'folder',
      null,
      commitOid,
      false,
    )
    expect(addedFileDiff).toEqual({
      path: 'folder',
      oldText: null,
      newText: 'new file',
      binary: false,
      tooLarge: false,
    })

    const deletedChildDiff = await readFileDiff(
      fixture.exec,
      fixture.repo,
      'folder/local',
      null,
      commitOid,
      false,
    )
    expect(deletedChildDiff).toEqual({
      path: 'folder/local',
      oldText: 'initial',
      newText: null,
      binary: false,
      tooLarge: false,
    })

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())
    expect(await service.fileDiff(fixture.repo, 'folder', null, commitOid)).toEqual(addedFileDiff)
  })

  it('treats the new tree side as absent when a file is replaced by a same-name directory in a commit', async () => {
    const fixture = await createRepoFixture({
      folder: 'old file',
    })
    cleanups.push(() => fixture.cleanup())

    await rm(path.join(fixture.repo, 'folder'), { force: true })
    await writeRepoFiles(fixture.repo, { 'folder/local': 'nested file' })
    gitSync(fixture.repo, 'add', '-A')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Replace file with folder')
    const commitOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    const details = await readCommitDetails(fixture.exec, fixture.repo, commitOid)
    expect(details.files.map((file) => ({ path: file.path, status: file.status }))).toEqual([
      { path: 'folder', status: 'deleted' },
      { path: 'folder/local', status: 'added' },
    ])

    expect(
      await readFileDiff(fixture.exec, fixture.repo, 'folder', null, commitOid, false),
    ).toEqual({
      path: 'folder',
      oldText: 'old file',
      newText: null,
      binary: false,
      tooLarge: false,
    })

    expect(
      await readFileDiff(fixture.exec, fixture.repo, 'folder/local', null, commitOid, false),
    ).toEqual({
      path: 'folder/local',
      oldText: null,
      newText: 'nested file',
      binary: false,
      tooLarge: false,
    })
  })

  it('handles nested directory-to-file and file-to-directory replacements', async () => {
    const fixture = await createRepoFixture({
      'a/b/c.txt': 'deep',
    })
    cleanups.push(() => fixture.cleanup())

    await rm(path.join(fixture.repo, 'a', 'b'), { recursive: true, force: true })
    await writeRepoFiles(fixture.repo, { 'a/b': 'now a file' })
    gitSync(fixture.repo, 'add', '-A')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Replace nested directory with file')
    const dirToFileOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    expect(
      await readFileDiff(fixture.exec, fixture.repo, 'a/b', null, dirToFileOid, false),
    ).toEqual({
      path: 'a/b',
      oldText: null,
      newText: 'now a file',
      binary: false,
      tooLarge: false,
    })

    await rm(path.join(fixture.repo, 'a', 'b'), { force: true })
    await writeRepoFiles(fixture.repo, { 'a/b/d.txt': 'nested again' })
    gitSync(fixture.repo, 'add', '-A')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Replace nested file with directory')
    const fileToDirOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    expect(
      await readFileDiff(fixture.exec, fixture.repo, 'a/b', null, fileToDirOid, false),
    ).toEqual({
      path: 'a/b',
      oldText: 'now a file',
      newText: null,
      binary: false,
      tooLarge: false,
    })
  })

  it('treats HEAD tree objects as absent for unstaged and staged working-tree diffs', async () => {
    const fixture = await createRepoFixture({
      'folder/local': 'initial',
    })
    cleanups.push(() => fixture.cleanup())

    // Unstaged replacement of directory `folder` with regular file `folder`.
    await rm(path.join(fixture.repo, 'folder'), { recursive: true, force: true })
    await writeRepoFiles(fixture.repo, { folder: 'new file' })

    expect(await readFileDiff(fixture.exec, fixture.repo, 'folder', null, null, false)).toEqual({
      path: 'folder',
      oldText: null,
      newText: 'new file',
      binary: false,
      tooLarge: false,
    })
    expect(
      await readFileDiff(fixture.exec, fixture.repo, 'folder/local', null, null, false),
    ).toEqual({
      path: 'folder/local',
      oldText: 'initial',
      newText: null,
      binary: false,
      tooLarge: false,
    })

    // Staged replacement of directory `folder` with regular file `folder`.
    gitSync(fixture.repo, 'add', '-A')
    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())
    expect(await service.fileDiff(fixture.repo, 'folder', null, null)).toEqual({
      path: 'folder',
      oldText: null,
      newText: 'new file',
      binary: false,
      tooLarge: false,
    })

    // Commit so HEAD now has regular file `folder`, then replace it in working tree with a directory.
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Commit file folder')
    await rm(path.join(fixture.repo, 'folder'), { force: true })
    await writeRepoFiles(fixture.repo, { 'folder/local': 'nested' })

    expect(await readFileDiff(fixture.exec, fixture.repo, 'folder', null, null, false)).toEqual({
      path: 'folder',
      oldText: 'new file',
      newText: null,
      binary: false,
      tooLarge: false,
    })
    expect(
      await readFileDiff(fixture.exec, fixture.repo, 'folder/local', null, null, false),
    ).toEqual({
      path: 'folder/local',
      oldText: null,
      newText: 'nested',
      binary: false,
      tooLarge: false,
    })
  })

  it('treats commit gitlink entries as absent in both commit and working-tree diffs', async () => {
    const fixture = await createRepoFixture({
      'base.txt': 'base',
    })
    cleanups.push(() => fixture.cleanup())

    const baseCommit = gitSync(fixture.repo, 'rev-parse', 'HEAD')
    // Add a gitlink pointing to a commit object present in this repo's object database, plus one
    // pointing to an uncloned external commit OID absent from the local object database.
    gitSync(fixture.repo, 'update-index', '--add', '--cacheinfo', `160000,${baseCommit},submod`)
    gitSync(
      fixture.repo,
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${'1'.repeat(40)},external-submod`,
    )
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Add gitlinks')

    // Working-tree diff: replacing gitlinks with regular files must not leak raw commit metadata.
    await writeRepoFiles(fixture.repo, {
      submod: 'plain file',
      'external-submod': 'external file',
    })
    expect(await readFileDiff(fixture.exec, fixture.repo, 'submod', null, null, false)).toEqual({
      path: 'submod',
      oldText: null,
      newText: 'plain file',
      binary: false,
      tooLarge: false,
    })
    expect(
      await readFileDiff(fixture.exec, fixture.repo, 'external-submod', null, null, false),
    ).toEqual({
      path: 'external-submod',
      oldText: null,
      newText: 'external file',
      binary: false,
      tooLarge: false,
    })

    // Commit diff: gitlink replaced by regular file.
    gitSync(fixture.repo, 'rm', '-q', '--cached', 'submod')
    gitSync(fixture.repo, 'add', 'submod')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Replace gitlink with file')
    const gitlinkToFileOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    expect(
      await readFileDiff(fixture.exec, fixture.repo, 'submod', null, gitlinkToFileOid, false),
    ).toEqual({
      path: 'submod',
      oldText: null,
      newText: 'plain file',
      binary: false,
      tooLarge: false,
    })

    // Reverse commit diff: regular file replaced by gitlink.
    gitSync(fixture.repo, 'rm', '-q', '-f', 'submod')
    gitSync(fixture.repo, 'update-index', '--add', '--cacheinfo', `160000,${baseCommit},submod`)
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Replace file with gitlink')
    const fileToGitlinkOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    expect(
      await readFileDiff(fixture.exec, fixture.repo, 'submod', null, fileToGitlinkOid, false),
    ).toEqual({
      path: 'submod',
      oldText: 'plain file',
      newText: null,
      binary: false,
      tooLarge: false,
    })
  })

  it('preserves normal modifications, additions, deletions, empty files, binaries, symlinks, and exec errors', async () => {
    const fixture = await createRepoFixture({
      'keep.txt': 'v1\n',
      'remove.txt': 'doomed\n',
      'empty.txt': '',
      'bin.dat': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
    })
    cleanups.push(() => fixture.cleanup())

    const rootCommit = gitSync(fixture.repo, 'rev-parse', 'HEAD')
    expect(
      await readFileDiff(fixture.exec, fixture.repo, 'keep.txt', null, rootCommit, false),
    ).toEqual({
      path: 'keep.txt',
      oldText: null,
      newText: 'v1\n',
      binary: false,
      tooLarge: false,
    })
    expect(
      await readFileDiff(fixture.exec, fixture.repo, 'empty.txt', null, rootCommit, false),
    ).toEqual({
      path: 'empty.txt',
      oldText: null,
      newText: '',
      binary: false,
      tooLarge: false,
    })
    expect(
      await readFileDiff(fixture.exec, fixture.repo, 'bin.dat', null, rootCommit, false),
    ).toEqual({
      path: 'bin.dat',
      oldText: null,
      newText: null,
      binary: true,
      tooLarge: false,
    })

    // Create a symlink entry directly in the index so this test does not need OS symlink privileges.
    const linkBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: fixture.repo,
      env: ENV,
      input: 'keep.txt',
      encoding: 'utf8',
    }).trim()

    await writeRepoFiles(fixture.repo, {
      'keep.txt': 'v2\n',
      'added.txt': 'fresh\n',
    })
    await rm(path.join(fixture.repo, 'remove.txt'), { force: true })
    gitSync(fixture.repo, 'add', '-A')
    gitSync(fixture.repo, 'update-index', '--add', '--cacheinfo', `120000,${linkBlob},link.txt`)
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Modify, add, delete, and add symlink')
    const secondCommit = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    expect(
      await readFileDiff(fixture.exec, fixture.repo, 'keep.txt', null, secondCommit, false),
    ).toEqual({
      path: 'keep.txt',
      oldText: 'v1\n',
      newText: 'v2\n',
      binary: false,
      tooLarge: false,
    })
    expect(
      await readFileDiff(fixture.exec, fixture.repo, 'added.txt', null, secondCommit, false),
    ).toEqual({
      path: 'added.txt',
      oldText: null,
      newText: 'fresh\n',
      binary: false,
      tooLarge: false,
    })
    expect(
      await readFileDiff(fixture.exec, fixture.repo, 'remove.txt', null, secondCommit, false),
    ).toEqual({
      path: 'remove.txt',
      oldText: 'doomed\n',
      newText: null,
      binary: false,
      tooLarge: false,
    })
    expect(
      await readFileDiff(fixture.exec, fixture.repo, 'link.txt', null, secondCommit, false),
    ).toEqual({
      path: 'link.txt',
      oldText: null,
      newText: 'keep.txt',
      binary: false,
      tooLarge: false,
    })

    // Real process execution failures (such as timeout) must still reject instead of returning null.
    const failingExec: Exec = async () => ({
      code: null,
      stdout: '',
      stderr: '',
      failure: 'timeout',
      message: 'timed out after 10000 ms',
    })
    await expect(
      readFileDiff(failingExec, fixture.repo, 'keep.txt', null, secondCommit, false),
    ).rejects.toBeInstanceOf(CommandError)

    // Non-blob objects must short-circuit at `-t` without invoking `-s` or marking `tooLarge`,
    // while blobs exceeding `DIFF_SIDE_LIMIT` still report `tooLarge: true` without reading content.
    const mockCalls: string[][] = []
    const mockExec: Exec = async (_file, args) => {
      mockCalls.push([...args])
      if (args[0] === 'cat-file' && args[1] === '-t') {
        const isParent = args[2]?.startsWith(`${secondCommit}^:`)
        return {
          code: 0,
          stdout: isParent ? 'tree\n' : 'blob\n',
          stderr: '',
          failure: null,
          message: '',
        }
      }
      if (args[0] === 'cat-file' && args[1] === '-s') {
        return {
          code: 0,
          stdout: `${DIFF_SIDE_LIMIT + 1}\n`,
          stderr: '',
          failure: null,
          message: '',
        }
      }
      throw new Error(`Unexpected git args: ${args.join(' ')}`)
    }
    expect(await readFileDiff(mockExec, fixture.repo, 'big', null, secondCommit, false)).toEqual({
      path: 'big',
      oldText: null,
      newText: null,
      binary: false,
      tooLarge: true,
    })
    expect(mockCalls).toEqual([
      ['cat-file', '-t', `${secondCommit}^:big`],
      ['cat-file', '-t', `${secondCommit}:big`],
      ['cat-file', '-s', `${secondCommit}:big`],
    ])
  })
})
