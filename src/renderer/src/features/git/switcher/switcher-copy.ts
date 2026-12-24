// Bilingual copy for the unified branch switcher before #11085 merges its locale updates.
// Moved into `src/shared/locales/{en,zh-CN}/git.json` once #11085 lands.

import { useTranslation } from 'react-i18next'
import type { BranchNameCheckResult } from '@shared/git-switch'

const EN = {
  searchPlaceholder: 'Find or create a branch',
  clearSearch: 'Clear search',
  merged: 'merged',
  inWorktree: 'in a worktree',
  onlyOnRemote: 'Only on the remote',
  newBranch: 'New branch…',
  createBranch: 'Create branch',
  createTitle: 'New branch',
  branchNameLabel: 'Branch name',
  bringChanges: 'Bring the uncommitted changes',
  noChangesToBring: 'No uncommitted changes to bring',
  putInNewWorktree: 'Put it in a new worktree',
  worktreeNeedsCommit: 'A new worktree needs at least one commit',
  back: 'Back',
  createAndSwitch: 'Create and switch',
  inFolder: 'In {{folder}}',
  openSession: 'Open its session',
  noOpenSession: 'No open session in this worktree',
  newSessionThere: 'New session there',
  newSessionUnavailable:
    'This host does not support starting a new session in an existing worktree',
  overwriteTitleOne: 'Switching to {{branch}} would overwrite 1 file',
  overwriteTitleOther: 'Switching to {{branch}} would overwrite {{count}} files',
  cancel: 'Cancel',
  stashAndSwitch: 'Stash and switch',
  stashedThenFailed:
    'Your uncommitted changes are safely in the stash, but switching to {{branch}} failed: {{detail}}',
  worktreeCreated: 'Created {{branch}} in a new worktree',
  worktreeStashApplyFailed:
    'Created {{branch}} in a new worktree; your uncommitted changes remain safely in the stash',
  switched: 'Switched to {{branch}}',
  created: 'Created {{branch}}',
  stashedAndSwitched: 'Stashed changes and switched to {{branch}}',
  stashedAndCreated: 'Stashed changes and created {{branch}}',
  problem: {
    empty: 'Enter a branch name.',
    tooLong: 'Branch names can’t be longer than {{max}} characters.',
    dash: 'Branch names can’t start with “-”.',
    reserved: 'Git reserves this name.',
    space: 'Branch names can’t contain spaces.',
    special: 'Branch names can’t contain ~ ^ : ? * [ \\ or control characters.',
    dots: 'Branch names can’t contain “..”.',
    atBrace: 'Branch names can’t contain “@{”.',
    emptyComponent: 'Branch names can’t start or end with “/” or contain “//”.',
    endsDot: 'Branch names can’t end with “.”.',
    componentDot: 'Path segments can’t start with “.”.',
    componentLock: 'Path segments can’t end with “.lock”.',
    exists: 'A local branch with this name already exists.',
    refConflict: 'Conflicts with existing branch “{{conflict}}”.',
  },
} as const

const ZH = {
  searchPlaceholder: '查找或新建分支',
  clearSearch: '清除搜索',
  merged: '已合并',
  inWorktree: '在工作树里',
  onlyOnRemote: '只在远端',
  newBranch: '新建分支…',
  createBranch: '新建分支',
  createTitle: '新建分支',
  branchNameLabel: '分支名',
  bringChanges: '带上未提交的更改',
  noChangesToBring: '当前没有未提交的更改',
  putInNewWorktree: '放进新的工作树',
  worktreeNeedsCommit: '需要先有一次提交才能建工作树',
  back: '返回',
  createAndSwitch: '新建并切换',
  inFolder: '在 {{folder}} 里',
  openSession: '打开它的会话',
  noOpenSession: '这个工作树里没有打开的会话',
  newSessionThere: '在那里新建会话',
  newSessionUnavailable: '当前主机不支持在已有工作树里新建会话',
  overwriteTitleOne: '切换到 {{branch}} 会覆盖 1 个文件',
  overwriteTitleOther: '切换到 {{branch}} 会覆盖 {{count}} 个文件',
  cancel: '取消',
  stashAndSwitch: '储藏后切换',
  stashedThenFailed: '未提交的更改已保存在储藏里，但切换到 {{branch}} 失败：{{detail}}',
  worktreeCreated: '已在新的工作树里创建 {{branch}}',
  worktreeStashApplyFailed: '已在新的工作树里创建 {{branch}}，未提交的更改仍保存在储藏里',
  switched: '已切换到 {{branch}}',
  created: '已新建 {{branch}}',
  stashedAndSwitched: '已储藏更改并切换到 {{branch}}',
  stashedAndCreated: '已储藏更改并新建 {{branch}}',
  problem: {
    empty: '请输入分支名。',
    tooLong: '分支名不能超过 {{max}} 个字符。',
    dash: '分支名不能以 “-” 开头。',
    reserved: 'Git 保留了这个名字，不能用作分支名。',
    space: '分支名不能包含空格。',
    special: '分支名不能包含 ~ ^ : ? * [ \\ 或控制字符。',
    dots: '分支名不能包含 “..”。',
    atBrace: '分支名不能包含 “@{”。',
    emptyComponent: '分支名不能以 “/” 开头、结尾或包含 “//”。',
    endsDot: '分支名不能以 “.” 结尾。',
    componentDot: '路径段不能以 “.” 开头。',
    componentLock: '路径段不能以 “.lock” 结尾。',
    exists: '本地已有同名分支。',
    refConflict: '与已有分支 “{{conflict}}” 的路径冲突。',
  },
} as const

type CopyMap = typeof EN | typeof ZH

function fill(template: string, values?: Record<string, string | number>): string {
  if (!values) return template
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) =>
    values[key] === undefined ? '' : String(values[key]),
  )
}

export interface SwitcherCopy {
  isZh: boolean
  text: (
    key: Exclude<keyof typeof EN, 'problem'>,
    values?: Record<string, string | number>,
  ) => string
  overwriteTitle: (branch: string, count: number) => string
  branchProblemText: (
    check: Extract<BranchNameCheckResult, { ok: false }>,
    maxLength: number,
  ) => string
}

export function useSwitcherCopy(): SwitcherCopy {
  const { i18n } = useTranslation('git')
  const isZh = i18n.language.toLowerCase().startsWith('zh')
  const dict: CopyMap = isZh ? ZH : EN

  return {
    isZh,
    text: (key, values) => fill(dict[key], values),
    overwriteTitle: (branch, count) =>
      fill(count === 1 ? dict.overwriteTitleOne : dict.overwriteTitleOther, { branch, count }),
    branchProblemText: (check, maxLength) => {
      if (check.problem === 'refConflict') {
        return fill(dict.problem.refConflict, { conflict: check.conflictBranch })
      }
      return fill(dict.problem[check.problem], { max: maxLength })
    },
  }
}
