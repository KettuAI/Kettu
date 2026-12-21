import { mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises'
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
      async readFile(target: string) {
        const lower = target.toLowerCase()
        if (lower === 'c:\\wt\\feat\\.git') return 'gitdir: /c/repo/.git/worktrees/feat\n'
        if (lower.endsWith('commondir')) return '../..\n'
        if (lower.endsWith('head')) return 'ref: refs/heads/win-feat\n'
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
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
})
