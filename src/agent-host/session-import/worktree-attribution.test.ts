import { execFileSync } from 'node:child_process'
import { mkdir, open, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { attributeDirectory, createWorktreeAttributor } from './worktree-attribution'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdir(
    path.join(os.tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`),
    {
      recursive: true,
    },
  )
  const resolved = dir!
  tempDirs.push(resolved)
  return realpath(resolved)
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('worktree-attribution (strictly read-only .git inspection)', () => {
  it('attributes a linked Git worktree (and nested subdir) to its main repo root and branch without modifying .git', async () => {
    const root = await makeTempDir('kettu-wt-attr')
    const mainRepo = path.join(root, 'main-repo')
    const mainGit = path.join(mainRepo, '.git')
    const wtGitDir = path.join(mainGit, 'worktrees', 'feat-import')
    const worktreeDir = path.join(root, 'main-repo-worktrees', 'feat-import')
    const nestedDir = path.join(worktreeDir, 'packages', 'core')
    const commitOid = 'a'.repeat(40)

    await mkdir(path.join(mainGit, 'refs', 'heads'), { recursive: true })
    await mkdir(wtGitDir, { recursive: true })
    await mkdir(nestedDir, { recursive: true })

    await writeFile(path.join(mainGit, 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
    await writeFile(path.join(mainGit, 'refs', 'heads', 'feat-import'), `${commitOid}\n`, 'utf8')
    await writeFile(path.join(wtGitDir, 'commondir'), '../..\n', 'utf8')
    await writeFile(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/feat-import\n', 'utf8')
    await writeFile(path.join(worktreeDir, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8')

    const beforeGitEntries = (await readdir(wtGitDir)).sort()
    const attr = await attributeDirectory(nestedDir, process.platform)
    const afterGitEntries = (await readdir(wtGitDir)).sort()

    expect(attr).toEqual({
      cwdExists: true,
      attributedProjectPath: mainRepo,
      worktreePath: worktreeDir,
      branch: 'feat-import',
      headOid: commitOid,
      externalWorktree: true,
    })
    expect(afterGitEntries).toEqual(beforeGitEntries)
  })

  it('resolves packed-refs and detached HEAD in linked worktrees', async () => {
    const root = await makeTempDir('kettu-wt-packed')
    const mainRepo = path.join(root, 'repo')
    const mainGit = path.join(mainRepo, '.git')
    const wtPackedGit = path.join(mainGit, 'worktrees', 'wt-packed')
    const wtDetachedGit = path.join(mainGit, 'worktrees', 'wt-detached')
    const wtPackedDir = path.join(root, 'wt-packed')
    const wtDetachedDir = path.join(root, 'wt-detached')
    const packedOid = '1234567890abcdef1234567890abcdef12345678'
    const detachedOid = 'fedcba0987654321fedcba0987654321fedcba09'

    await mkdir(wtPackedGit, { recursive: true })
    await mkdir(wtDetachedGit, { recursive: true })
    await mkdir(wtPackedDir, { recursive: true })
    await mkdir(wtDetachedDir, { recursive: true })

    await writeFile(
      path.join(mainGit, 'packed-refs'),
      `# pack-refs with: peeled\n${packedOid} refs/heads/release/v2\n`,
      'utf8',
    )
    await writeFile(path.join(wtPackedGit, 'commondir'), '../..\n', 'utf8')
    await writeFile(path.join(wtPackedGit, 'HEAD'), 'ref: refs/heads/release/v2\n', 'utf8')
    await writeFile(path.join(wtPackedDir, '.git'), `\uFEFFgitdir: ${wtPackedGit}\n`, 'utf8')

    await writeFile(path.join(wtDetachedGit, 'commondir'), '../..\n', 'utf8')
    await writeFile(path.join(wtDetachedGit, 'HEAD'), `${detachedOid}\n`, 'utf8')
    await writeFile(path.join(wtDetachedDir, '.git'), `gitdir: ${wtDetachedGit}\n`, 'utf8')

    const packedAttr = await attributeDirectory(wtPackedDir, process.platform)
    expect(packedAttr.externalWorktree).toBe(true)
    expect(packedAttr.attributedProjectPath).toBe(mainRepo)
    expect(packedAttr.branch).toBe('release/v2')
    expect(packedAttr.headOid).toBe(packedOid)

    const detachedAttr = await attributeDirectory(wtDetachedDir, process.platform)
    expect(detachedAttr.externalWorktree).toBe(true)
    expect(detachedAttr.attributedProjectPath).toBe(mainRepo)
    expect(detachedAttr.branch).toBeNull()
    expect(detachedAttr.headOid).toBe(detachedOid)
  })

  it('does not misclassify regular main repos, submodules, or missing directories as external worktrees', async () => {
    const root = await makeTempDir('kettu-wt-nonwt')
    const mainRepo = path.join(root, 'main')
    const subDir = path.join(mainRepo, 'libs', 'sub')
    const subGitDir = path.join(mainRepo, '.git', 'modules', 'libs', 'sub')

    await mkdir(path.join(mainRepo, '.git', 'refs', 'heads'), { recursive: true })
    await mkdir(subGitDir, { recursive: true })
    await mkdir(subDir, { recursive: true })

    await writeFile(path.join(mainRepo, '.git', 'HEAD'), 'ref: refs/heads/dev\n', 'utf8')
    await writeFile(path.join(subGitDir, 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
    await writeFile(path.join(subDir, '.git'), `gitdir: ${subGitDir}\n`, 'utf8')

    const mainAttr = await attributeDirectory(mainRepo, process.platform)
    expect(mainAttr.externalWorktree).toBe(false)
    expect(mainAttr.attributedProjectPath).toBe(mainRepo)
    expect(mainAttr.branch).toBe('dev')

    const subAttr = await attributeDirectory(subDir, process.platform)
    expect(subAttr.externalWorktree).toBe(false)
    expect(subAttr.worktreePath).toBeNull()

    const missingPath = path.join(root, 'does-not-exist')
    const missingAttr = await attributeDirectory(missingPath, process.platform)
    expect(missingAttr.cwdExists).toBe(false)
    expect(missingAttr.externalWorktree).toBe(false)
  })

  it('supports Windows MSYS gitdir pointers and memoizes repeated lookups in createWorktreeAttributor', async () => {
    let statCalls = 0
    const mockFs = {
      async stat(target: string) {
        statCalls++
        if (
          target.toLowerCase().endsWith('.git') ||
          target.toLowerCase().endsWith('head') ||
          target.toLowerCase().endsWith('commondir')
        ) {
          return { isDirectory: () => false, isFile: () => true }
        }
        return { isDirectory: () => true, isFile: () => false }
      },
      async lstat(target: string) {
        if (target.toLowerCase() === 'c:\\wt\\feat\\.git') {
          return { isDirectory: () => false, isFile: () => true }
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      },
      async readFileBounded(target: string, maxBytes: number) {
        expect(maxBytes).toBeGreaterThan(0)
        const lower = target.toLowerCase()
        if (lower === 'c:\\wt\\feat\\.git') {
          return { text: 'gitdir: /c/repo/.git/worktrees/feat\n', truncated: false }
        }
        if (lower.endsWith('commondir')) return { text: '../..\n', truncated: false }
        if (lower.endsWith('head')) return { text: 'ref: refs/heads/win-feat\n', truncated: false }
        return null
      },
      async realpath(target: string) {
        return target
      },
    }

    const attribute = createWorktreeAttributor('win32', mockFs)
    const first = await attribute('C:\\wt\\feat')
    const callsAfterFirst = statCalls
    const second = await attribute('c:/wt/feat/')

    expect(first.externalWorktree).toBe(true)
    expect(first.attributedProjectPath.toLowerCase()).toBe('c:\\repo')
    expect(first.branch).toBe('win-feat')
    expect(second).toEqual(first)
    expect(statCalls).toBe(callsAfterFirst)
  })

  it.skipIf(process.platform === 'win32')(
    'reads only up to the size cap on huge sparse .git files without loading them into memory',
    async () => {
      const root = await makeTempDir('kettu-wt-sparse')
      const repoDir = path.join(root, 'repo')
      const gitDir = path.join(repoDir, '.git')
      const sparseOid = '11223344556677889900aabbccddeeff00112233'
      const sparseSize = 3 * 1024 * 1024 * 1024 // 3 GiB sparse file (> Node readFile 2 GiB cap)

      await mkdir(gitDir, { recursive: true })
      const headHandle = await open(path.join(gitDir, 'HEAD'), 'w')
      try {
        await headHandle.write('ref: refs/heads/sparse-branch\n', 0, 'utf8')
        await headHandle.truncate(sparseSize)
      } finally {
        await headHandle.close()
      }
      const packedHandle = await open(path.join(gitDir, 'packed-refs'), 'w')
      try {
        await packedHandle.write(`${sparseOid} refs/heads/sparse-branch\n`, 0, 'utf8')
        await packedHandle.truncate(sparseSize)
      } finally {
        await packedHandle.close()
      }

      const attr = await attributeDirectory(repoDir, process.platform)
      expect(attr.branch).toBe('sparse-branch')
      expect(attr.headOid).toBe(sparseOid)
    },
  )

  it('resolves entries before the 2 MiB packed-refs cap and ignores a truncated trailing half-line', async () => {
    const root = await makeTempDir('kettu-wt-packed-cap')
    const earlyRepo = path.join(root, 'repo-early')
    const earlyGit = path.join(earlyRepo, '.git')
    const cutRepo = path.join(root, 'repo-cut')
    const cutGit = path.join(cutRepo, '.git')
    const earlyOid = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const cutOid = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    const cap = 2 * 1024 * 1024

    const earlyLine = `${earlyOid} refs/heads/early\n`
    const cutPrefix = `${cutOid} refs/heads/cut`
    const cutFullLine = `${cutPrefix}-extra-suffix\n`
    const padChunk = `# ${'x'.repeat(97)}\n` // 100 bytes
    const targetPrefixBytes = cap - Buffer.byteLength(cutPrefix, 'utf8')
    let prefix = earlyLine
    const fullChunks = Math.floor((targetPrefixBytes - Buffer.byteLength(prefix, 'utf8') - 3) / 100)
    prefix += padChunk.repeat(fullChunks)
    const remaining = targetPrefixBytes - Buffer.byteLength(prefix, 'utf8')
    // Fill exact remaining bytes with a comment line ending in '\n'.
    prefix += `#${'y'.repeat(remaining - 2)}\n`
    expect(Buffer.byteLength(prefix + cutPrefix, 'utf8')).toBe(cap)
    const packedContent = prefix + cutFullLine

    await mkdir(earlyGit, { recursive: true })
    await mkdir(cutGit, { recursive: true })
    await writeFile(path.join(earlyGit, 'packed-refs'), packedContent, 'utf8')
    await writeFile(path.join(earlyGit, 'HEAD'), 'ref: refs/heads/early\n', 'utf8')
    await writeFile(path.join(cutGit, 'packed-refs'), packedContent, 'utf8')
    await writeFile(path.join(cutGit, 'HEAD'), 'ref: refs/heads/cut\n', 'utf8')

    const earlyAttr = await attributeDirectory(earlyRepo, process.platform)
    expect(earlyAttr.branch).toBe('early')
    expect(earlyAttr.headOid).toBe(earlyOid)

    const cutAttr = await attributeDirectory(cutRepo, process.platform)
    expect(cutAttr.branch).toBe('cut')
    expect(cutAttr.headOid).toBeNull()
  })

  it.skipIf(process.platform === 'win32')(
    'does not block when .git metadata is a named pipe (FIFO)',
    async () => {
      const root = await makeTempDir('kettu-wt-fifo')
      const repoDir = path.join(root, 'repo')
      const gitDir = path.join(repoDir, '.git')
      await mkdir(gitDir, { recursive: true })
      execFileSync('mkfifo', [path.join(gitDir, 'HEAD')])
      execFileSync('mkfifo', [path.join(gitDir, 'packed-refs')])

      const attr = await attributeDirectory(repoDir, process.platform)
      expect(attr.cwdExists).toBe(true)
      expect(attr.branch).toBeNull()
      expect(attr.headOid).toBeNull()
    },
  )
})
