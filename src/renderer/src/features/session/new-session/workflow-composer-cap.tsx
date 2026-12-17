import {
  ArrowDown01Icon,
  Cancel01Icon,
  PencilEdit02Icon,
  SparklesIcon,
  Store01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { openWorkflowEditor } from '@renderer/stores/view'
import { useHostWorkflows } from '@renderer/stores/workflows'
import {
  clearWorkflowSelection,
  useWorkflowChoice,
  type WorkflowSelection,
} from './workflow-choice'
import { WORKFLOW_ICON, workflowName } from './workflow-picks'
import { WorkflowSwitcher } from './workflow-switcher'

/**
 * A1 一体化顶部流程帽（挂载于 ChatComposer 的 `top` 灰槽插槽）：
 * 与底部托盘形成「上流程 · 中写作 · 下环境」三明治，点击左侧流程名直接呼出 WorkflowSwitcher，
 * 右侧提供安静的「编排」与「× 清空回到场景画廊」操作。
 */
export function WorkflowComposerCap({
  hostId,
  projectPath,
  selection,
  onSelectChange,
}: {
  hostId: string | null
  projectPath: string
  selection: WorkflowSelection
  onSelectChange?: () => void
}) {
  const { t } = useTranslation(['session', 'common'])
  const workflows = useHostWorkflows(hostId)
  const aiDraft = useWorkflowChoice((s) => s.aiPlans[projectPath]?.draft ?? null)
  const libraryEntry =
    selection.kind === 'library'
      ? (workflows.entries.find((e) => e.id === selection.workflowId) ?? null)
      : null

  const label =
    selection.kind === 'ai'
      ? (aiDraft?.workflow.name ?? t('newSession.workflow.aiGenerateLabel'))
      : selection.kind === 'market'
        ? selection.name
        : libraryEntry
          ? workflowName(libraryEntry)
          : t('newSession.workflow.label')

  const stepCount = libraryEntry?.workflow?.steps.length ?? 0
  const meta =
    selection.kind === 'ai'
      ? aiDraft
        ? t('newSession.workflow.aiDraftCapMeta', { count: aiDraft.workflow.steps.length })
        : t('newSession.workflow.aiCapMeta')
      : selection.kind === 'market'
        ? `@${selection.handle}`
        : stepCount > 0
          ? t('newSession.workflow.stepCountShort', { count: stepCount })
          : ''

  return (
    <div className="kettu-wf-cap flex h-9.5 items-center justify-between gap-2 px-2.5 text-meta text-secondary">
      <WorkflowSwitcher
        hostId={hostId}
        projectPath={projectPath}
        selection={selection}
        onSelectChange={onSelectChange}
        trigger={
          <button
            type="button"
            className="kettu-wf-cap__trigger inline-flex h-6.5 min-w-0 max-w-[75%] items-center gap-1.5 rounded-[7px] px-1.5 text-meta font-medium text-primary transition-colors hover:bg-hover focus-visible:ring-[1.5px] focus-visible:ring-(--focus)"
          >
            <span
              className={cn(
                'grid size-4.5 shrink-0 place-items-center rounded-[5px]',
                selection.kind === 'ai'
                  ? 'bg-[color-mix(in_srgb,var(--agent-violet)_14%,transparent)] text-(--agent-violet)'
                  : 'bg-[color-mix(in_srgb,var(--control-on)_12%,transparent)] text-(--control-on)',
              )}
            >
              <Glyph
                icon={
                  selection.kind === 'ai'
                    ? SparklesIcon
                    : selection.kind === 'market'
                      ? Store01Icon
                      : WORKFLOW_ICON
                }
                size={11}
              />
            </span>
            <span className="truncate">{label}</span>
            {meta && (
              <span className="shrink-0 font-normal text-tertiary">
                <span aria-hidden>· </span>
                {meta}
              </span>
            )}
            <Glyph icon={ArrowDown01Icon} size={11} className="shrink-0 text-tertiary opacity-75" />
          </button>
        }
      />

      <div className="flex shrink-0 items-center gap-0.5">
        {selection.kind === 'library' && (
          <button
            type="button"
            onClick={() => openWorkflowEditor(selection.workflowId, hostId)}
            className="kettu-wf-cap__edit inline-flex h-6 items-center gap-1 rounded-md px-2 text-small font-medium text-tertiary transition-colors hover:bg-hover hover:text-primary"
          >
            <Glyph icon={PencilEdit02Icon} size={11} />
            <span>{t('newSession.workflow.editSchema')}</span>
          </button>
        )}
        <button
          type="button"
          title={t('newSession.workflow.backToGallery')}
          aria-label={t('newSession.workflow.backToGallery')}
          onClick={() => {
            clearWorkflowSelection(projectPath)
            onSelectChange?.()
          }}
          className="kettu-wf-cap__clear grid size-6 place-items-center rounded-md text-tertiary transition-colors hover:bg-hover hover:text-primary"
        >
          <Glyph icon={Cancel01Icon} size={12} />
        </button>
      </div>
    </div>
  )
}
