import { useMemo, useState, type ReactElement } from 'react'
import {
  Add01Icon,
  ArrowRight01Icon,
  PencilEdit02Icon,
  Search01Icon,
  SparklesIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Glyph } from '@renderer/features/shell/glyph'
import { attachGlideFill, supportsFineHover, type GlideFillOptions } from '@renderer/lib/glide-fill'
import { cn } from '@renderer/lib/utils'
import { openMarketplace, openWorkflowEditor } from '@renderer/stores/view'
import { useHostWorkflows } from '@renderer/stores/workflows'
import {
  chooseWorkflowSelection,
  sortLibraryWorkflows,
  useWorkflowChoice,
  type WorkflowSelection,
} from './workflow-choice'
import { stepChain, WORKFLOW_ICON, workflowName } from './workflow-picks'

const WORKFLOW_LIST_GLIDE: GlideFillOptions = {
  resolve: (target) => {
    const row = target.closest('[data-wf-row]')
    if (row) return row.matches(':disabled') ? null : row
    return undefined
  },
  ownsFill: (row) => row.hasAttribute('data-active'),
  followFocus: true,
}

function attachWorkflowListGlide(el: HTMLDivElement | null): (() => void) | void {
  if (!el || !supportsFineHover()) return
  return attachGlideFill(el, WORKFLOW_LIST_GLIDE)
}

/**
 * 可复用的 Workflow 搜索切换器（Command-Palette 风格 Popover）：
 * - 供「态② A1 一体化顶帽」与「态① 场景画廊 · 全部流程」共用；
 * - 顶部即时搜索，按「库里已批准的工作流（含悬停直达 Edit）→ AI 自动规划」分组；
 * - 新会话从不批准工作流，所以不列市场里的；底部固定「新建工作流」与「去市场找」。
 */
export function WorkflowSwitcher({
  hostId,
  projectPath,
  selection,
  trigger,
  align = 'start',
  side = 'bottom',
  onSelectChange,
}: {
  hostId: string | null
  projectPath: string
  selection: WorkflowSelection | null
  trigger: ReactElement
  align?: 'start' | 'center' | 'end'
  side?: 'top' | 'bottom'
  onSelectChange?: () => void
}) {
  const { t } = useTranslation(['session', 'common'])
  const workflows = useHostWorkflows(hostId)
  const recentIds = useWorkflowChoice((s) => s.recentIds)
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')

  const sortedLibrary = useMemo(
    () => sortLibraryWorkflows(workflows.entries, recentIds),
    [workflows.entries, recentIds],
  )

  const q = search.trim().toLowerCase()
  const filteredLibrary = useMemo(
    () =>
      sortedLibrary.filter((entry) => {
        if (!q) return true
        const hay = `${workflowName(entry)} ${entry.workflow ? stepChain(entry.workflow) : ''}`
        return hay.toLowerCase().includes(q)
      }),
    [sortedLibrary, q],
  )

  const pickTarget = (next: WorkflowSelection) => {
    chooseWorkflowSelection(projectPath, next)
    setOpen(false)
    setSearch('')
    onSelectChange?.()
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setSearch('')
      }}
    >
      <PopoverTrigger render={trigger} />
      <PopoverContent
        side={side}
        align={align}
        sideOffset={6}
        className="w-[calc(420px*var(--ui-scale))] max-w-[92vw] overflow-hidden p-0 shadow-(--thread-float-shadow)"
      >
        {/* 实时搜索栏 */}
        <div className="flex items-center gap-2 border-b border-(--thread-line) px-3 py-2.5 text-tertiary">
          <Glyph icon={Search01Icon} size={14} className="shrink-0" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('newSession.workflow.pickerSearch')}
            className="min-w-0 flex-1 bg-transparent text-meta text-primary outline-none placeholder:text-tertiary"
          />
        </div>

        {/* 分组列表区 */}
        <div
          ref={attachWorkflowListGlide}
          className="relative isolate flex max-h-[380px] flex-col gap-0.5 overflow-x-hidden overflow-y-auto p-1.5 [--glide-fill-bg:var(--bg-hover)]"
        >
          {/* 1. 我编排好的本地工作流 */}
          {filteredLibrary.length > 0 && (
            <>
              <div className="flex items-center justify-between px-2.5 pt-1.5 pb-1 text-small font-semibold text-tertiary">
                <span>{t('newSession.workflow.libraryGroup')}</span>
                <span className="tabular-nums">{filteredLibrary.length}</span>
              </div>
              {filteredLibrary.map((entry) => {
                const active = selection?.kind === 'library' && selection.workflowId === entry.id
                const stepCount = entry.workflow?.steps.length ?? 0
                return (
                  <div
                    key={entry.id}
                    data-wf-row=""
                    data-active={active ? '' : undefined}
                    className={cn(
                      'group/wfrow flex items-center gap-1 rounded-lg transition-colors',
                      active && 'bg-(--control-on-tint)',
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => pickTarget({ kind: 'library', workflowId: entry.id })}
                      className="flex min-w-0 flex-1 items-center gap-2.5 px-2.5 py-2 text-left"
                    >
                      <span
                        className={cn(
                          'grid size-6.5 shrink-0 place-items-center rounded-[7px]',
                          active
                            ? 'bg-[color-mix(in_srgb,var(--control-on)_14%,transparent)] text-(--control-on)'
                            : 'bg-subtle text-icon',
                        )}
                      >
                        <Glyph icon={WORKFLOW_ICON} size={13} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5 text-meta font-medium text-primary">
                          <span className="truncate">{workflowName(entry)}</span>
                        </span>
                        <span className="mt-0.5 block truncate text-small text-tertiary">
                          {entry.workflow
                            ? stepChain(entry.workflow)
                            : t('newSession.workflow.unreadableHint')}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5 text-small text-tertiary tabular-nums">
                        {stepCount > 0 && (
                          <span className="group-hover/wfrow:hidden">
                            {t('newSession.workflow.stepCountShort', { count: stepCount })}
                          </span>
                        )}
                        {active && (
                          <Glyph icon={Tick02Icon} size={13} className="text-(--control-on)" />
                        )}
                      </span>
                    </button>
                    {/* 悬停行右侧直达编排器 */}
                    <button
                      type="button"
                      title={t('newSession.workflow.editSchema')}
                      onClick={(e) => {
                        e.stopPropagation()
                        setOpen(false)
                        openWorkflowEditor(entry.id, hostId)
                      }}
                      className="mr-1.5 hidden h-6 shrink-0 items-center gap-1 rounded-md bg-subtle px-2 text-small font-medium text-secondary hover:bg-surface hover:text-primary group-hover/wfrow:inline-flex"
                    >
                      <Glyph icon={PencilEdit02Icon} size={11} />
                      <span>{t('newSession.workflow.editSchema')}</span>
                    </button>
                  </div>
                )
              })}
            </>
          )}

          {/* 2. AI 按需求自动规划流程 */}
          {(!q ||
            t('newSession.workflow.aiGenerateLabel').toLowerCase().includes(q) ||
            'ai auto plan generate'.includes(q)) && (
            <>
              {filteredLibrary.length > 0 && <div className="mx-2 my-1 h-px bg-(--thread-line)" />}
              <button
                type="button"
                data-wf-row=""
                data-active={selection?.kind === 'ai' ? '' : undefined}
                onClick={() => pickTarget({ kind: 'ai' })}
                className={cn(
                  'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors',
                  selection?.kind === 'ai' && 'bg-(--control-on-tint)',
                )}
              >
                <span className="grid size-6.5 shrink-0 place-items-center rounded-[7px] bg-[color-mix(in_srgb,var(--agent-violet)_12%,transparent)] text-(--agent-violet)">
                  <Glyph icon={SparklesIcon} size={13} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2 text-meta font-medium text-primary">
                    <span className="truncate">{t('newSession.workflow.aiGenerateLabel')}</span>
                  </span>
                  <span className="mt-0.5 block truncate text-small text-tertiary">
                    {t('newSession.workflow.aiGenerateOptionHint')}
                  </span>
                </span>
                <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--agent-violet)_11%,transparent)] px-1.5 py-0.5 text-[calc(10.5px*var(--ui-scale))] font-medium text-(--agent-violet)">
                  AI
                </span>
                {selection?.kind === 'ai' && (
                  <Glyph icon={Tick02Icon} size={13} className="shrink-0 text-(--control-on)" />
                )}
              </button>
            </>
          )}
        </div>

        {/* 底部固定操作栏：新建编排 + 去市场找 */}
        <div className="flex items-center justify-between border-t border-(--thread-line) bg-app px-3 py-2 text-small">
          <button
            type="button"
            onClick={() => {
              setOpen(false)
              openWorkflowEditor(null, hostId)
            }}
            className="inline-flex items-center gap-1 font-medium text-secondary transition-colors hover:text-primary"
          >
            <Glyph icon={Add01Icon} size={13} />
            <span>{t('newSession.workflow.newWorkflow')}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setOpen(false)
              openMarketplace({ tab: 'workflow', hostId })
            }}
            className="inline-flex items-center gap-0.5 font-medium text-link hover:underline"
          >
            <span>{t('newSession.workflow.browseMarketplace')}</span>
            <Glyph icon={ArrowRight01Icon} size={12} />
          </button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
