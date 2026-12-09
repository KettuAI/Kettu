// 会话顶栏工作区弹出面板的纯状态逻辑：外部应用分组与上次打开记忆、项目脚本 CRUD/排序、芯片摘要状态。

import type { EditorApp } from '@shared/editors'
import {
  createProjectScriptId,
  MAX_PROJECT_SCRIPTS,
  validateProjectScript,
  type ProjectScript,
  type ProjectScriptIcon,
} from '@shared/project-scripts'

/** 文件管理器（Finder / 资源管理器 / Linux 文件管理器）的稳定打开目标 ID。 */
export const FILE_MANAGER_TARGET_ID = 'file-manager'

/** 本地记住上次「在 ... 中打开」目标所使用的 localStorage 键名。 */
export const WORKSPACE_OPEN_TARGET_KEY = 'kettu:workspace-open-target'

export type WorkspaceOpenTarget =
  | { kind: 'file-manager'; id: typeof FILE_MANAGER_TARGET_ID }
  | { kind: 'app'; id: string; app: EditorApp }

export interface GroupedExternalApps {
  editors: EditorApp[]
  terminals: EditorApp[]
}

/** 按类别将已检测到的外部应用分为「编辑器与 IDE」和「外部终端」两组，保持原有顺序。 */
export function groupExternalApps(apps: readonly EditorApp[]): GroupedExternalApps {
  const editors: EditorApp[] = []
  const terminals: EditorApp[] = []
  for (const app of apps) {
    if (app.kind === 'terminal') terminals.push(app)
    else editors.push(app)
  }
  return { editors, terminals }
}

/**
 * 解析工作区弹框「一键打开」主按钮的默认目标：
 * 1. 若用户曾显式选过文件管理器，记住并直接使用文件管理器；
 * 2. 若用户曾显式选过某个外部应用且当前仍已安装，直接使用该应用；
 * 3. 否则回退到主进程 `editors.json` 记录的 `serverLast`（若仍已安装）；
 * 4. 再回退到默认文件管理器，确保任何本机环境都能直接一键打开目录。
 */
export function resolveDefaultOpenTarget(
  apps: readonly EditorApp[],
  serverLast: string | null,
  preferredTargetId: string | null,
): WorkspaceOpenTarget {
  if (preferredTargetId === FILE_MANAGER_TARGET_ID) {
    return { kind: 'file-manager', id: FILE_MANAGER_TARGET_ID }
  }
  if (preferredTargetId) {
    const preferred = apps.find((app) => app.id === preferredTargetId)
    if (preferred) return { kind: 'app', id: preferred.id, app: preferred }
  }
  if (serverLast) {
    const remembered = apps.find((app) => app.id === serverLast)
    if (remembered) return { kind: 'app', id: remembered.id, app: remembered }
  }
  return { kind: 'file-manager', id: FILE_MANAGER_TARGET_ID }
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

/** 读取上次记忆的外部打开目标 ID（无持久化环境或读取异常时静默返回 null）。 */
export function readPreferredOpenTarget(
  storage: StorageLike | null = defaultStorage(),
): string | null {
  try {
    const raw = storage?.getItem(WORKSPACE_OPEN_TARGET_KEY)
    return typeof raw === 'string' && raw.length > 0 ? raw : null
  } catch {
    return null
  }
}

/** 持久化用户最新选中的外部打开目标 ID。 */
export function writePreferredOpenTarget(
  targetId: string,
  storage: StorageLike | null = defaultStorage(),
): void {
  try {
    storage?.setItem(WORKSPACE_OPEN_TARGET_KEY, targetId)
  } catch {
    // 隐私模式或存储受限时忽略持久化错误，不影响当前打开动作。
  }
}

export interface ProjectScriptDraft {
  id?: string
  name: string
  command: string
  icon?: ProjectScriptIcon
}

export type ProjectScriptMutationResult =
  { ok: true; scripts: ProjectScript[]; saved: ProjectScript } | { ok: false; reason: string }

/** 新增或编辑单条项目脚本（纯函数）：自动校验合法性、去重 ID 并守住最大数量上限。 */
export function upsertProjectScript(
  current: readonly ProjectScript[],
  draft: ProjectScriptDraft,
  generateId: () => string = createProjectScriptId,
): ProjectScriptMutationResult {
  const editingExisting = draft.id !== undefined && current.some((item) => item.id === draft.id)
  if (!editingExisting && current.length >= MAX_PROJECT_SCRIPTS) {
    return { ok: false, reason: `At most ${MAX_PROJECT_SCRIPTS} project scripts are supported` }
  }

  let id = draft.id
  if (!id) {
    const used = new Set(current.map((item) => item.id))
    do {
      id = generateId()
    } while (used.has(id))
  }

  const checked = validateProjectScript({
    id,
    name: draft.name,
    command: draft.command,
    ...(draft.icon ? { icon: draft.icon } : {}),
  })
  if (!checked.ok) return checked

  const saved = checked.script
  const next = editingExisting
    ? current.map((item) => (item.id === saved.id ? saved : item))
    : [...current, saved]
  return { ok: true, scripts: next, saved }
}

/** 从项目脚本列表中删除指定脚本（纯函数）。 */
export function removeProjectScript(
  current: readonly ProjectScript[],
  scriptId: string,
): ProjectScript[] {
  return current.filter((item) => item.id !== scriptId)
}

/** 上移或下移指定项目脚本（纯函数），越界或未命中时返回原顺序副本。 */
export function moveProjectScript(
  current: readonly ProjectScript[],
  scriptId: string,
  direction: 'up' | 'down',
): ProjectScript[] {
  const index = current.findIndex((item) => item.id === scriptId)
  if (index === -1) return [...current]
  const target = direction === 'up' ? index - 1 : index + 1
  if (target < 0 || target >= current.length) return [...current]
  const next = [...current]
  const [moved] = next.splice(index, 1)
  if (!moved) return [...current]
  next.splice(target, 0, moved)
  return next
}

export interface WorkspaceChipDescriptorInput {
  isMultiFolder: boolean
  cwdName: string
  otherCount: number
  worktreeBranch: string | null
  limitedToCwd: boolean
}

export interface WorkspaceChipMetrics {
  /** 是否在 `wide` 档位采用精简「工作区」标签（worktree 场景避免与旁边的分支芯片重复占用宽度）。 */
  useGenericLabel: boolean
  fullWidth: number
  compactWidth: number
  iconWidth?: number
}

/** 计算会话顶栏工作区芯片在 `SessionHeaderLayout` 中的宽度预算，与 `#4560` 紧凑档位兼容。 */
export function workspaceChipMetrics(input: WorkspaceChipDescriptorInput): WorkspaceChipMetrics {
  if (input.isMultiFolder) {
    return {
      useGenericLabel: false,
      fullWidth: Math.min(184, 96 + input.cwdName.length * 7),
      compactWidth: 48,
    }
  }
  if (input.worktreeBranch) {
    return {
      useGenericLabel: true,
      fullWidth: 96,
      compactWidth: 28,
      iconWidth: 28,
    }
  }
  return {
    useGenericLabel: false,
    fullWidth: Math.min(152, 54 + input.cwdName.length * 7),
    compactWidth: 28,
    iconWidth: 28,
  }
}
