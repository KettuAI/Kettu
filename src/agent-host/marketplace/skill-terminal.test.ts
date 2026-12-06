import { lstat, mkdir, mkdtemp, readlink, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { MarketSkill } from '@shared/marketplace'
import type { AgentId } from '@shared/thread'
import { SkillTerminalService, skillTerminalLedgerFile } from './skill-terminal'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-skill-terminal-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeSkill(id: string, name: string, overrides: Partial<MarketSkill> = {}): MarketSkill {
  return {
    id,
    name,
    description: `${name} description`,
    source: 'local',
    origin: `/tmp/${name}`,
    version: null,
    agents: 'all',
    on: true,
    ...overrides,
  }
}

describe('SkillTerminalService — 终端目录受管软链同步', () => {
  it('开启同步创建软链，技能变更自动增量更新，关闭后精准移除且保留用户自有目录', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const dataPath = path.join(root, 'data')
    const storeRoot = path.join(dataPath, 'skills')
    const claudeSkillsDir = path.join(home, '.claude', 'skills')

    // 准备托管技能目录（alpha 与 beta）
    const alphaDir = path.join(storeRoot, 's-alpha', 'alpha')
    const betaDir = path.join(storeRoot, 's-beta', 'beta')
    await mkdir(alphaDir, { recursive: true })
    await mkdir(betaDir, { recursive: true })
    await writeFile(path.join(alphaDir, 'SKILL.md'), '---\nname: alpha\n---\nAlpha')
    await writeFile(path.join(betaDir, 'SKILL.md'), '---\nname: beta\n---\nBeta')

    // 在用户 ~/.claude/skills 中预先放一个用户自有的同名目录 beta（严禁被覆盖或删除！）
    const userBetaDir = path.join(claudeSkillsDir, 'beta')
    await mkdir(userBetaDir, { recursive: true })
    await writeFile(path.join(userBetaDir, 'SKILL.md'), 'User own beta')

    let skills: MarketSkill[] = [
      makeSkill('s-alpha', 'alpha'),
      makeSkill('s-beta', 'beta'),
    ]

    const service = new SkillTerminalService({
      log: () => {},
      ledger: skillTerminalLedgerFile(dataPath, () => {}),
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      home,
      storeRoot,
      agents: () => ['claude-code'],
      configFolder: (id) => (id === 'claude-code' ? path.join(home, '.claude') : null),
      skills: () => skills,
      skillDir: (skill) => path.join(storeRoot, skill.id, skill.name),
    })

    // 1. 初始关闭状态
    const initial = await service.rows()
    expect(initial).toHaveLength(1)
    expect(initial[0]).toMatchObject({
      agentId: 'claude-code',
      on: false,
      syncedCount: 0,
      conflicts: [],
    })

    // 2. 开启同步：alpha 成功建软链，beta 因用户已有真实目录被安全跳过并记入 conflicts
    const enabled = await service.setEnabled('claude-code', true)
    expect(enabled[0]).toMatchObject({
      agentId: 'claude-code',
      on: true,
      syncedCount: 1,
      conflicts: ['beta'],
      error: null,
    })

    const alphaLink = path.join(claudeSkillsDir, 'alpha')
    expect((await lstat(alphaLink)).isSymbolicLink()).toBe(true)
    expect(path.resolve(path.dirname(alphaLink), await readlink(alphaLink))).toBe(
      path.resolve(alphaDir),
    )
    expect(await service.isManagedPath(alphaLink)).toBe(true)
    // 用户原 beta 目录完好无损且不是软链
    expect((await lstat(userBetaDir)).isSymbolicLink()).toBe(false)
    expect((await lstat(userBetaDir)).isDirectory()).toBe(true)

    // 3. 停用 alpha 技能后自动增量清理软链
    skills = [makeSkill('s-alpha', 'alpha', { on: false }), makeSkill('s-beta', 'beta')]
    const afterDisableSkill = await service.sync()
    expect(afterDisableSkill[0]!.syncedCount).toBe(0)
    await expect(lstat(alphaLink)).rejects.toThrow()

    // 4. 重新启用 alpha 后再次建链，然后关闭终端同步：精准清理 alpha 软链，用户自有 beta 纹丝不动
    skills = [makeSkill('s-alpha', 'alpha', { on: true }), makeSkill('s-beta', 'beta')]
    await service.sync()
    expect((await lstat(alphaLink)).isSymbolicLink()).toBe(true)

    const disabled = await service.setEnabled('claude-code', false)
    expect(disabled[0]).toMatchObject({
      agentId: 'claude-code',
      on: false,
      syncedCount: 0,
      conflicts: [],
    })
    await expect(lstat(alphaLink)).rejects.toThrow()
    expect((await lstat(userBetaDir)).isDirectory()).toBe(true)
  })

  it('多个 Agent 共享同一目录（~/.agents/skills）时关闭一个不误删另一个正在使用的软链', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const dataPath = path.join(root, 'data')
    const storeRoot = path.join(dataPath, 'skills')
    const sharedDir = path.join(home, '.agents', 'skills')

    const gammaDir = path.join(storeRoot, 's-gamma', 'gamma')
    await mkdir(gammaDir, { recursive: true })
    await writeFile(path.join(gammaDir, 'SKILL.md'), '---\nname: gamma\n---\nGamma')

    const agents: AgentId[] = ['codex', 'codex~work']
    const service = new SkillTerminalService({
      log: () => {},
      ledger: skillTerminalLedgerFile(dataPath, () => {}),
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      home,
      storeRoot,
      agents: () => agents,
      configFolder: () => null,
      skills: () => [makeSkill('s-gamma', 'gamma')],
      skillDir: (skill) => path.join(storeRoot, skill.id, skill.name),
    })

    await service.setEnabled('codex', true)
    await service.setEnabled('codex~work', true)

    const linkPath = path.join(sharedDir, 'gamma')
    expect((await lstat(linkPath)).isSymbolicLink()).toBe(true)

    // 关闭第一个 codex：因为 codex~work 仍开启，物理软链保留
    await service.setEnabled('codex', false)
    expect((await lstat(linkPath)).isSymbolicLink()).toBe(true)

    // 再关闭 codex~work：物理软链彻底清除
    await service.setEnabled('codex~work', false)
    await expect(lstat(linkPath)).rejects.toThrow()
  })
})
