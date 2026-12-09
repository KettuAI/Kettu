import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ScratchFolders, validateScratchRootOnDisk, validateScratchRootPath } from './scratch'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-scratch-test-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('validateScratchRootPath', () => {
  const posixOpts = { platform: 'darwin' as const, homedir: '/Users/alice' }
  const winOpts = { platform: 'win32' as const, homedir: 'C:\\Users\\Alice' }

  it('rejects empty, non-string, overlong, and control-character inputs', () => {
    expect(validateScratchRootPath('', posixOpts)).toBe('empty')
    expect(validateScratchRootPath('   ', posixOpts)).toBe('empty')
    expect(validateScratchRootPath(null, posixOpts)).toBe('empty')
    expect(validateScratchRootPath(123, posixOpts)).toBe('empty')
    expect(validateScratchRootPath('/' + 'a'.repeat(4096), posixOpts)).toBe('empty')
    expect(validateScratchRootPath('/tmp/bad\0path', posixOpts)).toBe('control')
    expect(validateScratchRootPath('/tmp/bad\npath', posixOpts)).toBe('control')
  })

  it('rejects system root on POSIX and drive/UNC roots on Windows', () => {
    expect(validateScratchRootPath('/', posixOpts)).toBe('system-root')
    expect(validateScratchRootPath('///', posixOpts)).toBe('system-root')
    expect(validateScratchRootPath('/.', posixOpts)).toBe('system-root')

    expect(validateScratchRootPath('C:\\', winOpts)).toBe('drive-root')
    expect(validateScratchRootPath('c:/', winOpts)).toBe('drive-root')
    expect(validateScratchRootPath('D:\\\\\\', winOpts)).toBe('drive-root')
    expect(validateScratchRootPath('C:\\.', winOpts)).toBe('drive-root')
    expect(validateScratchRootPath('\\\\?\\C:\\', winOpts)).toBe('drive-root')
    expect(validateScratchRootPath('\\\\server\\share', winOpts)).toBe('drive-root')
    expect(validateScratchRootPath('\\\\server\\share\\', winOpts)).toBe('drive-root')
  })

  it('rejects home directory root (~ and homedir) on POSIX and Windows', () => {
    expect(validateScratchRootPath('~', posixOpts)).toBe('home-root')
    expect(validateScratchRootPath('~/', posixOpts)).toBe('home-root')
    expect(validateScratchRootPath('~\\', winOpts)).toBe('home-root')
    expect(validateScratchRootPath('/Users/alice', posixOpts)).toBe('home-root')
    expect(validateScratchRootPath('/Users/alice/', posixOpts)).toBe('home-root')
    expect(validateScratchRootPath('/Users/alice/.', posixOpts)).toBe('home-root')

    expect(validateScratchRootPath('C:\\Users\\Alice', winOpts)).toBe('home-root')
    expect(validateScratchRootPath('c:/users/alice/', winOpts)).toBe('home-root')
    expect(validateScratchRootPath('C:\\Users\\Alice\\.', winOpts)).toBe('home-root')
  })

  it('rejects relative paths and explicit parent traversal segments', () => {
    expect(validateScratchRootPath('scratch', posixOpts)).toBe('relative')
    expect(validateScratchRootPath('./scratch', posixOpts)).toBe('relative')
    expect(validateScratchRootPath('~/kettu-scratch', posixOpts)).toBe('relative')
    expect(validateScratchRootPath('C:\\kettu-scratch', posixOpts)).toBe('relative')

    expect(validateScratchRootPath('\\scratch', winOpts)).toBe('relative')
    expect(validateScratchRootPath('C:scratch', winOpts)).toBe('relative')
    expect(validateScratchRootPath('/tmp/scratch', winOpts)).toBe('relative')

    expect(validateScratchRootPath('../scratch', posixOpts)).toBe('traversal')
    expect(validateScratchRootPath('/tmp/a/../b', posixOpts)).toBe('traversal')
    expect(validateScratchRootPath('/Users/alice/work/..', posixOpts)).toBe('traversal')
    expect(validateScratchRootPath('C:\\work\\..\\scratch', winOpts)).toBe('traversal')
  })

  it('accepts dedicated subdirectories on POSIX and Windows', () => {
    expect(validateScratchRootPath('/Users/alice/KettuScratch', posixOpts)).toBeNull()
    expect(validateScratchRootPath('/var/tmp/kettu/scratch', posixOpts)).toBeNull()
    expect(validateScratchRootPath('C:\\Users\\Alice\\KettuScratch', winOpts)).toBeNull()
    expect(validateScratchRootPath('D:\\Work\\Scratch', winOpts)).toBeNull()
    expect(validateScratchRootPath('\\\\server\\share\\kettu-scratch', winOpts)).toBeNull()
  })
})

describe('validateScratchRootOnDisk', () => {
  it('accepts existing and not-yet-created subdirectories and rejects files', async () => {
    const existing = path.join(dir, 'existing-root')
    await mkdir(existing, { recursive: true })
    const okExisting = await validateScratchRootOnDisk(existing, {
      platform: process.platform,
      homedir: path.join(dir, 'fake-home'),
    })
    expect(okExisting.ok).toBe(true)

    const nestedMissing = path.join(dir, 'missing-parent', 'child-root')
    const okMissing = await validateScratchRootOnDisk(nestedMissing, {
      platform: process.platform,
      homedir: path.join(dir, 'fake-home'),
    })
    expect(okMissing.ok).toBe(true)

    const regularFile = path.join(dir, 'not-a-dir')
    await writeFile(regularFile, 'hello', 'utf8')
    const badFile = await validateScratchRootOnDisk(regularFile, {
      platform: process.platform,
      homedir: path.join(dir, 'fake-home'),
    })
    expect(badFile).toEqual({ ok: false, issue: 'not-directory' })

    const underFile = path.join(regularFile, 'sub')
    const badUnderFile = await validateScratchRootOnDisk(underFile, {
      platform: process.platform,
      homedir: path.join(dir, 'fake-home'),
    })
    expect(badUnderFile).toEqual({ ok: false, issue: 'not-directory' })
  })

  it('rejects symlinks resolving to home directory root or system root', async () => {
    if (process.platform === 'win32') return
    const fakeHome = path.join(dir, 'fake-home')
    await mkdir(fakeHome, { recursive: true })
    const linkToHome = path.join(dir, 'link-home')
    await symlink(fakeHome, linkToHome)

    const checkedHome = await validateScratchRootOnDisk(linkToHome, {
      platform: process.platform,
      homedir: fakeHome,
    })
    expect(checkedHome).toEqual({ ok: false, issue: 'home-root' })

    const linkToRoot = path.join(dir, 'link-root')
    await symlink('/', linkToRoot)
    const checkedRoot = await validateScratchRootOnDisk(linkToRoot, {
      platform: process.platform,
      homedir: fakeHome,
    })
    expect(checkedRoot).toEqual({ ok: false, issue: 'system-root' })
  })
})

describe('ScratchFolders custom root and legacy compatibility', () => {
  it('creates new scratch folders under custom root while keeping legacy default folders recognized', async () => {
    const defaultRoot = path.join(dir, 'data', 'scratch')
    const customRootA = path.join(dir, 'custom-a')
    const customRootB = path.join(dir, 'custom-b')
    const fakeHome = path.join(dir, 'fake-home')

    const scratch = new ScratchFolders(defaultRoot, process.platform, () => new Date(2026, 11, 9), {
      homedir: fakeHome,
    })
    await scratch.ready()

    // 1. 默认目录下创建老无项目会话目录。
    const legacyFolder = await scratch.create()
    const realDefaultRoot = await realpath(defaultRoot)
    expect(legacyFolder.startsWith(realDefaultRoot + path.sep)).toBe(true)
    expect(scratch.contains(legacyFolder)).toBe(true)

    // 2. 切换自定义根目录 A：仅作用于新建目录，老目录依旧兼容识别。
    await scratch.setCustomRoot(customRootA)
    const customFolderA = await scratch.create()
    const realCustomA = await realpath(customRootA)
    expect(customFolderA.startsWith(realCustomA + path.sep)).toBe(true)
    expect(scratch.contains(customFolderA)).toBe(true)
    expect(scratch.contains(legacyFolder)).toBe(true)

    // 3. 路径权限隔离：自定义根目录自身与同级非 scratch 子目录均不被识别为 scratch。
    const siblingProject = path.join(realCustomA, 'my-real-project')
    await mkdir(siblingProject, { recursive: true })
    expect(scratch.contains(realCustomA)).toBe(false)
    expect(scratch.contains(siblingProject)).toBe(false)
    expect(scratch.contains(path.join(customFolderA, 'nested', 'file.txt'))).toBe(true)

    // 4. 切换自定义根目录 B 或恢复默认并重启后，通过 remember() 仍可准确识别历史自定义目录。
    await scratch.setCustomRoot(customRootB)
    const customFolderB = await scratch.create()
    const realCustomB = await realpath(customRootB)
    expect(customFolderB.startsWith(realCustomB + path.sep)).toBe(true)

    const restarted = new ScratchFolders(
      defaultRoot,
      process.platform,
      () => new Date(2026, 11, 9),
      { customRoot: null, homedir: fakeHome },
    )
    await restarted.ready()
    restarted.remember(customFolderA)
    restarted.remember(customFolderB)
    expect(restarted.contains(legacyFolder)).toBe(true)
    expect(restarted.contains(customFolderA)).toBe(true)
    expect(restarted.contains(customFolderB)).toBe(true)
    expect(restarted.contains(siblingProject)).toBe(false)

    // 5. removeIfEmpty 只删除空会话目录，绝不删除根目录或非空目录。
    await writeFile(path.join(customFolderA, 'keep.txt'), 'data', 'utf8')
    await restarted.removeIfEmpty(customFolderA)
    await restarted.removeIfEmpty(realCustomA)
    await restarted.removeIfEmpty(customFolderB)
    // customFolderA 非空保留；customFolderB 为空被清理并从 knownFolders 移除。
    expect(restarted.contains(customFolderA)).toBe(true)
    expect(restarted.contains(customFolderB)).toBe(false)
  })
})
