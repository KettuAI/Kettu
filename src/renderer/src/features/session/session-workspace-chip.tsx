import { Alert02Icon, Book02Icon, Folder01Icon, Layers01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import type { SessionView } from '@shared/thread'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { useSessionWorkspaceModel, type SessionWorkspaceModel } from './session-header-hooks'

/**
 * Compact header pill for local multi-directory sessions showing the primary cwd plus extra
 * authorized folder count, with a popover detailing every granted directory and sandbox limits.
 */
export function SessionWorkspaceChip({
  summary,
  session,
  model: providedModel,
}: {
  summary: SessionSummary
  session: SessionView | undefined
  model?: SessionWorkspaceModel | null
}) {
  const { t } = useTranslation('session')
  const resolved = useSessionWorkspaceModel(summary, session)
  const model = providedModel !== undefined ? providedModel : resolved

  if (!model) return null

  const chipLabel = t('workspace.chip', { name: model.cwdName, count: model.otherCount })
  const chipTitle = model.limitedToCwd
    ? `${chipLabel} · ${t('workspace.cwdOnlyHint', { agent: model.agentLabel })}`
    : chipLabel

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-session-workspace=""
            data-workspace-limited={model.limitedToCwd ? '' : undefined}
            aria-label={chipLabel}
            title={chipTitle}
            className={cn(
              'ks-chip ks-workspace-chip app-region-no-drag',
              model.limitedToCwd && 'ks-chip--warn',
            )}
          />
        }
      >
        <Glyph
          icon={model.limitedToCwd ? Alert02Icon : Layers01Icon}
          size={13}
          className="shrink-0"
        />
        <span className="ks-chip__text ks-chip__full">{chipLabel}</span>
        <span aria-hidden className="ks-chip__num ks-chip__short tabular">
          +{model.otherCount}
        </span>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={6}
        className="ks-workspace-pop w-84 p-0"
        data-session-workspace-popover=""
      >
        <SessionWorkspacePopoverContent model={model} />
      </PopoverContent>
    </Popover>
  )
}

/** Shared body for the workspace popover, used by both the header chip and the overflow menu. */
export function SessionWorkspacePopoverContent({
  model,
  showHeader = true,
}: {
  model: SessionWorkspaceModel
  showHeader?: boolean
}) {
  const { t } = useTranslation('session')
  return (
    <>
      {showHeader && (
        <div className="ks-workspace-pop__head">
          <span className="ks-workspace-pop__title">{t('workspace.title')}</span>
          <span
            className={cn(
              'ks-workspace-pop__mode',
              model.readOnly
                ? 'ks-workspace-pop__mode--readonly'
                : 'ks-workspace-pop__mode--writable',
            )}
          >
            {model.readOnly ? t('workspace.readOnly') : t('workspace.writable')}
          </span>
        </div>
      )}

      {model.limitedToCwd && (
        <div role="status" className="ks-workspace-pop__warn" data-workspace-warning="">
          <Glyph icon={Alert02Icon} size={14} className="mt-0.5 shrink-0" />
          <span>{t('workspace.cwdOnlyHint', { agent: model.agentLabel })}</span>
        </div>
      )}

      {model.unverifiedAcp && (
        <div role="status" className="ks-workspace-pop__note">
          <span>{t('workspace.acpDependsHint', { agent: model.agentLabel })}</span>
        </div>
      )}

      <div className="ks-workspace-pop__list">
        {model.rows.map((row) => {
          const accessTag =
            row.kind === 'primary'
              ? t('workspace.primary')
              : row.kind === 'subdir'
                ? t('workspace.insideCwd')
                : model.limitedToCwd
                  ? t('workspace.notGranted')
                  : t('workspace.granted')
          return (
            <div
              key={row.path}
              className={cn(
                'ks-workspace-pop__row',
                row.kind === 'extra' && model.limitedToCwd && 'ks-workspace-pop__row--dim',
              )}
            >
              <Glyph
                icon={row.git ? Book02Icon : Folder01Icon}
                size={13}
                className="mt-0.5 shrink-0 text-tertiary"
              />
              <div className="min-w-0 flex-1">
                <div className="ks-workspace-pop__name-line">
                  <span className="ks-workspace-pop__name" title={row.name}>
                    {row.name}
                  </span>
                  <span
                    className={cn(
                      'ks-workspace-pop__tag',
                      row.kind === 'primary' && 'ks-workspace-pop__tag--primary',
                      row.kind === 'extra' && model.limitedToCwd && 'ks-workspace-pop__tag--warn',
                    )}
                  >
                    {accessTag}
                  </span>
                </div>
                <div className="ks-workspace-pop__path font-mono" title={row.path}>
                  {row.location}
                </div>
              </div>
            </div>
          )
        })}
      </div>
    </>
  )
}
