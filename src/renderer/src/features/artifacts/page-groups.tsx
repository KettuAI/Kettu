import type { ReactNode } from 'react'
import { Add01Icon, ArrowDown01Icon, Folder01Icon, PinIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { NO_SESSION } from '@shared/artifacts'
import type { AgentId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { NO_PROJECT_ICON } from '@renderer/features/shell/no-project-icon'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isProjectRepository } from '@renderer/stores/project-repos'
import type { GroupCheckState } from './batch-selection'
import type { PageGroup } from './shelf-model'

export interface SessionInfo {
  title: string | null
  updatedAt: number
  projectPath: string
  agentId: AgentId
}

/** 分组的虚拟标题行（置顶、文件夹、其他，以及项目或会话），支持点击折叠与批量勾选。 */
export function GroupHeader({
  group,
  count,
  info,
  projectName,
  folded,
  onFold,
  onAdd,
  selection,
}: {
  group: PageGroup
  count: number
  info: SessionInfo | undefined
  projectName: (path: string) => string
  folded: boolean
  onFold: () => void
  /** Over the folders: makes another. */
  onAdd?: () => void
  selection?: {
    state: GroupCheckState
    selectedCount: number
    disabled: boolean
    onToggle: () => void
  }
}) {
  const { t } = useTranslation(['artifacts', 'common'])
  const of = group.of
  let mark: ReactNode = null
  let label: string
  let where: string | null = null
  if (of.kind === 'pinned') {
    mark = <Icon icon={PinIcon} size={15} color="var(--muted)" />
    label = t('page.sections.pinned')
  } else if (of.kind === 'folders') {
    mark = <Icon icon={Folder01Icon} size={15} color="var(--muted)" />
    label = t('page.sections.folders')
  } else if (of.kind === 'rest') {
    label = t('page.sections.rest')
  } else if (of.kind === 'project') {
    mark = <ProjectMark icon={of.icon} repo={isProjectRepository(of)} folderSize={18} />
    label = of.name
  } else if (of.kind === 'no-project') {
    mark = <Icon icon={NO_PROJECT_ICON} size={16} />
    label = t('page.noProject')
  } else if (of.kind === 'session') {
    mark = info ? (
      <AgentMark agent={info.agentId} size={14} hostId={hostOfPath(info.projectPath)} />
    ) : null
    label =
      of.sessionId === NO_SESSION
        ? t('page.imported')
        : info
          ? (info.title ?? t('common:untitledSession'))
          : t('page.deletedSession')
    where = info ? projectName(info.projectPath) : null
  } else {
    return null
  }
  return (
    <div className="k-arts__group-row" role="heading" aria-level={2}>
      {selection && (
        <Checkbox
          className="k-arts__group-check"
          checked={selection.state === 'on'}
          indeterminate={selection.state === 'mixed'}
          disabled={selection.disabled}
          aria-label={t('page.selectGroup', { name: label })}
          onCheckedChange={selection.onToggle}
        />
      )}
      <button type="button" className="k-arts__group-head" aria-expanded={!folded} onClick={onFold}>
        {mark}
        <span className="k-arts__group-name">{label}</span>
        <small className="k-num">
          {selection && selection.selectedCount > 0
            ? t('page.groupSelected', { selected: selection.selectedCount, total: count })
            : count}
        </small>
        {where && <small className="k-arts__group-where">{where}</small>}
        <span className="k-arts__group-fold">
          <Icon icon={ArrowDown01Icon} size={13} />
        </span>
      </button>
      {onAdd && (
        <button
          type="button"
          className="k-af-add"
          aria-label={t('folder.new')}
          title={t('folder.new')}
          onClick={onAdd}
        >
          <Icon icon={Add01Icon} size={14} />
        </button>
      )}
    </div>
  )
}
