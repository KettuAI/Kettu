// 本机工作区同步数据读写适配器：对接 SettingsStore、ThemeStore、SshVault 及用户目录中的
// 斜杠命令、智能体角色与 Workflow 定义，严格遵守白名单边界，绝不读取或写入任何密钥。

import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import type { SettingsPatch } from '@shared/settings'
import { THEME_ID } from '@shared/themes'
import { writeFileAtomic } from '../json-file'
import type { SettingsStore } from '../settings'
import type { SshVault } from '../ssh-vault'
import type { ThemeStore } from '../themes'
import type { LocalSyncAdapter, SyncApplyBatch } from './manager'
import {
  applyPortableSettings,
  PORTABLE_SETTINGS_KEYS,
  type ExportedSyncItems,
  type LocalCommandRoleInput,
  type LocalSyncInput,
  type LocalThemeInput,
  type LocalWorkflowInput,
  type PortableCommandRoleItem,
  type PortableMcpItem,
  type PortableOptionalItem,
  type PortableSkillItem,
  type PortableThemeItem,
  type PortableWorkflowItem,
} from './provider'

const FILE_MODE = 0o600
const SAFE_NAME_RE = /^[a-zA-Z0-9._-]+$/

export interface DesktopLocalSyncAdapterDeps {
  userDataPath: string
  settings: SettingsStore
  themes?: ThemeStore
  sshVault?: SshVault
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sanitizeFileStem(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^\.+/, '')
  return cleaned.length > 0 && SAFE_NAME_RE.test(cleaned) ? cleaned.slice(0, 120) : 'item'
}

/** 读取指定目录下的纯文本 Markdown 文件作为命令或角色条目。 */
async function readMarkdownDir(
  dir: string,
  kind: 'command' | 'role',
): Promise<LocalCommandRoleInput[]> {
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return []
  }
  const out: LocalCommandRoleInput[] = []
  for (const name of entries) {
    if (!name.endsWith('.md') || !SAFE_NAME_RE.test(name)) continue
    try {
      const content = await readFile(join(dir, name), 'utf8')
      const stem = name.slice(0, -3)
      out.push({
        id: stem,
        kind,
        name: stem,
        content,
      })
    } catch {
      // 单文件读取失败不影响其余条目导出
    }
  }
  return out
}

/** 读取用户自建 Workflow 定义文件（YAML/Markdown）。 */
async function readWorkflowsDir(dir: string): Promise<LocalWorkflowInput[]> {
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return []
  }
  const out: LocalWorkflowInput[] = []
  for (const name of entries) {
    if (!(name.endsWith('.yaml') || name.endsWith('.yml') || name.endsWith('.md'))) continue
    if (!SAFE_NAME_RE.test(name)) continue
    try {
      const content = await readFile(join(dir, name), 'utf8')
      const stem = name.replace(/\.(?:ya?ml|md)$/, '')
      out.push({
        id: stem,
        name: stem,
        content,
        source: { kind: 'custom' },
      })
    } catch {
      // 跳过无法读取的文件
    }
  }
  return out
}

/** 根据便携设置变更集合构建合法的 `SettingsPatch`（仅触碰白名单键）。 */
function buildPortableSettingsPatch(
  current: Record<string, unknown>,
  portable: Record<string, unknown>,
): SettingsPatch {
  const next = applyPortableSettings(current, portable)
  const patch: Record<string, unknown> = {}
  const portableSet = new Set<string>(PORTABLE_SETTINGS_KEYS)

  for (const key of Object.keys(portable)) {
    if (!portableSet.has(key)) continue
    const dot = key.indexOf('.')
    if (dot < 0) {
      patch[key] = next[key]
      continue
    }
    const section = key.slice(0, dot)
    const field = key.slice(dot + 1)
    const nextSection = next[section]
    if (!isRecord(nextSection) || !Object.hasOwn(nextSection, field)) continue
    const bucket = isRecord(patch[section]) ? (patch[section] as Record<string, unknown>) : {}
    bucket[field] = nextSection[field]
    patch[section] = bucket
  }

  return patch as SettingsPatch
}

/**
 * 桌面端工作区同步适配器：在主进程内读写便携配置、主题、MCP/Skill 脱敏清单、
 * 命令/角色、Workflow 与 SSH 书签元数据。
 */
export class DesktopLocalSyncAdapter implements LocalSyncAdapter {
  private readonly themesDir: string
  private readonly commandsDir: string
  private readonly rolesDir: string
  private readonly workflowsDir: string

  constructor(private readonly deps: DesktopLocalSyncAdapterDeps) {
    this.themesDir = join(deps.userDataPath, 'themes')
    this.commandsDir = join(deps.userDataPath, 'commands')
    this.rolesDir = join(deps.userDataPath, 'roles')
    this.workflowsDir = join(deps.userDataPath, 'workflows')
  }

  async readLocalInput(): Promise<LocalSyncInput> {
    const file = this.deps.settings.get()
    const installedThemes = this.deps.themes?.state().installed ?? []
    const themes: LocalThemeInput[] = installedThemes
      .filter((entry) => !entry.plugin)
      .map((entry) => ({
        id: entry.id,
        theme: entry.theme,
      }))

    const [commands, roles, workflows] = await Promise.all([
      readMarkdownDir(this.commandsDir, 'command'),
      readMarkdownDir(this.rolesDir, 'role'),
      readWorkflowsDir(this.workflowsDir),
    ])

    const sshBookmarks = this.deps.sshVault ? this.deps.sshVault.snapshot().servers : []

    return {
      settings: file,
      themes,
      skills: {
        disabledBuiltinSkills: file.marketplace.disabledBuiltinSkills ?? [],
        refs: file.marketplace.skills,
      },
      mcp: {
        kettuBuiltin: {
          off: file.mcp.kettu.off,
          disabledGroups: file.mcp.kettu.disabledGroups,
          disabledTools: file.mcp.kettu.disabledTools,
        },
        servers: file.marketplace.mcp,
      },
      workflows,
      commandsRoles: [...commands, ...roles],
      optional: {
        sshBookmarks,
      },
    }
  }

  async applyRemoteChanges(batch: SyncApplyBatch): Promise<void> {
    const current = this.deps.settings.get()
    const settingsPatch: Record<string, unknown> = buildPortableSettingsPatch(
      current as unknown as Record<string, unknown>,
      batch.settings,
    ) as Record<string, unknown>

    let nextMcpServers: MarketServer[] | null = null
    let nextSkillRefs: MarketSkill[] | null = null
    let nextDisabledBuiltinSkills: string[] | null = null
    let nextKettuMcp: SettingsPatch['mcp'] | null = null
    let themesTouched = false

    const ensureMcpServers = (): MarketServer[] => {
      if (!nextMcpServers) nextMcpServers = structuredClone(current.marketplace.mcp)
      return nextMcpServers
    }
    const ensureSkillRefs = (): MarketSkill[] => {
      if (!nextSkillRefs) nextSkillRefs = structuredClone(current.marketplace.skills)
      return nextSkillRefs
    }

    for (const upsert of batch.upserts) {
      if (upsert.domain === 'themes') {
        const themeItem = upsert.value as PortableThemeItem
        if (themeItem.kind === 'custom' && THEME_ID.test(themeItem.id)) {
          await mkdir(this.themesDir, { recursive: true })
          await writeFileAtomic(
            join(this.themesDir, `${themeItem.id}.json`),
            `${JSON.stringify(themeItem.theme, null, 2)}\n`,
            FILE_MODE,
          )
          themesTouched = true
        }
        continue
      }

      if (upsert.domain === 'commands-roles') {
        const item = upsert.value as PortableCommandRoleItem
        const targetDir = item.kind === 'role' ? this.rolesDir : this.commandsDir
        await mkdir(targetDir, { recursive: true })
        await writeFileAtomic(
          join(targetDir, `${sanitizeFileStem(item.name)}.md`),
          item.content,
          FILE_MODE,
        )
        continue
      }

      if (upsert.domain === 'workflows') {
        const wf = upsert.value as PortableWorkflowItem
        await mkdir(this.workflowsDir, { recursive: true })
        await writeFileAtomic(
          join(this.workflowsDir, `${sanitizeFileStem(wf.id || wf.name)}.yaml`),
          wf.content,
          FILE_MODE,
        )
        continue
      }

      if (upsert.domain === 'mcp') {
        const mcpItem = upsert.value as PortableMcpItem
        if (mcpItem.kind === 'kettu_builtin') {
          nextKettuMcp = {
            kettu: {
              off: [...mcpItem.off],
              disabledGroups: [...mcpItem.disabledGroups],
              disabledTools: [...mcpItem.disabledTools],
            },
          }
        } else if (mcpItem.kind === 'server') {
          const list = ensureMcpServers()
          const nextEntry: MarketServer = {
            id: mcpItem.id,
            name: mcpItem.name,
            title: mcpItem.title,
            source: mcpItem.source,
            version: mcpItem.version,
            spec: structuredClone(mcpItem.spec),
            agents: mcpItem.agents === 'all' ? 'all' : [...mcpItem.agents],
            on: mcpItem.on,
            ...(mcpItem.run !== undefined ? { run: mcpItem.run } : {}),
            ...(mcpItem.toolsOff !== undefined ? { toolsOff: [...mcpItem.toolsOff] } : {}),
            ...(mcpItem.terminal !== undefined ? { terminal: mcpItem.terminal } : {}),
          }
          const idx = list.findIndex((s) => s.id === nextEntry.id)
          if (idx >= 0) list[idx] = nextEntry
          else list.push(nextEntry)
        }
        continue
      }

      if (upsert.domain === 'skills') {
        const skillItem = upsert.value as PortableSkillItem
        if (skillItem.kind === 'builtin_disabled') {
          nextDisabledBuiltinSkills = [...skillItem.disabledBuiltinSkills]
        } else if (skillItem.kind === 'ref') {
          const list = ensureSkillRefs()
          const nextEntry: MarketSkill = {
            id: skillItem.id,
            name: skillItem.name,
            description: skillItem.description,
            source: skillItem.source,
            origin: skillItem.origin,
            version: skillItem.version,
            agents: skillItem.agents === 'all' ? 'all' : [...skillItem.agents],
            on: skillItem.on,
          }
          const idx = list.findIndex((s) => s.id === nextEntry.id)
          if (idx >= 0) list[idx] = nextEntry
          else list.push(nextEntry)
        }
        continue
      }

      if (upsert.domain === 'optional' && this.deps.sshVault) {
        const opt = upsert.value as PortableOptionalItem
        if (opt.kind === 'ssh_bookmark') {
          await this.deps.sshVault.upsertServer({
            id: opt.id,
            alias: opt.alias,
            host: opt.host,
            port: opt.port,
            username: opt.username,
            groups: opt.groups,
            tier: opt.tier,
            note: opt.note,
            ...(opt.jumpServerId ? { jumpServerId: opt.jumpServerId } : {}),
            ...(opt.hostKey ? { hostKey: opt.hostKey } : {}),
          })
        }
      }
    }

    for (const del of batch.deletes) {
      if (del.domain === 'themes' && THEME_ID.test(del.itemId)) {
        await rm(join(this.themesDir, `${del.itemId}.json`), { force: true }).catch(() => {})
        themesTouched = true
      } else if (del.domain === 'commands-roles') {
        const [kind, ...rest] = del.itemId.split(':')
        const stem = sanitizeFileStem(rest.join(':') || del.itemId)
        const dir = kind === 'role' ? this.rolesDir : this.commandsDir
        await rm(join(dir, `${stem}.md`), { force: true }).catch(() => {})
      } else if (del.domain === 'workflows') {
        const stem = sanitizeFileStem(del.itemId)
        await rm(join(this.workflowsDir, `${stem}.yaml`), { force: true }).catch(() => {})
      } else if (del.domain === 'mcp' && del.itemId !== 'kettu-builtin') {
        const list = ensureMcpServers()
        nextMcpServers = list.filter((s) => s.id !== del.itemId)
      } else if (del.domain === 'skills' && del.itemId !== 'builtin-disabled') {
        const list = ensureSkillRefs()
        nextSkillRefs = list.filter((s) => s.id !== del.itemId)
      }
    }

    if (nextKettuMcp) settingsPatch.mcp = nextKettuMcp
    if (nextMcpServers || nextSkillRefs || nextDisabledBuiltinSkills) {
      settingsPatch.marketplace = {
        ...(nextMcpServers ? { mcp: nextMcpServers } : {}),
        ...(nextSkillRefs ? { skills: nextSkillRefs } : {}),
        ...(nextDisabledBuiltinSkills ? { disabledBuiltinSkills: nextDisabledBuiltinSkills } : {}),
      }
    }

    if (Object.keys(settingsPatch).length > 0) {
      this.deps.settings.update(settingsPatch)
    }
    if (themesTouched) {
      await this.deps.themes?.refresh().catch(() => {})
    }
  }

  async restoreBackupState(snapshotState: ExportedSyncItems): Promise<void> {
    const batch: SyncApplyBatch = {
      settings: snapshotState.settings,
      upserts: [],
      deletes: [],
    }
    const domains = [
      'themes',
      'skills',
      'mcp',
      'workflows',
      'commands-roles',
      'plugins',
      'optional',
    ] as const
    for (const domain of domains) {
      const entries = snapshotState[domain] as Record<string, unknown>
      for (const [itemId, value] of Object.entries(entries)) {
        batch.upserts.push({ domain, itemId, value })
      }
    }
    await this.applyRemoteChanges(batch)
  }

  /**
   * 文本并发冲突选择「两份都保留」时，将远端版本另存为带冲突副本后缀的同目录文件，
   * 确保本机与远端版本均完整保留。
   */
  async writeConflictBothCopy(params: {
    domain: 'commands-roles' | 'workflows'
    itemId: string
    remoteValue: unknown
    remoteDeviceLabel: string
  }): Promise<void> {
    const suffix = sanitizeFileStem(`conflict-${params.remoteDeviceLabel || 'remote'}`).slice(0, 32)
    if (params.domain === 'commands-roles') {
      const item = params.remoteValue as Partial<PortableCommandRoleItem> | null
      if (!item || typeof item.content !== 'string') return
      const dir = item.kind === 'role' ? this.rolesDir : this.commandsDir
      const base = sanitizeFileStem(item.name || params.itemId.replace(/^(?:command|role):/, ''))
      await mkdir(dir, { recursive: true })
      await writeFileAtomic(join(dir, `${base}-${suffix}.md`), item.content, FILE_MODE)
      return
    }
    if (params.domain === 'workflows') {
      const wf = params.remoteValue as Partial<PortableWorkflowItem> | null
      if (!wf || typeof wf.content !== 'string') return
      const base = sanitizeFileStem(wf.id || wf.name || params.itemId)
      await mkdir(this.workflowsDir, { recursive: true })
      await writeFileAtomic(
        join(this.workflowsDir, `${base}-${suffix}.yaml`),
        wf.content,
        FILE_MODE,
      )
    }
  }
}
