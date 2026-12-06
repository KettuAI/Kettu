import { FlowIcon, Message01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { SegmentedControl } from '@renderer/components/segmented-control'
import { Glyph } from '@renderer/features/shell/glyph'
import { chooseNewSessionMode, type NewSessionMode } from './workflow-choice'

/**
 * Chat or Workflow, at the right end of New session's tray. Without a project to run a task in,
 * Workflow stays in view but cannot be chosen, and `blocked` says why.
 */
export function ModeSwitch({
  taskPath,
  mode,
  blocked,
}: {
  taskPath: string | null
  mode: NewSessionMode
  blocked: string | null
}) {
  const { t } = useTranslation('session')
  const label = (icon: typeof FlowIcon, text: string) => (
    <span className="flex items-center gap-1.25">
      <Glyph icon={icon} size={14} />
      <span className="kettu-mode-switch__label">{text}</span>
    </span>
  )
  return (
    <SegmentedControl<NewSessionMode>
      aria-label={t('newSession.workflow.modeSwitch')}
      value={taskPath ? mode : 'chat'}
      onChange={(next) => {
        if (taskPath) chooseNewSessionMode(taskPath, next)
      }}
      segments={[
        {
          value: 'chat',
          label: label(Message01Icon, t('newSession.workflow.chat')),
          tooltip: t('newSession.workflow.chatHint'),
        },
        {
          value: 'workflow',
          label: label(FlowIcon, t('newSession.workflow.label')),
          disabled: !taskPath,
          tooltip: taskPath ? t('newSession.workflow.workflowHint') : blocked,
        },
      ]}
      tooltipSide="bottom"
      className="kettu-mode-switch mr-0.5 grid shrink-0 grid-cols-2 items-center data-[variant=segmented]:rounded-full"
      itemClassName="flex h-6 items-center justify-center rounded-full px-2.5 leading-none"
      thumbClassName={() => 'rounded-full'}
    />
  )
}
