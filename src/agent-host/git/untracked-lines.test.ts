import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readChanges } from './details'
import { createExec, type Exec } from './exec'
import { createGitService } from './service'
import { createRepoCache, readStatus } from './status'
import {
  countTextBufferLines,
  countUntrackedFileLines,
  UNTRACKED_LINE_COUNT_LIMIT,
  UNTRACKED_LINE_COUNT_MAX_BYTES,
} from './untracked-lines'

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
  initialFiles: Record<string, string | Buffer> | null,
): Promise<RepoFixture> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-untracked-lines-')))
  const repo = path.join(root, 'repo')
  gitSync(root, 'init', '-q', '-b', 'main', repo)
  gitSync(repo, 'config', 'core.autocrlf', 'false')
  if (initialFiles !== null) {
    await writeRepoFiles(repo, initialFiles)
    gitSync(repo, 'add', '-A')
    gitSync(repo, 'commit', '-q', '-m', 'Initial commit')
  }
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

describe('countTextBufferLines', () => {
  it('matches git numstat line counting for empty, LF, CRLF, and non-terminated text', () => {
    expect(countTextBufferLines(Buffer.from(''))).toBe(0)
    expect(countTextBufferLines(Buffer.from('single'))).toBe(1)
    expect(countTextBufferLines(Buffer.from('single\n'))).toBe(1)
    expect(countTextBufferLines(Buffer.from('a\nb'))).toBe(2)
    expect(countTextBufferLines(Buffer.from('a\nb\n'))).toBe(2)
    expect(countTextBufferLines(Buffer.from('a\r\nb\r\n'))).toBe(2)
    expect(countTextBufferLines(Buffer.from('\n'))).toBe(1)
    expect(countTextBufferLines(Buffer.from('第一行\n第二行\n第三行\n'))).toBe(3)
  })

  it('returns null for binary content containing NUL bytes in the sniff window', () => {
    expect(countTextBufferLines(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a]))).toBeNull()
    expect(countTextBufferLines(Buffer.from('hello\0world\n'))).toBeNull()
  })
})

describe('untracked file line counts across status and changes', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('counts untracked text files, omits binary and >1 MiB files, and agrees between status and changes', async () => {
    const fixture = await createRepoFixture({
      'src/existing.ts': 'line 1\nline 2\n',
    })
    cleanups.push(() => fixture.cleanup())

    const oversized = 'x'.repeat(UNTRACKED_LINE_COUNT_MAX_BYTES + 16)
    await writeRepoFiles(fixture.repo, {
      'src/existing.ts': 'line 1\nline 2 changed\nline 3\n',
      'src/orders/guard.ts': Array.from({ length: 17 }, (_, i) => `export const v${i} = ${i}`).join(
        '\n',
      ),
      'docs/empty.md': '',
      'assets/logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
      'assets/huge.txt': oversized,
    })

    const statusRead = await readStatus({
      projectPath: fixture.repo,
      exec: fixture.exec,
      cache: createRepoCache(),
      now: () => 1_000,
    })
    const { files } = await readChanges(fixture.exec, fixture.repo, false, {
      repoRoot: fixture.repo,
    })

    const byPath = new Map(files.map((file) => [file.path, file]))
    expect(byPath.get('src/existing.ts')).toMatchObject({
      status: 'modified',
      insertions: 2,
      deletions: 1,
    })
    expect(byPath.get('src/orders/guard.ts')).toMatchObject({
      status: 'untracked',
      insertions: 17,
      deletions: 0,
    })
    expect(byPath.get('docs/empty.md')).toMatchObject({
      status: 'untracked',
      insertions: 0,
      deletions: 0,
    })
    expect(byPath.get('assets/logo.png')).toMatchObject({
      status: 'untracked',
      insertions: null,
      deletions: null,
    })
    expect(byPath.get('assets/huge.txt')).toMatchObject({
      status: 'untracked',
      insertions: null,
      deletions: null,
    })

    const sumInsertions = files.reduce((sum, file) => sum + (file.insertions ?? 0), 0)
    const sumDeletions = files.reduce((sum, file) => sum + (file.deletions ?? 0), 0)
    expect(statusRead.status.changes.insertions).toBe(sumInsertions)
    expect(statusRead.status.changes.insertions).toBe(19)
    expect(statusRead.status.changes.deletions).toBe(sumDeletions)
    expect(statusRead.status.changes.deletions).toBe(1)
  })

  it('agrees between status and changes in an unborn repository with staged and untracked files', async () => {
    const fixture = await createRepoFixture(null)
    cleanups.push(() => fixture.cleanup())

    await writeRepoFiles(fixture.repo, {
      'staged.ts': 'a\nb\nc\n',
      'untracked.ts': 'x\ny\n',
      'bin.dat': Buffer.from([0x00, 0x01, 0x02]),
    })
    gitSync(fixture.repo, 'add', 'staged.ts')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    const status = await service.status(fixture.repo)
    const files = await service.changes(fixture.repo)
    const byPath = new Map(files.map((file) => [file.path, file]))

    expect(status.head.oid).toBeNull()
    expect(byPath.get('staged.ts')).toMatchObject({
      status: 'added',
      insertions: 3,
      deletions: 0,
    })
    expect(byPath.get('untracked.ts')).toMatchObject({
      status: 'untracked',
      insertions: 2,
      deletions: 0,
    })
    expect(byPath.get('bin.dat')).toMatchObject({
      status: 'untracked',
      insertions: null,
      deletions: null,
    })
    expect(status.changes.insertions).toBe(5)
    expect(status.changes.deletions).toBe(0)
  })

  it('skips untracked line counting in both status and changes when untracked files exceed 500', async () => {
    const fixture = await createRepoFixture({
      'tracked.ts': 'old\n',
    })
    cleanups.push(() => fixture.cleanup())

    const bulk: Record<string, string> = { 'tracked.ts': 'old\nadded\n' }
    for (let i = 0; i < UNTRACKED_LINE_COUNT_LIMIT + 1; i++) {
      bulk[`dir/file-${String(i).padStart(4, '0')}.txt`] = 'line 1\nline 2\n'
    }
    await writeRepoFiles(fixture.repo, bulk)

    const statusRead = await readStatus({
      projectPath: fixture.repo,
      exec: fixture.exec,
      cache: createRepoCache(),
      now: () => 2_000,
    })
    const { files } = await readChanges(fixture.exec, fixture.repo, false, {
      repoRoot: fixture.repo,
    })

    // Only the tracked modification is counted; untracked files are left uncounted above the cap.
    expect(statusRead.status.changes.insertions).toBe(1)
    expect(statusRead.status.changes.deletions).toBe(0)
    const untracked = files.filter((file) => file.status === 'untracked')
    expect(untracked.length).toBeGreaterThan(0)
    for (const file of untracked) {
      expect(file.insertions).toBeNull()
      expect(file.deletions).toBeNull()
    }
  })

  it('never follows symlinks or paths escaping the repository root', async () => {
    const fixture = await createRepoFixture({ 'base.txt': 'ok\n' })
    cleanups.push(() => fixture.cleanup())

    const outsideFile = path.join(fixture.root, 'secret.txt')
    const outsideDir = path.join(fixture.root, 'outside-dir')
    await writeFile(outsideFile, 'secret 1\nsecret 2\n')
    await mkdir(outsideDir, { recursive: true })
    await writeFile(path.join(outsideDir, 'leaked.txt'), 'leaked\n')

    await symlink(outsideFile, path.join(fixture.repo, 'link.txt'))
    await symlink(outsideDir, path.join(fixture.repo, 'linked-dir'))
    await writeFile(path.join(fixture.repo, 'safe.txt'), 'one\ntwo\n')

    const counts = await countUntrackedFileLines(fixture.repo, [
      'safe.txt',
      'link.txt',
      'linked-dir/leaked.txt',
      '../secret.txt',
      outsideFile,
    ])

    expect(counts.get('safe.txt')).toBe(2)
    expect(counts.get('link.txt')).toBeNull()
    expect(counts.get('linked-dir/leaked.txt')).toBeNull()
    expect(counts.get('../secret.txt')).toBeNull()
    expect(counts.get(outsideFile)).toBeNull()
  })

  it('resolves untracked line counts from repo root when queried from a nested subdirectory', async () => {
    const fixture = await createRepoFixture({ 'sub/base.txt': 'a\n' })
    cleanups.push(() => fixture.cleanup())

    await writeRepoFiles(fixture.repo, {
      'root-new.txt': '1\n2\n3\n4\n',
      'sub/child-new.txt': '1\n2\n',
    })
    const subDir = path.join(fixture.repo, 'sub')
    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    const status = await service.status(subDir)
    const files = await service.changes(subDir)
    const byPath = new Map(files.map((file) => [file.path, file]))

    expect(byPath.get('root-new.txt')).toMatchObject({ insertions: 4, deletions: 0 })
    expect(byPath.get('sub/child-new.txt')).toMatchObject({ insertions: 2, deletions: 0 })
    expect(status.changes.insertions).toBe(6)
  })
})
