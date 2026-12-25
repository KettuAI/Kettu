// Skills 终端目录受管软链同步服务：
// 按 Agent 可选开启，将 Kettu 托管库中启用的 Skills 以目录软链形式同步到对应终端 CLI 的 skills 目录；
// 严格遵守安全防覆盖铁律：绝不覆盖或删除非 Kettu 创建的用户原有目录/文件；关闭开关即精准移除 Kettu 创建的软链并还原。

import { lstat, mkdir, readlink, realpath, rm, stat, symlink } from 'node:fs/promises'
import path from 'node:path'
import type { MarketSkill } from '@shared/marketplace'
import type { Platform } from '@shared/platform'
import type { SkillTerminalRow } from '@shared/skill-terminal'
import { harnessOf, type AgentId } from '@shared/thread'
import { JsonFile, type LogFn } from '../storage'
import { skillFor } from './skills'

/** 单个 Agent 的受管软链账本记录。 */
interface TargetLedger {
  on: boolean
  dir: string
  /** 由 Kettu 创建的软链映射：skillName -> 目标托管技能目录绝对路径。 */
  links: Record<string, string>
  since: number
}

interface SkillTerminalLedger {
  version: 1
  agents: Record<string, TargetLedger>
}

export interface SkillTerminalDeps {
  /** The settings could not be read, so what they do not name is not gone. */
  settingsUnread?(): boolean
  log: LogFn
  ledger: JsonFile<SkillTerminalLedger>
  platform: Platform
  home: string
  /** Kettu 托管技能库根目录绝对路径，用于二次核验软链归属。 */
  storeRoot: string
  /** 当前已注册且可用的 Agent 列表。 */
  agents(): AgentId[]
  /** 返回某 Agent 的配置目录（若无则使用默认约定）。 */
  configFolder(agentId: AgentId): string | null
  /** 当前设置中的托管 Skills 列表。 */
  skills(): readonly MarketSkill[]
  /** 计算托管技能在磁盘上的真实目录路径（包含 SKILL.md）。 */
  skillDir(skill: MarketSkill): string
  /** 状态变更后通知客户端刷新。 */
  changed?: () => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseLedger(raw: unknown): SkillTerminalLedger | string {
  if (!isRecord(raw) || !isRecord(raw.agents)) return 'is not an object'
  const agents: Record<string, TargetLedger> = {}
  for (const [id, entry] of Object.entries(raw.agents)) {
    if (!isRecord(entry) || typeof entry.on !== 'boolean' || typeof entry.dir !== 'string') {
      continue
    }
    const links: Record<string, string> = {}
    if (isRecord(entry.links)) {
      for (const [name, target] of Object.entries(entry.links)) {
        if (
          typeof target === 'string' &&
          name.length > 0 &&
          !name.includes('/') &&
          !name.includes('\\')
        ) {
          links[name] = target
        }
      }
    }
    agents[id] = {
      on: entry.on,
      dir: entry.dir,
      links,
      since: typeof entry.since === 'number' ? entry.since : 0,
    }
  }
  return { version: 1, agents }
}

/** 构造持久化受管软链账本文件句柄。 */
export function skillTerminalLedgerFile(
  dataPath: string,
  log: LogFn,
): JsonFile<SkillTerminalLedger> {
  return new JsonFile<SkillTerminalLedger>({
    file: path.join(dataPath, 'state', 'skill-terminal.json'),
    version: 1,
    migrations: {},
    empty: () => ({ version: 1, agents: {} }),
    parse: parseLedger,
    log,
  })
}

/** 根据 Harness 类型和配置目录推导该 Agent 在终端 CLI 下读取 Skills 的目录；不支持目录式 Skills 的返回 null。 */
export function skillTerminalDirFor(
  agentId: AgentId,
  home: string,
  configFolder: string | null,
): string | null {
  switch (harnessOf(agentId)) {
    case 'claude-code':
      return path.join(configFolder ?? path.join(home, '.claude'), 'skills')
    case 'codex':
      return path.join(home, '.agents', 'skills')
    case 'opencode':
      return path.join(configFolder ?? path.join(home, '.config', 'opencode'), 'skills')
    case 'pi':
      return path.join(configFolder ?? path.join(home, '.pi', 'agent'), 'skills')
    default:
      return null
  }
}

/** 检查给定目录条目是否仍是 Kettu 创建并指向目标（或托管库内）的受管软链。 */
async function isOwnedSymlink(
  linkPath: string,
  expectedTarget: string | undefined,
  storeRoot: string,
): Promise<boolean> {
  const st = await lstat(linkPath).catch(() => null)
  if (!st || !st.isSymbolicLink()) return false
  const rawTarget = await readlink(linkPath).catch(() => null)
  if (!rawTarget) return false
  const resolved = path.resolve(path.dirname(linkPath), rawTarget)
  if (expectedTarget && resolved === path.resolve(expectedTarget)) return true
  const storePrefix = path.resolve(storeRoot) + path.sep
  if (resolved.startsWith(storePrefix)) return true
  const real = await realpath(linkPath).catch(() => null)
  return real !== null && path.resolve(real).startsWith(storePrefix)
}

/** 安全校验技能名，防止路径穿越。 */
function isSafeSkillEntryName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('\0')
  )
}

export class SkillTerminalService {
  private loaded: SkillTerminalLedger | null = null
  private loading: Promise<SkillTerminalLedger> | null = null
  private chain: Promise<void> = Promise.resolve()
  private lastConflicts = new Map<AgentId, string[]>()
  private lastErrors = new Map<AgentId, string | null>()

  constructor(private readonly deps: SkillTerminalDeps) {}

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work, work)
    this.chain = run.then(
      () => {},
      () => {},
    )
    return run
  }

  private async ledger(): Promise<SkillTerminalLedger> {
    if (this.loaded) return this.loaded
    this.loading ??= this.deps.ledger.load().then(
      (data) => (this.loaded = data),
      (error: unknown) => {
        this.deps.log('warn', `Could not read skill-terminal ledger: ${(error as Error).message}`)
        return (this.loaded = { version: 1, agents: {} })
      },
    )
    return this.loading
  }

  /** 返回当前主机支持终端目录同步的所有 Agent 及其同步状态。 */
  async rows(): Promise<SkillTerminalRow[]> {
    return this.serialize(async () => {
      const data = await this.ledger()
      return this.buildRows(data)
    })
  }

  /** 开启或关闭指定 Agent 的终端目录受管软链同步；关闭时精准移除 Kettu 创建的软链。 */
  async setEnabled(agentId: AgentId, on: boolean): Promise<SkillTerminalRow[]> {
    return this.serialize(async () => {
      const data = await this.ledger()
      const dir = skillTerminalDirFor(agentId, this.deps.home, this.deps.configFolder(agentId))
      if (!dir) {
        this.lastErrors.set(agentId, 'This agent does not use a local skills directory.')
        return this.buildRows(data)
      }

      const prev = data.agents[agentId]
      data.agents[agentId] = {
        on,
        dir,
        links: prev?.links ?? {},
        since: on ? (prev?.on ? prev.since : Date.now()) : (prev?.since ?? 0),
      }
      await this.reconcileAll(data)
      this.deps.ledger.save(data)
      this.deps.changed?.()
      return this.buildRows(data)
    })
  }

  /** 按当前托管技能库与各 Agent 分配增量同步所有已开启的终端目录。 */
  async sync(): Promise<SkillTerminalRow[]> {
    return this.serialize(async () => {
      const data = await this.ledger()
      await this.reconcileAll(data)
      this.deps.ledger.save(data)
      return this.buildRows(data)
    })
  }

  /** Kettu's links to the skills of these names in every folder that is synced, by their paths. */
  async linked(names: readonly string[]): Promise<string[]> {
    const wanted = new Set(names)
    const { agents } = await this.ledger()
    const links = Object.values(agents).flatMap((entry) =>
      entry.on
        ? Object.keys(entry.links)
            .filter((name) => wanted.has(name))
            .map((name) => path.join(entry.dir, name))
        : [],
    )
    return [...new Set(links)]
  }

  /** 判断某个扫描到的外部目录路径是否是 Kettu 创建的受管软链（避免被 Found elsewhere 重复发现）。 */
  async isManagedPath(folderPath: string): Promise<boolean> {
    return isOwnedSymlink(folderPath, undefined, this.deps.storeRoot)
  }

  private buildRows(data: SkillTerminalLedger): SkillTerminalRow[] {
    const out: SkillTerminalRow[] = []
    for (const agentId of this.deps.agents()) {
      const dir = skillTerminalDirFor(agentId, this.deps.home, this.deps.configFolder(agentId))
      if (!dir) continue
      const entry = data.agents[agentId]
      const on = entry?.on === true
      out.push({
        agentId,
        dir: entry?.dir || dir,
        on,
        syncedCount: on ? Object.keys(entry?.links ?? {}).length : 0,
        conflicts: on ? (this.lastConflicts.get(agentId) ?? []) : [],
        error: this.lastErrors.get(agentId) ?? null,
      })
    }
    return out
  }

  /**
   * 协调所有开启/关闭的目标目录：
   * 若多个 Agent 指向同一目录（如 ~/.agents/skills），会按目录汇总仍在开启中的 Agent 需求，
   * 避免关闭其中一个 Agent 时误删另一个仍开启的 Agent 正在使用的软链。
   */
  private async reconcileAll(data: SkillTerminalLedger): Promise<void> {
    if (this.deps.settingsUnread?.()) return
    const activeAgents = new Set(this.deps.agents())
    const allSkills = this.deps.skills()

    // 预检每个启用技能在磁盘上的真实目录
    const existingSkillDirs = new Map<string, string>()
    for (const skill of allSkills) {
      if (!skill.on || !isSafeSkillEntryName(skill.name)) continue
      const dir = this.deps.skillDir(skill)
      const st = await stat(dir).catch(() => null)
      if (st?.isDirectory()) existingSkillDirs.set(skill.id, dir)
    }

    // 收集所有开启 Agent 各自需要的 (name -> targetDir)
    const wantedByAgent = new Map<AgentId, Map<string, string>>()
    const wantedByDir = new Map<string, Map<string, string>>()

    for (const [id, entry] of Object.entries(data.agents)) {
      const agentId = id as AgentId
      const currentDir = activeAgents.has(agentId)
        ? skillTerminalDirFor(agentId, this.deps.home, this.deps.configFolder(agentId))
        : null
      if (!entry.on || !currentDir) continue
      entry.dir = currentDir

      const wanted = new Map<string, string>()
      for (const skill of allSkills) {
        if (!skillFor(skill, agentId)) continue
        const targetDir = existingSkillDirs.get(skill.id)
        if (!targetDir || wanted.has(skill.name)) continue
        wanted.set(skill.name, targetDir)
      }
      wantedByAgent.set(agentId, wanted)

      const dirKey = path.resolve(currentDir)
      let dirWanted = wantedByDir.get(dirKey)
      if (!dirWanted) {
        dirWanted = new Map()
        wantedByDir.set(dirKey, dirWanted)
      }
      for (const [name, targetDir] of wanted) {
        if (!dirWanted.has(name)) dirWanted.set(name, targetDir)
      }
    }

    // 第一步：清理所有已关闭或不再需要的受管软链（若同目录仍有其他开启 Agent 需要则保留）
    for (const [id, entry] of Object.entries(data.agents)) {
      const agentId = id as AgentId
      const dirKey = path.resolve(entry.dir)
      const sharedWanted = wantedByDir.get(dirKey)
      const agentWanted = wantedByAgent.get(agentId)

      for (const [name, oldTarget] of Object.entries({ ...entry.links })) {
        if (entry.on && agentWanted?.get(name) === oldTarget) continue
        // 只要同一目录还有别的开启 Agent 需要同一个 name，就只从当前 agent 账本移除而不删物理软链
        if (!sharedWanted?.has(name)) {
          const linkPath = path.join(entry.dir, name)
          const owned = await isOwnedSymlink(linkPath, oldTarget, this.deps.storeRoot)
          if (owned) {
            await rm(linkPath, { recursive: true, force: true }).catch((error: unknown) => {
              this.deps.log(
                'warn',
                `Could not remove managed skill link ${linkPath}: ${(error as Error).message}`,
              )
            })
          }
        }
        delete entry.links[name]
      }
      if (!entry.on) {
        this.lastConflicts.delete(agentId)
        this.lastErrors.delete(agentId)
      }
    }

    // 第二步：为每个开启中的 Agent 补齐并更新软链，绝不覆盖用户原有非受管目录/文件
    const linkType = this.deps.platform === 'win32' ? 'junction' : 'dir'
    for (const [agentId, wanted] of wantedByAgent) {
      const entry = data.agents[agentId]!
      const conflicts: string[] = []
      const nextLinks: Record<string, string> = {}
      let err: string | null = null

      try {
        await mkdir(entry.dir, { recursive: true })
        for (const [name, targetDir] of wanted) {
          const linkPath = path.join(entry.dir, name)
          const existing = await lstat(linkPath).catch(() => null)
          if (existing) {
            const owned = await isOwnedSymlink(linkPath, entry.links[name], this.deps.storeRoot)
            if (!owned) {
              // 目录里已有用户自己的真实目录或外部软链：严格保护，绝不覆盖！
              conflicts.push(name)
              continue
            }
            const rawTarget = await readlink(linkPath).catch(() => null)
            const currentResolved = rawTarget
              ? path.resolve(path.dirname(linkPath), rawTarget)
              : null
            if (currentResolved === path.resolve(targetDir)) {
              nextLinks[name] = targetDir
              continue
            }
            await rm(linkPath, { recursive: true, force: true })
          }
          await symlink(targetDir, linkPath, linkType)
          nextLinks[name] = targetDir
        }
      } catch (error) {
        err = (error as Error).message
        this.deps.log('warn', `Skill terminal sync failed for ${agentId}: ${err}`)
      }

      entry.links = nextLinks
      this.lastConflicts.set(agentId, conflicts)
      this.lastErrors.set(agentId, err)
    }
  }
}
