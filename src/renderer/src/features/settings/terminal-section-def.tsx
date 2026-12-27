// Settings, Terminal and Git as data.

import { ComputerTerminal01Icon, GitBranchIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useHostPlatform } from '@renderer/lib/host-platform'
import { useHostScope } from '@renderer/stores/host-scope'
import type { RowDef, SectionDef } from './model'
import {
  AutoFixMaxFailures,
  BackgroundFetch,
  BotsOnCurrentBranchPointer,
  GhTool,
  GitTool,
  NewSessionWorkspaceChoice,
  WorktreeLocation,
} from './git-controls'
import { ShellPicker, TerminalCtrlCopyPaste } from './terminal-controls'
import { group } from './section-group'

export function useTerminalSection(): SectionDef {
  const { t } = useTranslation('settings')
  const hostIsWindows = useHostPlatform() === 'win32'
  const rows: RowDef[] = [
    {
      id: 'shell',
      setting: 'terminal.shell',
      description: hostIsWindows
        ? t('terminal.shell.descriptionWindows')
        : t('terminal.shell.description'),
      group: group('shell', t('terminal.groups.shell')),
      render: () => <ShellPicker />,
    },
    {
      id: 'ctrl-copy-paste',
      setting: 'terminal.ctrl-copy-paste',
      ofWindow: true,
      group: group('shortcuts', t('terminal.groups.shortcuts')),
      render: () => <TerminalCtrlCopyPaste label={t('terminal.ctrlCopyPaste.name')} />,
    },
  ]
  return {
    id: 'terminal',
    title: t('sections.terminal'),
    description: t('pages.terminal'),
    icon: ComputerTerminal01Icon,
    rows,
  }
}

export function useGitSection(): SectionDef {
  const { t } = useTranslation('settings')
  const { t: tGit } = useTranslation('git')
  const { useGitStore } = useHostScope()
  const invalidToken = useGitStore((s) => s.tools?.gh.invalidTokenVariable)
  const tools = group('tools', t('git.groups.tools'))
  const worktrees = group('worktrees', t('git.groups.worktrees'))
  return {
    id: 'git',
    title: t('sections.git'),
    description: t('pages.git'),
    icon: GitBranchIcon,
    rows: [
      {
        id: 'git',
        setting: 'git.git',
        group: tools,
        render: () => <GitTool />,
      },
      {
        id: 'gh',
        setting: 'git.gh',
        ...(invalidToken
          ? { description: tGit('prPart.invalidToken', { variable: invalidToken }) }
          : {}),
        group: tools,
        render: () => <GhTool />,
      },
      {
        id: 'fetch',
        setting: 'git.fetch',
        group: group('sync', t('git.groups.sync')),
        render: () => <BackgroundFetch />,
      },
      {
        id: 'new-session-workspace',
        setting: 'git.new-session-workspace',
        group: worktrees,
        render: () => <NewSessionWorkspaceChoice />,
      },
      {
        id: 'worktree-root',
        setting: 'git.worktree-root',
        group: worktrees,
        render: () => <WorktreeLocation />,
      },
      {
        id: 'bots-on-current-branch',
        setting: 'git.bots-on-current-branch',
        group: worktrees,
        render: () => <BotsOnCurrentBranchPointer />,
      },
      {
        id: 'autofix-max-failures',
        setting: 'git.autofix-max-failures',
        group: group('autofix', t('git.groups.autofix')),
        render: () => <AutoFixMaxFailures />,
      },
    ],
  }
}
