// Compact launcher dialogs for the streamlined "+ Add" menu:
// 1. "From a GitHub repository" lets the user pick Skill, Plugin or Workflow and routes directly
//    into the matching existing dialog.
// 2. "From a folder on <computer>" offers Skill folder, Plugin folder, Workflow file or .mcpb file.

import {
  File02Icon,
  Flowchart01Icon,
  Folder01Icon,
  GithubIcon,
  PackageIcon,
  PaintBoardIcon,
  PuzzleIcon,
  SparklesIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { SetButton } from '@renderer/features/settings/controls'
import {
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from '@renderer/features/settings/settings-dialog'

export function AddFromGithubChooserDialog({
  open,
  onOpenChange,
  onPick,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onPick: (kind: 'skill' | 'plugin' | 'workflow') => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const choices = [
    {
      kind: 'skill' as const,
      icon: SparklesIcon,
      title: t('marketplace:add.skillGithub'),
      desc: t('marketplace:add.skillGithubLine'),
    },
    {
      kind: 'plugin' as const,
      icon: PuzzleIcon,
      title: t('marketplace:add.pluginGithub'),
      desc: t('marketplace:add.pluginGithubLine'),
    },
    {
      kind: 'workflow' as const,
      icon: Flowchart01Icon,
      title: t('marketplace:add.workflowGithub'),
      desc: t('marketplace:add.workflowGithubLine'),
    },
  ]
  return (
    <Dialog protected surface="install" open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent>
        <SettingsDialogHeader title={t('marketplace:redesign.add.github')}>
          {t('marketplace:redesign.add.githubDesc')}
        </SettingsDialogHeader>
        <SettingsDialogBody>
          <div className="mx-chooser-list">
            {choices.map((item) => (
              <button
                key={item.kind}
                type="button"
                className="mx-chooser-item"
                onClick={() => {
                  onOpenChange(false)
                  onPick(item.kind)
                }}
              >
                <span className="mx-chooser-item__icon">
                  <Icon icon={item.icon} size={18} />
                </span>
                <span className="mx-chooser-item__text">
                  <b>{item.title}</b>
                  <small>{item.desc}</small>
                </span>
                <Icon icon={GithubIcon} size={15} />
              </button>
            ))}
          </div>
        </SettingsDialogBody>
        <SettingsDialogFooter>
          <DialogClose render={<SetButton size="md" variant="ghost" />}>
            {t('common:actions.cancel')}
          </DialogClose>
        </SettingsDialogFooter>
      </SettingsDialogContent>
    </Dialog>
  )
}

export function AddFromLocalChooserDialog({
  open,
  onOpenChange,
  computerName,
  allowMcpb,
  allowFolders,
  onPickSkillFolder,
  onPickPluginFolder,
  onPickWorkflowFile,
  onPickMcpbFile,
  onPickTheme,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  computerName: string
  allowMcpb: boolean
  allowFolders: boolean
  onPickSkillFolder: () => void
  onPickPluginFolder: () => void
  onPickWorkflowFile: () => void
  onPickMcpbFile: () => void
  onPickTheme?: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const choices = [
    ...(allowFolders
      ? [
          {
            id: 'skill',
            icon: Folder01Icon,
            title: t('marketplace:add.skillFolder'),
            desc: t('marketplace:add.skillFolderLine'),
            run: onPickSkillFolder,
          },
          {
            id: 'plugin',
            icon: PuzzleIcon,
            title: t('marketplace:add.pluginFolder'),
            desc: t('marketplace:add.pluginFolderLine'),
            run: onPickPluginFolder,
          },
        ]
      : []),
    {
      id: 'workflow',
      icon: File02Icon,
      title: t('marketplace:add.workflowFile'),
      desc: t('marketplace:add.workflowFileLine'),
      run: onPickWorkflowFile,
    },
    ...(allowMcpb
      ? [
          {
            id: 'mcpb',
            icon: PackageIcon,
            title: t('marketplace:add.mcpbFile'),
            desc: t('marketplace:add.mcpbFileLine'),
            run: onPickMcpbFile,
          },
        ]
      : []),
    ...(onPickTheme
      ? [
          {
            id: 'theme',
            icon: PaintBoardIcon,
            title: t('marketplace:add.themeFile'),
            desc: t('marketplace:add.themeFileLine'),
            run: onPickTheme,
          },
        ]
      : []),
  ]
  return (
    <Dialog protected surface="install" open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent>
        <SettingsDialogHeader
          title={t('marketplace:redesign.add.folder', { computer: computerName })}
        >
          {t('marketplace:redesign.add.folderDesc')}
        </SettingsDialogHeader>
        <SettingsDialogBody>
          <div className="mx-chooser-list">
            {choices.map((item) => (
              <button
                key={item.id}
                type="button"
                className="mx-chooser-item"
                onClick={() => {
                  onOpenChange(false)
                  item.run()
                }}
              >
                <span className="mx-chooser-item__icon">
                  <Icon icon={item.icon} size={18} />
                </span>
                <span className="mx-chooser-item__text">
                  <b>{item.title}</b>
                  <small>{item.desc}</small>
                </span>
              </button>
            ))}
          </div>
        </SettingsDialogBody>
        <SettingsDialogFooter>
          <DialogClose render={<SetButton size="md" variant="ghost" />}>
            {t('common:actions.cancel')}
          </DialogClose>
        </SettingsDialogFooter>
      </SettingsDialogContent>
    </Dialog>
  )
}
