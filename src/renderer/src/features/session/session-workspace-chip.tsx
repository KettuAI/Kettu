import { useMemo } from 'react'
import { Alert02Icon, Book02Icon, Folder01Icon, Layers01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { resolveHarnessCapabilities } from '@shared/harness-capabilities'
import type { ConfigOption, SessionView } from '@shared/thread'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { agentName, agentsOn, useAgentsStore } from '@renderer/stores/agents'
import {
  compactDisplayPath,
  findProjectForRepoPath,
  formatRepoLocation,
  isPathWithinRepo,
  repoPathBasename,
  sameRepoPath,
} from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'
import { hostOfSession } from '@renderer/stores/sessions'

const READ_ONLY_MODES = new Set(['read-only', 'readonly', 'plan'])

function isReadOnlyConfig(config: readonly ConfigOption[] | undefined): boolean {
  if (!config) return false
  const modeOption = config.find((opt) => opt.category === 'mode' || opt.id === 'mode')
  if (!modeOption || typeof modeOption.value !== 'string') return false
  return READ_ONLY_MODES.has(modeOption.value.toLowerCase())
}

interface WorkspaceFolderRow {
  path: string
  name: string
  location: string
  kind: 'primary' | 'subdir' | 'extra'
  git: boolean
}

/**
 * Compact header pill for local multi-directory sessions showing the primary cwd plus extra
 * authorized folder count, with a popover detailing every granted directory and sandbox limits.
 */
export function SessionWorkspaceChip({
  summary,
  session,
}: {
  summary: SessionSummary
  session: SessionView | undefined
}) {
  const { t } = useTranslation('session')
  const hostId = hostOfSession(summary)
  const agentStatus = useAgentsStore((s) => agentsOn(s, hostId).byId[summary.agentId])
  const ownerProject = useProjectsStore((s) =>
    findProjectForRepoPath(s.projects, summary.projectOwner ?? summary.projectPath),
  )

  const model = useMemo(() => {
    if (summary.worktree) return null
    const rawFolders = summary.folders
    if (!rawFolders || rawFolders.length <= 1) return null

    const cwd = summary.projectPath
    const deduped: string[] = [cwd]
    for (const folder of rawFolders) {
      if (!folder || deduped.some((existing) => sameRepoPath(existing, folder))) continue
      deduped.push(folder)
    }
    if (deduped.length <= 1) return null

    const gitByPath = (folder: string): boolean => {
      const repo = ownerProject?.repositories?.find((item) => sameRepoPath(item.path, folder))
      return repo?.git === true
    }

    const rows: WorkspaceFolderRow[] = deduped.map((folder) => {
      const primary = sameRepoPath(folder, cwd)
      const insideCwd = !primary && isPathWithinRepo(folder, cwd)
      const kind: WorkspaceFolderRow['kind'] = primary ? 'primary' : insideCwd ? 'subdir' : 'extra'
      const loc = primary
        ? compactDisplayPath(folder)
        : insideCwd
          ? formatRepoLocation(folder, 'discovered', cwd).text || compactDisplayPath(folder)
          : compactDisplayPath(folder)
      return {
        path: folder,
        name: repoPathBasename(folder),
        location: loc,
        kind,
        git: gitByPath(folder),
      }
    })

    const extraCount = rows.filter((row) => row.kind === 'extra').length
    const additionalCap = resolveHarnessCapabilities(
      summary.agentId,
      agentStatus?.capabilities ?? null,
    ).find((item) => item.id === 'additionalDirectories')
    const capStatus = additionalCap?.status ?? 'unavailable'
    const limitedToCwd = extraCount > 0 && capStatus === 'unavailable'
    const unverifiedAcp = extraCount > 0 && capStatus === 'partial'

    return {
      cwdName: repoPathBasename(cwd),
      otherCount: rows.length - 1,
      rows,
      extraCount,
      limitedToCwd,
      unverifiedAcp,
    }
  }, [
    summary.worktree,
    summary.folders,
    summary.projectPath,
    summary.agentId,
    agentStatus,
    ownerProject,
  ])

  if (!model) return null

  const readOnly = isReadOnlyConfig(session?.config)
  const name = agentName(summary.agentId, hostId)
  const chipLabel = t('workspace.chip', { name: model.cwdName, count: model.otherCount })
  const chipTitle = model.limitedToCwd
    ? t('workspace.cwdOnlyHint', { agent: name })
    : t('workspace.title')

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
        <span className="ks-chip__text">{chipLabel}</span>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={6}
        className="ks-workspace-pop w-84 p-0"
        data-session-workspace-popover=""
      >
        <div className="ks-workspace-pop__head">
          <span className="ks-workspace-pop__title">{t('workspace.title')}</span>
          <span
            className={cn(
              'ks-workspace-pop__mode',
              readOnly ? 'ks-workspace-pop__mode--readonly' : 'ks-workspace-pop__mode--writable',
            )}
          >
            {readOnly ? t('workspace.readOnly') : t('workspace.writable')}
          </span>
        </div>

        {model.limitedToCwd && (
          <div role="status" className="ks-workspace-pop__warn" data-workspace-warning="">
            <Glyph icon={Alert02Icon} size={14} className="mt-0.5 shrink-0" />
            <span>{t('workspace.cwdOnlyHint', { agent: name })}</span>
          </div>
        )}

        {model.unverifiedAcp && (
          <div role="status" className="ks-workspace-pop__note">
            <span>{t('workspace.acpDependsHint', { agent: name })}</span>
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
      </PopoverContent>
    </Popover>
  )
}
