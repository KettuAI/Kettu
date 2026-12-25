import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parsePatchFiles } from '@pierre/diffs'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DIFF_IMAGE_LIMIT,
  DIFF_PATCH_MAX_BYTES,
  DIFF_PATCH_MAX_LINE_CHARS,
  DIFF_SIDE_LIMIT,
  readCommitDetails,
  readDiffImages,
  readFileDiff as readShownDiff,
  sha256Hex,
} from './details'
import { encodeAs } from '../testing/encode'
import { CommandError, createExec, type Exec } from './exec'
import { createGitService } from './service'

/** The diff without how it was decoded or raw side versions, which have tests of their own. */
async function readFileDiff(...args: Parameters<typeof readShownDiff>) {
  const { encoding, ...diff } = await readShownDiff(...args)
  expect(encoding).toBeDefined()
  delete diff.oldVersion
  delete diff.newVersion
  return diff
}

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
    expect(await service.fileDiff(fixture.repo, 'folder', null, commitOid)).toMatchObject(
      addedFileDiff,
    )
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
    expect(await service.fileDiff(fixture.repo, 'folder', null, null)).toMatchObject({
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

function makeLargeLines(lineCount: number, prefix = 'line'): string[] {
  const pad = 'x'.repeat(56)
  return Array.from({ length: lineCount }, (_, index) => `${prefix}_${index + 1}_${pad}`)
}

describe('readFileDiff bounded patch fallback for >1 MB files (#4067)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('returns tooLarge with a valid bounded patch for a 1-line edit in a >1 MB tracked file (working tree and commit)', async () => {
    const lines = makeLargeLines(18_000)
    const original = `${lines.join('\n')}\n`
    expect(Buffer.byteLength(original, 'utf8')).toBeGreaterThan(DIFF_SIDE_LIMIT)

    const fixture = await createRepoFixture({
      'big/data [1].txt': original,
    })
    cleanups.push(() => fixture.cleanup())

    const updatedLines = [...lines]
    updatedLines[14_999] = 'line_15000_UPDATED_SINGLE_LINE'
    const updated = `${updatedLines.join('\n')}\n`
    await writeRepoFiles(fixture.repo, { 'big/data [1].txt': updated })

    // Unstaged working-tree edit.
    const unstaged = await readFileDiff(
      fixture.exec,
      fixture.repo,
      'big/data [1].txt',
      null,
      null,
      false,
    )
    expect(unstaged.tooLarge).toBe(true)
    expect(unstaged.binary).toBe(false)
    expect(unstaged.oldText).toBeNull()
    expect(unstaged.newText).toBeNull()
    expect(unstaged.tooLargeReason).toBeUndefined()
    expect(unstaged.patch).toBeDefined()
    expect(unstaged.patch).toContain('@@ -14997,7 +14997,7 @@')
    expect(unstaged.patch).toContain('-line_15000_')
    expect(unstaged.patch).toContain('+line_15000_UPDATED_SINGLE_LINE')

    const parsed = parsePatchFiles(unstaged.patch!, { throwOnError: true })
    expect(parsed[0]?.files[0]?.hunks).toHaveLength(1)
    expect(parsed[0]?.files[0]?.hunks[0]?.additionStart).toBe(14_997)
    expect(parsed[0]?.files[0]?.hunks[0]?.deletionStart).toBe(14_997)

    // Staged working-tree edit.
    gitSync(fixture.repo, '--literal-pathspecs', 'add', '--', 'big/data [1].txt')
    const staged = await readFileDiff(
      fixture.exec,
      fixture.repo,
      'big/data [1].txt',
      null,
      null,
      false,
    )
    expect(staged.tooLarge).toBe(true)
    expect(staged.patch).toBe(unstaged.patch)

    // Commit diff.
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Edit 1 line in large file')
    const commitOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')
    const commitDiff = await readFileDiff(
      fixture.exec,
      fixture.repo,
      'big/data [1].txt',
      null,
      commitOid,
      false,
    )
    expect(commitDiff.tooLarge).toBe(true)
    expect(commitDiff.binary).toBe(false)
    expect(commitDiff.patch).toContain('+line_15000_UPDATED_SINGLE_LINE')
    expect(
      parsePatchFiles(commitDiff.patch!, { throwOnError: true })[0]?.files[0]?.hunks,
    ).toHaveLength(1)
  })

  it('returns a bounded patch for a renamed >1 MB tracked file with a small edit', async () => {
    const lines = makeLargeLines(18_000)
    const original = `${lines.join('\n')}\n`
    const fixture = await createRepoFixture({
      'old name.txt': original,
    })
    cleanups.push(() => fixture.cleanup())

    gitSync(fixture.repo, 'mv', 'old name.txt', 'new name.txt')
    const updatedLines = [...lines]
    updatedLines[9_999] = 'line_10000_RENAMED_AND_EDITED'
    await writeRepoFiles(fixture.repo, { 'new name.txt': `${updatedLines.join('\n')}\n` })

    const diff = await readFileDiff(
      fixture.exec,
      fixture.repo,
      'new name.txt',
      'old name.txt',
      null,
      false,
    )
    expect(diff.tooLarge).toBe(true)
    expect(diff.binary).toBe(false)
    expect(diff.patch).toBeDefined()
    expect(diff.patch).toContain('+line_10000_RENAMED_AND_EDITED')
    const parsed = parsePatchFiles(diff.patch!, { throwOnError: true })
    expect(parsed[0]?.files[0]?.hunks[0]?.additionStart).toBe(9_997)
  })

  it('omits patch and marks diff-too-large when a >1 MB file diff exceeds 256 KB', async () => {
    const lines = makeLargeLines(18_000)
    const original = `${lines.join('\n')}\n`
    const fixture = await createRepoFixture({
      'massive-change.txt': original,
    })
    cleanups.push(() => fixture.cleanup())

    const updatedLines = lines.map((line, index) =>
      index < 5_000 ? `changed_${index + 1}_${'y'.repeat(56)}` : line,
    )
    const updated = `${updatedLines.join('\n')}\n`
    expect(Buffer.byteLength(updated, 'utf8')).toBeGreaterThan(DIFF_SIDE_LIMIT)
    expect(5_000 * 64).toBeGreaterThan(DIFF_PATCH_MAX_BYTES)
    await writeRepoFiles(fixture.repo, { 'massive-change.txt': updated })

    const diff = await readFileDiff(
      fixture.exec,
      fixture.repo,
      'massive-change.txt',
      null,
      null,
      false,
    )
    expect(diff).toEqual({
      path: 'massive-change.txt',
      oldText: null,
      newText: null,
      binary: false,
      tooLarge: true,
      tooLargeReason: 'diff-too-large',
    })
  })

  it('omits patch and marks long-lines for minified >1 MB files and >4000-char hunk lines', async () => {
    const singleLine = `${'a'.repeat(DIFF_SIDE_LIMIT + 10_000)}\n`
    const multiLines = makeLargeLines(18_000)
    multiLines[500] = 'm'.repeat(DIFF_PATCH_MAX_LINE_CHARS + 500)

    const fixture = await createRepoFixture({
      'bundle.min.js': singleLine,
      'mixed.js': `${multiLines.join('\n')}\n`,
    })
    cleanups.push(() => fixture.cleanup())

    // Single-line >1 MB minified edit hits maxBuffer while buffering the giant line.
    await writeRepoFiles(fixture.repo, {
      'bundle.min.js': `b${singleLine.slice(1)}`,
    })
    const minifiedDiff = await readFileDiff(
      fixture.exec,
      fixture.repo,
      'bundle.min.js',
      null,
      null,
      false,
    )
    expect(minifiedDiff).toEqual({
      path: 'bundle.min.js',
      oldText: null,
      newText: null,
      binary: false,
      tooLarge: true,
      tooLargeReason: 'long-lines',
    })

    // Small-byte patch containing a >4000-char hunk line is also rejected as long-lines.
    const editedMulti = [...multiLines]
    editedMulti[500] = `z${multiLines[500]!.slice(1)}`
    await writeRepoFiles(fixture.repo, { 'mixed.js': `${editedMulti.join('\n')}\n` })
    const longLineDiff = await readFileDiff(
      fixture.exec,
      fixture.repo,
      'mixed.js',
      null,
      null,
      false,
    )
    expect(longLineDiff).toEqual({
      path: 'mixed.js',
      oldText: null,
      newText: null,
      binary: false,
      tooLarge: true,
      tooLargeReason: 'long-lines',
    })
  })

  it('keeps >1 MB binary files classified as binary across working tree, commit, and late-NUL blobs', async () => {
    const headerBinary = Buffer.alloc(DIFF_SIDE_LIMIT + 4096, 0x41)
    headerBinary[16] = 0x00

    // NUL byte placed past the 8 KB sniff window so git diff binary detection is exercised.
    const lateNulBinary = Buffer.alloc(DIFF_SIDE_LIMIT + 4096, 0x42)
    lateNulBinary[32_768] = 0x00

    const fixture = await createRepoFixture({
      'asset.bin': headerBinary,
      'late-nul.bin': lateNulBinary,
    })
    cleanups.push(() => fixture.cleanup())

    const headerBinaryV2 = Buffer.from(headerBinary)
    headerBinaryV2[32] = 0x43
    const lateNulBinaryV2 = Buffer.from(lateNulBinary)
    lateNulBinaryV2[32_769] = 0x44

    // Working-tree modifications + untracked >1 MB binary file.
    await writeRepoFiles(fixture.repo, {
      'asset.bin': headerBinaryV2,
      'late-nul.bin': lateNulBinaryV2,
      'untracked.bin': headerBinary,
    })

    expect(await readFileDiff(fixture.exec, fixture.repo, 'asset.bin', null, null, false)).toEqual({
      path: 'asset.bin',
      oldText: null,
      newText: null,
      binary: true,
      tooLarge: false,
    })
    expect(
      await readFileDiff(fixture.exec, fixture.repo, 'late-nul.bin', null, null, false),
    ).toEqual({
      path: 'late-nul.bin',
      oldText: null,
      newText: null,
      binary: true,
      tooLarge: false,
    })
    expect(
      await readFileDiff(fixture.exec, fixture.repo, 'untracked.bin', null, null, false),
    ).toEqual({
      path: 'untracked.bin',
      oldText: null,
      newText: null,
      binary: true,
      tooLarge: false,
    })

    // Commit diff on >1 MB binary file.
    gitSync(fixture.repo, 'add', 'asset.bin')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Update large binary')
    const commitOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')
    expect(
      await readFileDiff(fixture.exec, fixture.repo, 'asset.bin', null, commitOid, false),
    ).toEqual({
      path: 'asset.bin',
      oldText: null,
      newText: null,
      binary: true,
      tooLarge: false,
    })
  })

  it('omits patch cleanly for >1 MB untracked and deleted text files', async () => {
    const largeText = `${makeLargeLines(18_000).join('\n')}\n`
    const fixture = await createRepoFixture({
      'deleted-big.txt': largeText,
    })
    cleanups.push(() => fixture.cleanup())

    await writeRepoFiles(fixture.repo, { 'untracked-big.txt': largeText })
    await rm(path.join(fixture.repo, 'deleted-big.txt'), { force: true })

    expect(
      await readFileDiff(fixture.exec, fixture.repo, 'untracked-big.txt', null, null, false),
    ).toEqual({
      path: 'untracked-big.txt',
      oldText: null,
      newText: null,
      binary: false,
      tooLarge: true,
    })
    expect(
      await readFileDiff(fixture.exec, fixture.repo, 'deleted-big.txt', null, null, false),
    ).toEqual({
      path: 'deleted-big.txt',
      oldText: null,
      newText: null,
      binary: false,
      tooLarge: true,
    })
  })

  it('returns a bounded patch without leaking whole-file text when only one side crosses 1 MB', async () => {
    const lines = makeLargeLines(15_000)
    const underLimit = `${lines.join('\n')}\n`
    expect(Buffer.byteLength(underLimit, 'utf8')).toBeLessThan(DIFF_SIDE_LIMIT)

    const fixture = await createRepoFixture({
      'growing.txt': underLimit,
    })
    cleanups.push(() => fixture.cleanup())

    const appended = [...lines, ...makeLargeLines(900, 'added')]
    const overLimit = `${appended.join('\n')}\n`
    expect(Buffer.byteLength(overLimit, 'utf8')).toBeGreaterThan(DIFF_SIDE_LIMIT)
    await writeRepoFiles(fixture.repo, { 'growing.txt': overLimit })

    const diff = await readFileDiff(fixture.exec, fixture.repo, 'growing.txt', null, null, false)
    expect(diff.tooLarge).toBe(true)
    expect(diff.binary).toBe(false)
    expect(diff.oldText).toBeNull()
    expect(diff.newText).toBeNull()
    expect(diff.patch).toBeDefined()
    expect(diff.patch).toContain('+added_1_')
    expect(parsePatchFiles(diff.patch!, { throwOnError: true })[0]?.files[0]?.hunks).toHaveLength(1)
  })
})

describe('readFileDiff text encodings (#6679)', () => {
  const fixtures: RepoFixture[] = []
  afterEach(async () => {
    await Promise.all(fixtures.splice(0).map((f) => f.cleanup()))
  })
  const repoWith = async (files: Record<string, string | Buffer>): Promise<RepoFixture> => {
    const fixture = await createRepoFixture(files)
    fixtures.push(fixture)
    return fixture
  }
  const was = 'class A\r\n{\r\n  // 初始化数据库连接，失败时返回错误\r\n}\r\n'
  const is = was.replace('失败时返回错误', '超时后重新连接')

  it('shows a GB18030 change as text, in the working tree and at its commit', async () => {
    const { exec, repo } = await repoWith({ 'A.cs': encodeAs(was, 'gb18030') })
    await writeFile(path.join(repo, 'A.cs'), encodeAs(is, 'gb18030'))
    const shown = {
      oldText: was,
      newText: is,
      binary: false,
      encoding: { before: 'gb18030', after: 'gb18030', chosen: null },
    }
    expect(await readShownDiff(exec, repo, 'A.cs', null, null, false)).toMatchObject(shown)
    gitSync(repo, 'commit', '-qam', 'change')
    const oid = gitSync(repo, 'rev-parse', 'HEAD')
    expect(await readShownDiff(exec, repo, 'A.cs', null, oid, false)).toMatchObject(shown)
  })

  it('recognizes each side of a conversion to UTF-8 by itself', async () => {
    const { exec, repo } = await repoWith({ 'A.cs': encodeAs(was, 'gb18030') })
    await writeFile(path.join(repo, 'A.cs'), was)
    expect(await readShownDiff(exec, repo, 'A.cs', null, null, false)).toMatchObject({
      oldText: was,
      newText: was,
      encoding: { before: 'gb18030', after: 'utf-8' },
    })
  })

  it('shows UTF-16 with its mark, and keeps binary files binary', async () => {
    const { exec, repo } = await repoWith({
      'a.txt': encodeAs('\ufeff一\n', 'utf-16le'),
      'b.bin': Buffer.from([1, 0, 2, 0xd6, 0xd0]),
    })
    await writeFile(path.join(repo, 'a.txt'), encodeAs('\ufeff二\n', 'utf-16le'))
    await writeFile(path.join(repo, 'b.bin'), Buffer.from([1, 0, 3, 0xd6, 0xd0]))
    expect(await readShownDiff(exec, repo, 'a.txt', null, null, false)).toMatchObject({
      oldText: '一\n',
      newText: '二\n',
      encoding: { before: 'utf-16le', after: 'utf-16le' },
    })
    expect(await readShownDiff(exec, repo, 'b.bin', null, null, false)).toMatchObject({
      oldText: null,
      newText: null,
      binary: true,
    })
  })

  it('decodes the patch of a file over the limit, whose line numbers stay the same', async () => {
    const line = '// 保存用户设置\n'
    const count = Math.ceil((DIFF_SIDE_LIMIT + 1024) / encodeAs(line, 'gb18030').length)
    const lines = Array.from({ length: count }, () => line)
    const { exec, repo } = await repoWith({ 'big.c': encodeAs(lines.join(''), 'gb18030') })
    lines[count - 10] = '中\n'
    await writeFile(path.join(repo, 'big.c'), encodeAs(lines.join(''), 'gb18030'))
    const shown = await readShownDiff(exec, repo, 'big.c', null, null, false)
    expect(shown.encoding).toEqual({ before: 'gb18030', after: 'gb18030', chosen: null })
    expect(shown.patch).toContain(`\n-${line}+中\n`)
    const file = parsePatchFiles(shown.patch!)[0]!.files[0]!
    expect(file.hunks[0]!.additionStart).toBe(count - 12)
  })

  it('follows the choice made for the file, and reads again when it changes', async () => {
    const { exec, repo } = await repoWith({ 'a.txt': 'a\n' })
    await writeFile(path.join(repo, 'a.txt'), encodeAs('中\n', 'gb18030'))
    gitSync(repo, 'commit', '-qam', 'change')
    const oid = gitSync(repo, 'rev-parse', 'HEAD')
    const service = createGitService({ env: ENV, log: () => {} }, { exec })
    try {
      expect((await service.fileDiff(repo, 'a.txt', null, oid)).newText).toBe('\ufffd\ufffd\n')
      const asked: string[] = []
      const chosen = await service.fileDiff(repo, 'a.txt', null, oid, async (file) => {
        asked.push(file)
        return { file: 'gb18030', project: null }
      })
      expect(chosen).toMatchObject({ newText: '中\n', encoding: { chosen: 'gb18030' } })
      expect(asked).toEqual([path.join(repo, 'a.txt')])
    } finally {
      await service.dispose()
    }
  })

  it('returns raw-byte SHA-256 versions for text diffs and omits them for binary or tooLarge', async () => {
    const oldBytes = Buffer.from('alpha\r\nbeta\r\n', 'utf8')
    const newBytes = Buffer.from('alpha\r\ngamma\r\n', 'utf8')
    const binBytes = Buffer.from([0x00, 0x01, 0x02, 0x03])
    const { exec, repo } = await repoWith({
      'text.txt': oldBytes,
      'bin.dat': binBytes,
    })
    await writeFile(path.join(repo, 'text.txt'), newBytes)
    await writeFile(path.join(repo, 'added.txt'), 'fresh\n')

    const modified = await readShownDiff(exec, repo, 'text.txt', null, null, false)
    expect(modified.oldVersion).toBe(sha256Hex(oldBytes))
    expect(modified.newVersion).toBe(sha256Hex(newBytes))

    const added = await readShownDiff(exec, repo, 'added.txt', null, null, false)
    expect(added.oldVersion).toBeNull()
    expect(added.newVersion).toBe(sha256Hex(Buffer.from('fresh\n', 'utf8')))

    const binary = await readShownDiff(exec, repo, 'bin.dat', null, null, false)
    expect(binary.oldVersion).toBeUndefined()
    expect(binary.newVersion).toBeUndefined()
  })
})

describe('readDiffImages', () => {
  const picture = (fill: number, size = 64) =>
    Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(size, fill)])
  const side = (bytes: Buffer) => ({
    mimeType: 'image/png',
    size: bytes.length,
    data: bytes.toString('base64'),
  })

  it('reads both sides, in the working tree and at a commit', async () => {
    const fixture = await createRepoFixture({ 'old.png': picture(1), 'gone.png': picture(2) })
    try {
      const { exec, repo } = fixture
      await writeRepoFiles(repo, { 'old.png': picture(3), 'added.png': picture(4) })
      expect(await readDiffImages(exec, repo, 'old.png', null, null, false)).toEqual({
        before: side(picture(1)),
        after: side(picture(3)),
      })
      expect(await readDiffImages(exec, repo, 'added.png', null, null, false)).toEqual({
        before: null,
        after: side(picture(4)),
      })
      gitSync(repo, 'rm', '-q', 'gone.png')
      gitSync(repo, 'add', '-A')
      gitSync(repo, 'commit', '-q', '-m', 'Change pictures')
      const oid = gitSync(repo, 'rev-parse', 'HEAD')
      expect(await readDiffImages(exec, repo, 'gone.png', null, oid, false)).toEqual({
        before: side(picture(2)),
        after: null,
      })
    } finally {
      await fixture.cleanup()
    }
  })

  it('sends nothing for what is no picture, is too large or lies outside', async () => {
    const fixture = await createRepoFixture({
      'fake.png': 'version https://git-lfs.github.com/spec/v1\n',
      'big.png': picture(1),
    })
    try {
      const { exec, repo, root } = fixture
      await writeFile(path.join(root, 'secret.png'), picture(9))
      await writeRepoFiles(repo, {
        'fake.png': picture(1),
        'big.png': picture(2, DIFF_IMAGE_LIMIT),
      })
      expect(await readDiffImages(exec, repo, 'fake.png', null, null, false)).toBeNull()
      expect(await readDiffImages(exec, repo, 'big.png', null, null, false)).toBeNull()
      await expect(readDiffImages(exec, repo, '../secret.png', null, null, false)).rejects.toThrow(
        'Not a repository path',
      )
      await expect(
        readDiffImages(exec, repo, 'fake.png', '../secret.png', null, false),
      ).rejects.toThrow('Not a repository path')
    } finally {
      await fixture.cleanup()
    }
  })

  it('extracts Co-authored-by trailers and strips them from commit details body', async () => {
    const fixture = await createRepoFixture({ 'a.txt': 'one\n' })
    try {
      await writeRepoFiles(fixture.repo, { 'a.txt': 'two\n' })
      gitSync(fixture.repo, 'add', 'a.txt')
      gitSync(
        fixture.repo,
        'commit',
        '-q',
        '-m',
        [
          'feat(refund): lock order',
          '',
          'Lock the order before writing the refund.',
          '',
          'Reviewed-by: Alex <alex@example.com>',
          'Co-authored-by: Mia Zhou <mia@example.com>',
          'Co-authored-by: Test Author <TEST@EXAMPLE.COM>',
          'Co-authored-by: Sam Park <sam@example.com>',
        ].join('\n'),
      )
      const oid = gitSync(fixture.repo, 'rev-parse', 'HEAD')
      const details = await readCommitDetails(fixture.exec, fixture.repo, oid)
      expect(details.coAuthors).toEqual([
        { name: 'Mia Zhou', email: 'mia@example.com' },
        { name: 'Sam Park', email: 'sam@example.com' },
      ])
      expect(details.body).toBe(
        [
          'Lock the order before writing the refund.',
          '',
          'Reviewed-by: Alex <alex@example.com>',
        ].join('\n'),
      )
    } finally {
      await fixture.cleanup()
    }
  })
})
