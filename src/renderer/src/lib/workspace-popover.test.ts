import { describe, expect, it } from 'vitest'
import type { EditorApp } from '@shared/editors'
import { MAX_PROJECT_SCRIPTS, type ProjectScript } from '@shared/project-scripts'
import {
  computeSessionHeaderLayout,
  HEADER_CHIP_PRIORITY,
} from '@renderer/features/session/session-header-layout'
import {
  FILE_MANAGER_TARGET_ID,
  groupExternalApps,
  moveProjectScript,
  readPreferredOpenTarget,
  removeProjectScript,
  resolveDefaultOpenTarget,
  upsertProjectScript,
  WORKSPACE_OPEN_TARGET_KEY,
  workspaceChipMetrics,
  writePreferredOpenTarget,
  type StorageLike,
} from './workspace-popover'

const APPS: EditorApp[] = [
  { id: 'cursor', name: 'Cursor', kind: 'editor', icon: null },
  { id: 'vscode', name: 'Visual Studio Code', kind: 'editor', icon: null },
  { id: 'ghostty', name: 'Ghostty', kind: 'terminal', icon: null },
  { id: 'iterm2', name: 'iTerm2', kind: 'terminal', icon: null },
]

function memoryStorage(): StorageLike {
  const map = new Map<string, string>()
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value)
    },
  }
}

describe('工作区弹出面板：外部打开分组与上次选择记忆', () => {
  it('按编辑器与外部终端正确分组并保持顺序', () => {
    const grouped = groupExternalApps([
      ...APPS,
      // 兼容旧版未带 kind 的应用，默认归入编辑器组。
      { id: 'custom:1', name: 'Custom IDE', icon: null },
    ])
    expect(grouped.editors.map((item) => item.id)).toEqual(['cursor', 'vscode', 'custom:1'])
    expect(grouped.terminals.map((item) => item.id)).toEqual(['ghostty', 'iterm2'])
  })

  it('优先记住用户上次选择（含文件管理器、编辑器与外部终端），并在目标失效时平滑降级', () => {
    expect(resolveDefaultOpenTarget(APPS, 'cursor', FILE_MANAGER_TARGET_ID)).toEqual({
      kind: 'file-manager',
      id: FILE_MANAGER_TARGET_ID,
    })

    expect(resolveDefaultOpenTarget(APPS, 'cursor', 'ghostty')).toEqual({
      kind: 'app',
      id: 'ghostty',
      app: APPS[2],
    })

    // 若之前记住的终端被卸载，回退到主进程记录的 last 应用。
    expect(resolveDefaultOpenTarget(APPS, 'vscode', 'warp')).toEqual({
      kind: 'app',
      id: 'vscode',
      app: APPS[1],
    })

    // 均无匹配时回退到系统文件管理器。
    expect(resolveDefaultOpenTarget(APPS, null, null)).toEqual({
      kind: 'file-manager',
      id: FILE_MANAGER_TARGET_ID,
    })
  })

  it('读写首选外部打开目标并能容错无 storage 场景', () => {
    const storage = memoryStorage()
    expect(readPreferredOpenTarget(storage)).toBeNull()
    writePreferredOpenTarget('ghostty', storage)
    expect(storage.getItem(WORKSPACE_OPEN_TARGET_KEY)).toBe('ghostty')
    expect(readPreferredOpenTarget(storage)).toBe('ghostty')

    expect(readPreferredOpenTarget(null)).toBeNull()
    expect(() => writePreferredOpenTarget('ghostty', null)).not.toThrow()
  })
})

describe('工作区弹出面板：项目脚本增删改排纯状态操作', () => {
  it('支持添加、编辑、上移/下移排序与删除多个脚本', () => {
    const seq = ['s1', 's2', 's3']
    let cursor = 0
    const nextId = () => seq[cursor++]!

    const added1 = upsertProjectScript(
      [],
      { name: 'Dev', command: 'pnpm dev', icon: 'rocket' },
      nextId,
    )
    expect(added1.ok).toBe(true)
    if (!added1.ok) return

    const added2 = upsertProjectScript(
      added1.scripts,
      { name: 'Test', command: 'pnpm test', icon: 'test' },
      nextId,
    )
    expect(added2.ok).toBe(true)
    if (!added2.ok) return

    const edited = upsertProjectScript(
      added2.scripts,
      { id: 's1', name: 'Dev Server', command: 'pnpm dev --port 3000', icon: 'play' },
      nextId,
    )
    expect(edited.ok).toBe(true)
    if (!edited.ok) return
    expect(edited.scripts).toEqual([
      { id: 's1', name: 'Dev Server', command: 'pnpm dev --port 3000', icon: 'play' },
      { id: 's2', name: 'Test', command: 'pnpm test', icon: 'test' },
    ])

    // 排序边界：首项上移 / 末项下移不越界
    expect(moveProjectScript(edited.scripts, 's1', 'up').map((s) => s.id)).toEqual(['s1', 's2'])
    expect(moveProjectScript(edited.scripts, 's2', 'down').map((s) => s.id)).toEqual(['s1', 's2'])
    const movedUp = moveProjectScript(edited.scripts, 's2', 'up')
    expect(movedUp.map((s) => s.id)).toEqual(['s2', 's1'])
    const movedDown = moveProjectScript(movedUp, 's2', 'down')
    expect(movedDown.map((s) => s.id)).toEqual(['s1', 's2'])

    // 删除
    expect(removeProjectScript(movedDown, 's1').map((s) => s.id)).toEqual(['s2'])
  })

  it('校验非法草稿与脚本数量上限', () => {
    expect(upsertProjectScript([], { name: '', command: 'pnpm dev' }).ok).toBe(false)
    expect(upsertProjectScript([], { name: 'Bad', command: 'echo\u202e' }).ok).toBe(false)

    const full: ProjectScript[] = Array.from({ length: MAX_PROJECT_SCRIPTS }, (_, i) => ({
      id: `s_${i}`,
      name: `Script ${i}`,
      command: `echo ${i}`,
    }))
    expect(upsertProjectScript(full, { name: 'Overflow', command: 'echo x' }).ok).toBe(false)
    // 满额时仍允许编辑已有脚本
    expect(
      upsertProjectScript(full, { id: 's_0', name: 'Updated', command: 'echo updated' }).ok,
    ).toBe(true)
  })
})

describe('工作区芯片尺寸策略与顶栏紧凑布局兼容性', () => {
  it('单目录与 worktree 会话在紧凑档位收拢为 28px 图标胶囊，不挤压顶栏标题', () => {
    const single = workspaceChipMetrics({
      isMultiFolder: false,
      cwdName: 'kettu',
      otherCount: 0,
      worktreeBranch: null,
      limitedToCwd: false,
    })
    expect(single.useGenericLabel).toBe(false)
    expect(single.compactWidth).toBe(28)

    const worktree = workspaceChipMetrics({
      isMultiFolder: false,
      cwdName: 'feat-4549',
      otherCount: 0,
      worktreeBranch: 'fix/4549',
      limitedToCwd: false,
    })
    expect(worktree.useGenericLabel).toBe(true)
    expect(worktree.compactWidth).toBe(28)

    const multi = workspaceChipMetrics({
      isMultiFolder: true,
      cwdName: 'kettu',
      otherCount: 2,
      worktreeBranch: null,
      limitedToCwd: false,
    })
    expect(multi.compactWidth).toBe(48)

    // 窄屏多芯片时可平稳配合 `+N` 溢出逻辑，无布局异常。
    const narrow = computeSessionHeaderLayout({
      contentWidth: 360,
      hasCrumb: false,
      hasRoundBadge: false,
      chips: [
        {
          id: 'workspace',
          priority: HEADER_CHIP_PRIORITY.workspace,
          fullWidth: single.fullWidth,
          compactWidth: single.compactWidth,
          iconWidth: single.iconWidth,
        },
        {
          id: 'worktree',
          priority: HEADER_CHIP_PRIORITY.worktree,
          fullWidth: 140,
          compactWidth: 96,
          iconWidth: 26,
          iconAtNarrow: true,
        },
      ],
    })
    expect(narrow.tier).toBe('narrow')
    expect(narrow.visibleIds).toEqual(['workspace', 'worktree'])
    expect(narrow.hiddenIds).toEqual([])
  })
})
