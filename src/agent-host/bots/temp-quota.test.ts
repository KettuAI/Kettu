// Bot 临时目录（workspace/tmp）体积配额 LRU 淘汰与热文件保护单元测试。

import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOT_SPACE_TEMP_KEEP_MS } from '@shared/bots'
import { BotStorage, DEFAULT_TEMP_HOT_PROTECT_MS, DEFAULT_TEMP_MAX_BYTES } from './storage'

const BOT = 'bot-quota01'
const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

/** 将指定路径的访问与修改时间设为给定的毫秒时间戳。 */
async function setMtime(target: string, mtimeMs: number): Promise<void> {
  const sec = mtimeMs / 1000
  await utimes(target, sec, sec)
}

/** 在指定路径写入固定字节数的填充数据并设置 mtime。 */
async function writeSizedFile(target: string, bytes: number, mtimeMs: number): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, Buffer.alloc(bytes, 0x61))
  await setMtime(target, mtimeMs)
}

describe('BotStorage sweepTemp 体积配额与热保护', () => {
  let tmpDir: string
  let storage: BotStorage
  let root: string
  let tempDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-temp-quota-'))
    storage = new BotStorage(tmpDir, () => {})
    root = await storage.ensureWorkspace(BOT)
    tempDir = path.join(root, 'tmp')
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('导出合理的默认配额与热保护常量', () => {
    expect(DEFAULT_TEMP_MAX_BYTES).toBe(256 * 1024 * 1024)
    expect(DEFAULT_TEMP_HOT_PROTECT_MS).toBe(10 * 60 * 1000)
  })

  it('超过 keepMs 的过期条目照常清理，清理后未超配额时不误删未过期条目', async () => {
    const now = Date.now()
    // 超过 7 天的过期文件与目录
    await writeSizedFile(path.join(tempDir, 'expired.log'), 2000, now - 8 * DAY_MS)
    await writeSizedFile(path.join(tempDir, 'expired-dir', 'a.bin'), 2000, now - 8 * DAY_MS)
    await setMtime(path.join(tempDir, 'expired-dir'), now - 8 * DAY_MS)
    // 未过期但在热保护窗之外的冷文件，总计 1500 B（清理过期后 <= 2000 B 配额）
    await writeSizedFile(path.join(tempDir, 'keep-a.bin'), 700, now - 3 * DAY_MS)
    await writeSizedFile(path.join(tempDir, 'keep-b.bin'), 800, now - 2 * DAY_MS)
    // notes 目录下的旧文件不受影响
    await writeSizedFile(path.join(root, 'notes', 'old.md'), 100, now - 30 * DAY_MS)

    const removed = await storage.sweepTemp(BOT, now, BOT_SPACE_TEMP_KEEP_MS, 'darwin', {
      maxBytes: 2000,
    })

    expect(removed).toBe(2)
    expect((await readdir(tempDir)).sort()).toEqual(['keep-a.bin', 'keep-b.bin'])
    expect(await readdir(path.join(root, 'notes'))).toEqual(['old.md'])
  })

  it('未过期但总字节超配额时按有效 mtime 从旧到新 LRU 淘汰直至 <= maxBytes', async () => {
    const now = Date.now()
    await writeSizedFile(path.join(tempDir, 'f1-oldest.bin'), 1000, now - 4 * HOUR_MS)
    await writeSizedFile(path.join(tempDir, 'f2-older.bin'), 1000, now - 3 * HOUR_MS)
    await writeSizedFile(path.join(tempDir, 'f3-newer.bin'), 1000, now - 2 * HOUR_MS)
    await writeSizedFile(path.join(tempDir, 'f4-newest.bin'), 1000, now - 1 * HOUR_MS)

    const removed = await storage.sweepTemp(BOT, now, BOT_SPACE_TEMP_KEEP_MS, 'darwin', {
      maxBytes: 2000,
    })

    expect(removed).toBe(2)
    expect((await readdir(tempDir)).sort()).toEqual(['f3-newer.bin', 'f4-newest.bin'])
  })

  it('同时存在过期条目与剩余超配额条目时分两阶段清理并返回总移除数', async () => {
    const now = Date.now()
    await writeSizedFile(path.join(tempDir, 'expired.bin'), 1000, now - 9 * DAY_MS)
    await writeSizedFile(path.join(tempDir, 'cold-old.bin'), 1200, now - 5 * HOUR_MS)
    await writeSizedFile(path.join(tempDir, 'cold-new.bin'), 1200, now - 1 * HOUR_MS)

    const removed = await storage.sweepTemp(BOT, now, BOT_SPACE_TEMP_KEEP_MS, 'darwin', {
      maxBytes: 1500,
    })

    expect(removed).toBe(2)
    expect(await readdir(tempDir)).toEqual(['cold-new.bin'])
  })

  it('保护 10 分钟热保护窗口内的文件不被体积配额误删', async () => {
    const now = Date.now()
    // 5 分钟前刚写入的热文件，自身已超过 maxBytes
    await writeSizedFile(path.join(tempDir, 'hot-artifact.apk'), 3000, now - 5 * MINUTE_MS)
    // 1 小时前的冷文件应被正常淘汰
    await writeSizedFile(path.join(tempDir, 'cold-old.log'), 1000, now - 1 * HOUR_MS)

    const removed = await storage.sweepTemp(BOT, now, BOT_SPACE_TEMP_KEEP_MS, 'darwin', {
      maxBytes: 1500,
    })

    expect(removed).toBe(1)
    expect(await readdir(tempDir)).toEqual(['hot-artifact.apk'])

    // 仅剩热文件时再次触发清理，零误删
    const secondRemoved = await storage.sweepTemp(BOT, now, BOT_SPACE_TEMP_KEEP_MS, 'darwin', {
      maxBytes: 1500,
    })
    expect(secondRemoved).toBe(0)
    expect(await readdir(tempDir)).toEqual(['hot-artifact.apk'])
  })

  it('保护含刚写入子文件的嵌套目录，即使顶层目录自身 mtime 较旧', async () => {
    const now = Date.now()
    // 顶层与中间目录 mtime 均较旧（3 小时前），但最深层文件是 2 分钟前刚写入的热产物
    const activeDir = path.join(tempDir, 'active-build')
    const subDir = path.join(activeDir, 'outputs', 'apk')
    await writeSizedFile(path.join(subDir, 'app-debug.apk'), 2000, now - 2 * MINUTE_MS)
    await setMtime(subDir, now - 3 * HOUR_MS)
    await setMtime(path.join(activeDir, 'outputs'), now - 3 * HOUR_MS)
    await setMtime(activeDir, now - 3 * HOUR_MS)

    // 另一冷文件虽然比 activeDir 顶层 mtime 新（30 分钟前），但处于冷区应被淘汰
    await writeSizedFile(path.join(tempDir, 'cold.log'), 1500, now - 30 * MINUTE_MS)

    const removed = await storage.sweepTemp(BOT, now, BOT_SPACE_TEMP_KEEP_MS, 'darwin', {
      maxBytes: 2500,
    })

    expect(removed).toBe(1)
    expect(await readdir(tempDir)).toEqual(['active-build'])
  })

  it('嵌套子目录的真实字节数准确计入配额，按内部最新 mtime 排序并整目录淘汰', async () => {
    const now = Date.now()
    // dir-a 顶层目录 5 小时前创建，但内部文件 20 分钟前刚更新（较新）
    const dirA = path.join(tempDir, 'dir-a')
    await writeSizedFile(path.join(dirA, 'nested', 'part1.bin'), 1000, now - 20 * MINUTE_MS)
    await writeSizedFile(path.join(dirA, 'nested', 'part2.bin'), 1000, now - 2 * HOUR_MS)
    await setMtime(path.join(dirA, 'nested'), now - 5 * HOUR_MS)
    await setMtime(dirA, now - 5 * HOUR_MS)

    // dir-b 顶层目录 1 小时前，内部文件均为 1 小时前（比 dir-a 有效 mtime 更旧）
    const dirB = path.join(tempDir, 'dir-b')
    await writeSizedFile(path.join(dirB, 'deep', 'blob1.bin'), 1200, now - 1 * HOUR_MS)
    await writeSizedFile(path.join(dirB, 'deep', 'blob2.bin'), 1300, now - 1 * HOUR_MS)
    await setMtime(path.join(dirB, 'deep'), now - 1 * HOUR_MS)
    await setMtime(dirB, now - 1 * HOUR_MS)

    // 总计 4500 B > maxBytes(2500 B)，应整目录淘汰有效时间更旧的 dir-b（2500 B），剩 dir-a（2000 B）
    const removed = await storage.sweepTemp(BOT, now, BOT_SPACE_TEMP_KEEP_MS, 'darwin', {
      maxBytes: 2500,
    })

    expect(removed).toBe(1)
    expect(await readdir(tempDir)).toEqual(['dir-a'])
  })

  it('绝不跟随符号链接计算体积，也不删除软链接指向的外部目标', async () => {
    const now = Date.now()
    const outsideDir = path.join(tmpDir, 'outside-secret')
    await mkdir(outsideDir, { recursive: true })
    const outsideFile = path.join(outsideDir, 'large.bin')
    await writeFile(outsideFile, Buffer.alloc(20_000, 0x7a))

    // 在 tmp 顶层放一个指向外部大目录的冷软链接、一个悬空软链接，并在子目录中也放一个指向外部的软链接
    const topLink = path.join(tempDir, 'ext-link')
    await symlink(outsideDir, topLink)
    const danglingLink = path.join(tempDir, 'dangling-link')
    await symlink(path.join(tmpDir, 'does-not-exist'), danglingLink)
    const nestedDir = path.join(tempDir, 'nested-with-link')
    await writeSizedFile(path.join(nestedDir, 'local.bin'), 500, now - 2 * HOUR_MS)
    await symlink(outsideDir, path.join(nestedDir, 'inner-link'))
    await setMtime(nestedDir, now - 2 * HOUR_MS)

    // 1. 仅统计本地真实文件 500 B <= maxBytes(1000 B)，不得因外部 20 KB 触发淘汰
    const notExceeded = await storage.sweepTemp(BOT, now, BOT_SPACE_TEMP_KEEP_MS, 'darwin', {
      maxBytes: 1000,
      hotProtectMs: 0,
    })
    expect(notExceeded).toBe(0)
    expect((await readdir(tempDir)).sort()).toEqual([
      'dangling-link',
      'ext-link',
      'nested-with-link',
    ])

    // 2. 增加本地冷文件使真实体积超配额，将最旧的嵌套目录（含软链接）淘汰后外部目录必须完好
    await writeSizedFile(path.join(tempDir, 'newer.bin'), 800, now - 30 * MINUTE_MS)
    const later = now + 1 * HOUR_MS
    const evicted = await storage.sweepTemp(BOT, later, BOT_SPACE_TEMP_KEEP_MS, 'darwin', {
      maxBytes: 900,
    })

    expect(evicted).toBe(1)
    expect((await readdir(tempDir)).sort()).toEqual(['dangling-link', 'ext-link', 'newer.bin'])
    expect((await readFile(outsideFile)).byteLength).toBe(20_000)

    // 3. 当顶层软链接与悬空软链接作为冷条目被阶段 2 淘汰时，仅移除链接本身，绝不删外部目标
    await writeSizedFile(path.join(tempDir, 'after-link.bin'), 800, later - 20 * MINUTE_MS)
    await setMtime(path.join(tempDir, 'newer.bin'), later - 30 * MINUTE_MS)
    const evictedWithLink = await storage.sweepTemp(BOT, later, BOT_SPACE_TEMP_KEEP_MS, 'darwin', {
      maxBytes: 800,
    })
    expect(evictedWithLink).toBe(3)
    expect(await readdir(tempDir)).toEqual(['after-link.bin'])
    expect(await readdir(outsideDir)).toEqual(['large.bin'])
    expect((await readFile(outsideFile)).byteLength).toBe(20_000)

    // 4. tmp 目录本身被替换为符号链接时，安全跳过不触碰外部目录
    await rm(tempDir, { recursive: true, force: true })
    await symlink(outsideDir, tempDir)
    const skipped = await storage.sweepTemp(BOT, later, BOT_SPACE_TEMP_KEEP_MS, 'darwin', {
      maxBytes: 0,
      hotProtectMs: 0,
    })
    expect(skipped).toBe(0)
    expect(await readdir(outsideDir)).toEqual(['large.bin'])
  })

  it('未超配额（含恰好等于 maxBytes 边界）时零误删', async () => {
    const now = Date.now()
    await writeSizedFile(path.join(tempDir, 'a.bin'), 600, now - 3 * DAY_MS)
    await writeSizedFile(path.join(tempDir, 'sub', 'b.bin'), 400, now - 2 * DAY_MS)
    await setMtime(path.join(tempDir, 'sub'), now - 2 * DAY_MS)

    const removed = await storage.sweepTemp(BOT, now, BOT_SPACE_TEMP_KEEP_MS, 'darwin', {
      maxBytes: 1000,
    })

    expect(removed).toBe(0)
    expect((await readdir(tempDir)).sort()).toEqual(['a.bin', 'sub'])
  })

  it('单个冷条目因权限异常无法删除时安全降级并继续淘汰后续条目', async () => {
    // root 用户不受目录只读权限拦截，跳过权限模拟断言。
    if (typeof process.getuid === 'function' && process.getuid() === 0) return

    const now = Date.now()
    const lockedDir = path.join(tempDir, 'locked-oldest')
    await writeSizedFile(path.join(lockedDir, 'stuck.bin'), 1000, now - 4 * HOUR_MS)
    await setMtime(lockedDir, now - 4 * HOUR_MS)

    await writeSizedFile(path.join(tempDir, 'removable-next.bin'), 1000, now - 2 * HOUR_MS)
    await writeSizedFile(path.join(tempDir, 'keep-newest.bin'), 500, now - 1 * HOUR_MS)

    // 去除目录写权限，使递归删除其内部文件时触发 EACCES
    await chmod(lockedDir, 0o555)
    try {
      const removed = await storage.sweepTemp(BOT, now, BOT_SPACE_TEMP_KEEP_MS, 'darwin', {
        maxBytes: 1500,
      })

      // locked-oldest 删除失败不应阻塞循环，removable-next.bin 仍被成功淘汰使总占用降至 1500 B
      expect(removed).toBe(1)
      expect((await readdir(tempDir)).sort()).toEqual(['keep-newest.bin', 'locked-oldest'])
    } finally {
      await chmod(lockedDir, 0o700).catch(() => {})
    }
  })
})
