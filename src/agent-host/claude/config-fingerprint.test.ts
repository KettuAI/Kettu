import { chmod, mkdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { tempFolder } from '../testing/temp'
import {
  claudeProjectConfigFiles,
  claudeUserConfigFiles,
  fingerprintClaudeProjectConfig,
  fingerprintClaudeUserConfig,
  resolveClaudeConfigDir,
} from './config-fingerprint'

const PLATFORM =
  process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'

describe('claude config fingerprint helpers', () => {
  it('按 chosen > CLAUDE_CONFIG_DIR > ~/.claude 优先级解析用户配置目录', () => {
    const defaultDir = resolveClaudeConfigDir({
      getEnv: () => undefined,
      home: '/Users/ada',
      platform: 'darwin',
    })
    expect(defaultDir).toBe('/Users/ada/.claude')

    const fromEnvAbs = resolveClaudeConfigDir({
      getEnv: (name) => (name === 'CLAUDE_CONFIG_DIR' ? '/opt/claude-work' : undefined),
      home: '/Users/ada',
      platform: 'darwin',
    })
    expect(fromEnvAbs).toBe('/opt/claude-work')

    const fromEnvRel = resolveClaudeConfigDir({
      getEnv: (name) => (name === 'CLAUDE_CONFIG_DIR' ? 'custom-claude' : undefined),
      home: '/Users/ada',
      platform: 'darwin',
    })
    expect(fromEnvRel).toBe('/Users/ada/custom-claude')

    const fromChosen = resolveClaudeConfigDir({
      getEnv: (name) => (name === 'CLAUDE_CONFIG_DIR' ? '/opt/claude-work' : undefined),
      home: '/Users/ada',
      platform: 'darwin',
      chosen: '/Users/ada/claude-account-2',
    })
    expect(fromChosen).toBe('/Users/ada/claude-account-2')

    const { configDir, files } = claudeUserConfigFiles({
      getEnv: () => undefined,
      home: 'C:\\Users\\Ada',
      platform: 'win32',
      chosen: 'D:\\ClaudeProfiles\\Work',
    })
    expect(configDir).toBe('D:\\ClaudeProfiles\\Work')
    expect(files).toEqual([
      'D:\\ClaudeProfiles\\Work\\settings.json',
      'D:\\ClaudeProfiles\\Work\\settings.local.json',
    ])
  })

  it('在配置文件不存在、新建、修改与删除时输出稳定可辨别的指纹', async () => {
    const home = await tempFolder('kettu-claude-fp-basic-')
    const configDir = path.join(home, '.claude')
    const opts = {
      getEnv: () => undefined,
      home,
      platform: PLATFORM,
    } as const

    // 目录尚不存在时安全降级
    const missing1 = await fingerprintClaudeUserConfig(opts)
    const missing2 = await fingerprintClaudeUserConfig(opts)
    expect(missing1.exists).toBe(false)
    expect(missing1.latestMtimeMs).toBe(0)
    expect(missing1.fingerprint).toBe(missing2.fingerprint)

    await mkdir(configDir, { recursive: true })
    const settingsFile = path.join(configDir, 'settings.json')
    const localFile = path.join(configDir, 'settings.local.json')

    await writeFile(settingsFile, JSON.stringify({ modelPicker: { options: ['a'] } }), 'utf8')
    const created = await fingerprintClaudeUserConfig(opts)
    expect(created.exists).toBe(true)
    expect(created.latestMtimeMs).toBeGreaterThan(0)
    expect(created.fingerprint).not.toBe(missing1.fingerprint)

    // 修改 settings.local.json 也会引起指纹变化
    await writeFile(localFile, JSON.stringify({ model: 'opus' }), 'utf8')
    const withLocal = await fingerprintClaudeUserConfig(opts)
    expect(withLocal.fingerprint).not.toBe(created.fingerprint)

    // 删除文件后指纹回到仅含 settings.json 的状态
    await rm(localFile)
    const afterDeleteLocal = await fingerprintClaudeUserConfig(opts)
    expect(afterDeleteLocal.fingerprint).toBe(created.fingerprint)

    // 删除全部配置后回到缺失状态
    await rm(settingsFile)
    const afterDeleteAll = await fingerprintClaudeUserConfig(opts)
    expect(afterDeleteAll.exists).toBe(false)
    expect(afterDeleteAll.fingerprint).toBe(missing1.fingerprint)
  })

  it('即使原子替换或原地覆写保持完全相同的 mtime 与相同字节数，也能准确检出内容变更', async () => {
    const home = await tempFolder('kettu-claude-fp-atomic-')
    const configDir = path.join(home, '.claude')
    await mkdir(configDir, { recursive: true })
    const settingsFile = path.join(configDir, 'settings.json')
    const opts = { getEnv: () => undefined, home, platform: PLATFORM } as const

    const fixedSec = 1_765_000_000
    await writeFile(settingsFile, '{"modelPicker":{"options":["model-a"]}}', 'utf8')
    await utimes(settingsFile, fixedSec, fixedSec)
    const before = await fingerprintClaudeUserConfig(opts)

    // 1. 原子替换：临时文件写入等长新内容，并强行复原与旧文件完全一致的 mtime
    const tmpSameLen = path.join(configDir, 'settings.json.tmp1')
    await writeFile(tmpSameLen, '{"modelPicker":{"options":["model-b"]}}', 'utf8')
    await utimes(tmpSameLen, fixedSec, fixedSec)
    await rename(tmpSameLen, settingsFile)
    const afterAtomicSameLen = await fingerprintClaudeUserConfig(opts)
    expect(afterAtomicSameLen.latestMtimeMs).toBe(before.latestMtimeMs)
    expect(afterAtomicSameLen.fingerprint).not.toBe(before.fingerprint)

    // 2. 原子替换：不同长度但复原完全一致的 mtime
    const tmpDiffLen = path.join(configDir, 'settings.json.tmp2')
    await writeFile(tmpDiffLen, '{"modelPicker":{"options":["model-b","model-c"]}}', 'utf8')
    await utimes(tmpDiffLen, fixedSec, fixedSec)
    await rename(tmpDiffLen, settingsFile)
    const afterAtomicDiffLen = await fingerprintClaudeUserConfig(opts)
    expect(afterAtomicDiffLen.latestMtimeMs).toBe(before.latestMtimeMs)
    expect(afterAtomicDiffLen.fingerprint).not.toBe(afterAtomicSameLen.fingerprint)

    // 3. 原地覆写等长内容并复原相同 mtime（连 inode 也不变）
    const inoBefore = (await stat(settingsFile, { bigint: true })).ino
    await writeFile(settingsFile, '{"modelPicker":{"options":["model-x","model-y"]}}', 'utf8')
    await utimes(settingsFile, fixedSec, fixedSec)
    const inoAfter = (await stat(settingsFile, { bigint: true })).ino
    expect(inoAfter).toBe(inoBefore)
    const afterInPlace = await fingerprintClaudeUserConfig(opts)
    expect(afterInPlace.fingerprint).not.toBe(afterAtomicDiffLen.fingerprint)

    // 4. 仅变更 mtime 但内容未变时，指纹保持稳定不误报
    await utimes(settingsFile, fixedSec + 120, fixedSec + 120)
    const afterTouchOnly = await fingerprintClaudeUserConfig(opts)
    expect(afterTouchOnly.fingerprint).toBe(afterInPlace.fingerprint)
  })

  it('不同 CLAUDE_CONFIG_DIR 或 chosen 配置目录产生独立指纹且互不干扰', async () => {
    const root = await tempFolder('kettu-claude-fp-dirs-')
    const home = path.join(root, 'home')
    const dirA = path.join(root, 'account-a')
    const dirB = path.join(root, 'account-b')
    await mkdir(dirA, { recursive: true })
    await mkdir(dirB, { recursive: true })

    // 即使目录内文件都缺失，不同配置目录本身也具有不同指纹
    const snapA0 = await fingerprintClaudeUserConfig({
      getEnv: () => undefined,
      home,
      platform: PLATFORM,
      chosen: dirA,
    })
    const snapB0 = await fingerprintClaudeUserConfig({
      getEnv: () => undefined,
      home,
      platform: PLATFORM,
      chosen: dirB,
    })
    expect(snapA0.fingerprint).not.toBe(snapB0.fingerprint)

    // 只修改 dirA，dirB 指纹完全不受影响
    await writeFile(path.join(dirA, 'settings.json'), '{"model":"sonnet"}', 'utf8')
    const snapA1 = await fingerprintClaudeUserConfig({
      getEnv: () => undefined,
      home,
      platform: PLATFORM,
      chosen: dirA,
    })
    const snapB1 = await fingerprintClaudeUserConfig({
      getEnv: () => undefined,
      home,
      platform: PLATFORM,
      chosen: dirB,
    })
    expect(snapA1.fingerprint).not.toBe(snapA0.fingerprint)
    expect(snapB1.fingerprint).toBe(snapB0.fingerprint)
  })

  it('检测项目级 .claude/settings.json 与 .claude/settings.local.json 变更', async () => {
    const repo = await tempFolder('kettu-claude-fp-project-')
    expect(claudeProjectConfigFiles(repo, PLATFORM)).toEqual([
      path.join(repo, '.claude', 'settings.json'),
      path.join(repo, '.claude', 'settings.local.json'),
    ])

    const empty = await fingerprintClaudeProjectConfig(repo, PLATFORM)
    expect(empty.exists).toBe(false)

    await mkdir(path.join(repo, '.claude'), { recursive: true })
    const projectSettings = path.join(repo, '.claude', 'settings.json')
    const projectLocal = path.join(repo, '.claude', 'settings.local.json')
    await writeFile(projectSettings, '{"model":"haiku"}', 'utf8')
    const afterSettings = await fingerprintClaudeProjectConfig(repo, PLATFORM)
    expect(afterSettings.exists).toBe(true)
    expect(afterSettings.fingerprint).not.toBe(empty.fingerprint)

    await writeFile(projectLocal, '{"availableModels":["opus"]}', 'utf8')
    const afterLocal = await fingerprintClaudeProjectConfig(repo, PLATFORM)
    expect(afterLocal.fingerprint).not.toBe(afterSettings.fingerprint)
  })

  it('遇到同名目录或权限拒绝时安全降级且不抛出异常', async () => {
    const home = await tempFolder('kettu-claude-fp-errors-')
    const configDir = path.join(home, '.claude')
    await mkdir(path.join(configDir, 'settings.json'), { recursive: true })
    const opts = { getEnv: () => undefined, home, platform: PLATFORM } as const

    // settings.json 实际是个目录，应安全降级为 other 条目而不抛 EISDIR
    const dirSnap = await fingerprintClaudeUserConfig(opts)
    expect(dirSnap.exists).toBe(true)
    expect(dirSnap.fingerprint).toBeTruthy()

    // 在非 Windows 且非 root 环境下测试不可读文件的安全降级
    if (
      process.platform !== 'win32' &&
      typeof process.getuid === 'function' &&
      process.getuid() !== 0
    ) {
      const localFile = path.join(configDir, 'settings.local.json')
      await writeFile(localFile, '{"model":"sonnet"}', 'utf8')
      await chmod(localFile, 0o000)
      try {
        const unreadableSnap = await fingerprintClaudeUserConfig(opts)
        expect(unreadableSnap.exists).toBe(true)
        expect(unreadableSnap.fingerprint).not.toBe(dirSnap.fingerprint)
      } finally {
        await chmod(localFile, 0o600)
      }
    }
  })
})
