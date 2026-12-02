// Compact Bot computers & projects scope pill in the Bot composer tray:
// - Displays "N computers, M projects" (or "0 computers" warning state when empty).
// - Popover shows each authorized computer with its mode/projects, unassigned computer names hint,
//   and a "Manage computers & projects" link to the Bot editor (no global "all paired" toggle).

import { useEffect, useMemo, useState } from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  ComputerIcon,
  Folder01Icon,
  LaptopIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  botProjectBasename,
  countAuthorizedExtraFolders,
  effectiveAuthorizedHosts,
  filterAuthorizedTargets,
  listUnassignedHosts,
  normalizeBotProjectPath,
  type BotAuthorizedHost,
  type BotFolderAccess,
  type BotView,
} from '@shared/bots'
import type { Platform } from '@shared/platform'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { toast } from '@renderer/components/ui/toast'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import { botHost, errorMessage } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'
import { openBotEditor } from '@renderer/stores/view'

export function BotProjectsChip({ bot, className }: { bot: BotView; className?: string }) {
  const { t } = useTranslation('bots')
  const targets = useBotsStore((s) => s.targets)
  const refreshTargets = useBotsStore((s) => s.refreshTargets)
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (open) {
      void refreshTargets(botHost(bot.id))
    }
  }, [open, refreshTargets, bot.id])

  const authorizedHosts = useMemo(() => effectiveAuthorizedHosts(bot), [bot])
  const targetsByHostId = useMemo(() => {
    const map = new Map(targets.map((h) => [h.hostId, h]))
    return map
  }, [targets])

  const authorizedTargets = useMemo(() => filterAuthorizedTargets(bot, targets), [bot, targets])
  const unassignedHosts = useMemo(() => listUnassignedHosts(bot, targets), [bot, targets])

  const hostCount = authorizedHosts.length
  const extraFolderCount = useMemo(
    () => countAuthorizedExtraFolders(authorizedHosts),
    [authorizedHosts],
  )
  const projectCount = useMemo(() => {
    if (authorizedTargets.length > 0) {
      return authorizedTargets.reduce((sum, h) => sum + h.projects.length, 0)
    }
    let total = 0
    for (const entry of authorizedHosts) {
      if (entry.projectMode === 'all_projects') {
        total += targetsByHostId.get(entry.hostId)?.projects.length ?? 0
      } else {
        total += entry.projects.length
      }
    }
    return total
  }, [authorizedHosts, authorizedTargets, targetsByHostId])

  const isEmpty = hostCount === 0

  const label = isEmpty
    ? t('projectsChip.empty')
    : extraFolderCount > 0
      ? projectCount === 0
        ? hostCount === 1
          ? t('projectsChip.summaryOneHostFoldersOnly', { folders: extraFolderCount })
          : t('projectsChip.summaryFoldersOnly', { hosts: hostCount, folders: extraFolderCount })
        : hostCount === 1
          ? t('projectsChip.summaryOneHostWithFolders', {
              projects: projectCount,
              folders: extraFolderCount,
            })
          : t('projectsChip.summaryWithFolders', {
              hosts: hostCount,
              projects: projectCount,
              folders: extraFolderCount,
            })
      : hostCount === 1 && projectCount === 1
        ? t('projectsChip.summarySingle')
        : hostCount === 1
          ? t('projectsChip.summaryOneHost', { projects: projectCount })
          : projectCount === 1
            ? t('projectsChip.summaryOneProject', { hosts: hostCount })
            : t('projectsChip.summary', { hosts: hostCount, projects: projectCount })

  const commitAuthorizedHosts = async (nextHosts: BotAuthorizedHost[]) => {
    setSaving(true)
    try {
      await useBotsStore.getState().update(bot.id, { authorizedHosts: nextHosts })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setSaving(false)
    }
  }

  const handleToggleProject = (
    hostId: string | null,
    projectPath: string,
    projectName: string,
    platform: Platform,
  ) => {
    const wantKey = normalizeBotProjectPath(projectPath, platform)
    const nextHosts = authorizedHosts.map((entry) => {
      if (entry.hostId !== hostId) return entry
      const exists = entry.projects.some(
        (p) => normalizeBotProjectPath(p.path, platform) === wantKey,
      )
      const nextProjects = exists
        ? entry.projects.filter((p) => normalizeBotProjectPath(p.path, platform) !== wantKey)
        : [...entry.projects, { path: projectPath, name: projectName }]
      return { ...entry, projectMode: 'selected_projects' as const, projects: nextProjects }
    })
    void commitAuthorizedHosts(nextHosts)
  }

  const handleToggleExtraFolderAccess = (
    hostId: string | null,
    folderPath: string,
    currentAccess: BotFolderAccess,
    platform: Platform,
  ) => {
    const wantKey = normalizeBotProjectPath(folderPath, platform)
    const nextAccess: BotFolderAccess = currentAccess === 'read' ? 'write' : 'read'
    const nextHosts = authorizedHosts.map((entry) => {
      if (entry.hostId !== hostId || !entry.extraFolders) return entry
      return {
        ...entry,
        extraFolders: entry.extraFolders.map((folder) =>
          normalizeBotProjectPath(folder.path, platform) === wantKey
            ? { ...folder, access: nextAccess }
            : folder,
        ),
      }
    })
    void commitAuthorizedHosts(nextHosts)
  }

  const handleRevokeExtraFolder = (
    hostId: string | null,
    folderPath: string,
    platform: Platform,
  ) => {
    const wantKey = normalizeBotProjectPath(folderPath, platform)
    const nextHosts = authorizedHosts.map((entry) => {
      if (entry.hostId !== hostId || !entry.extraFolders) return entry
      const remaining = entry.extraFolders.filter(
        (folder) => normalizeBotProjectPath(folder.path, platform) !== wantKey,
      )
      if (remaining.length === 0) {
        const copy = { ...entry }
        delete copy.extraFolders
        return copy
      }
      return { ...entry, extraFolders: remaining }
    })
    void commitAuthorizedHosts(nextHosts)
  }

  const unassignedNames = unassignedHosts.map((h) => h.name).join(', ')

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={t('projectsChip.title')}
            title={t('projectsChip.title')}
            className={cn(
              'inline-flex h-7 max-w-[260px] shrink-0 items-center gap-1.5 rounded-lg px-2 text-[12.5px] font-medium transition-colors hover:bg-(--bg-hover) focus-visible:outline-none data-[popup-open]:bg-(--bg-hover)',
              isEmpty
                ? 'text-(--warning) hover:text-(--warning)'
                : 'text-secondary hover:text-primary data-[popup-open]:text-primary',
              className,
            )}
          />
        }
      >
        <Glyph
          icon={isEmpty ? Alert02Icon : Folder01Icon}
          size={13.5}
          className={cn('shrink-0', isEmpty ? 'text-(--warning)' : 'text-tertiary')}
        />
        <span className="truncate tabular-nums">{label}</span>
        <Glyph icon={ArrowDown01Icon} size={12} className="shrink-0 text-tertiary" />
      </PopoverTrigger>

      <PopoverContent
        align="start"
        side="top"
        sideOffset={8}
        className="w-[320px] gap-0 overflow-hidden p-0"
      >
        {/* Header: title and unauthorized-target policy indicator */}
        <div className="flex items-center justify-between gap-2 border-b border-(--border-subtle) px-3 py-2">
          <span className="text-[12px] font-medium text-primary">{t('projectsChip.title')}</span>
          <span className="rounded-md bg-(--bg-subtle) px-1.5 py-0.5 text-[10.5px] font-medium text-tertiary">
            {bot.unassignedTargetPolicy === 'deny'
              ? t('projectsChip.policyDeny')
              : t('projectsChip.policyAsk')}
          </span>
        </div>

        {/* Authorized computers and project breakdown */}
        <div className="max-h-[280px] overflow-y-auto p-1.5">
          {authorizedHosts.length === 0 ? (
            <div className="px-2.5 py-4 text-center text-[12px] text-tertiary">
              {t('projectsChip.noProjects')}
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {authorizedHosts.map((entry) => {
                const live = targetsByHostId.get(entry.hostId)
                const platform: Platform = live?.platform ?? 'darwin'
                const hostName =
                  live?.name ??
                  entry.hostName ??
                  (entry.hostId === null ? t('thisComputer') : entry.hostId)
                const isSelf = entry.hostId === null
                const online = live ? live.online : isSelf
                const liveProjects = live?.projects ?? []
                const selectedKeys = new Set(
                  entry.projects.map((p) => normalizeBotProjectPath(p.path, platform)),
                )

                return (
                  <div key={entry.hostId ?? 'local'} className="flex flex-col gap-0.5">
                    <div className="flex items-center gap-1.5 px-2 py-1 text-[11px] font-medium text-tertiary">
                      {isSelf ? (
                        <Glyph
                          icon={platform === 'darwin' ? LaptopIcon : ComputerIcon}
                          size={12}
                          className="shrink-0"
                        />
                      ) : (
                        <HostIcon platform={platform} className="size-3 shrink-0" />
                      )}
                      <span className="truncate text-secondary">{hostName}</span>
                      {isSelf && (
                        <span className="shrink-0 text-[10.5px] text-(--text-disabled)">
                          · {t('thisComputer')}
                        </span>
                      )}
                      <span className="ml-auto shrink-0 rounded bg-(--bg-subtle) px-1.5 py-0.5 text-[10px] font-medium text-tertiary">
                        {entry.projectMode === 'all_projects'
                          ? t('projectsChip.allProjects')
                          : t('projectsChip.selectedProjects', { count: entry.projects.length })}
                      </span>
                      {(entry.extraFolders?.length ?? 0) > 0 && (
                        <span className="shrink-0 rounded bg-(--bg-subtle) px-1.5 py-0.5 text-[10px] font-medium text-secondary">
                          {t('projectsChip.extraFoldersBadge', {
                            count: entry.extraFolders!.length,
                          })}
                        </span>
                      )}
                      {!online && (
                        <span className="shrink-0 text-[10.5px] text-(--warning)">
                          {t('work.offline')}
                        </span>
                      )}
                    </div>

                    {entry.projectMode === 'all_projects' ? (
                      liveProjects.length > 0 ? (
                        <div className="flex flex-wrap gap-1 px-2 pb-1">
                          {liveProjects.map((proj) => (
                            <span
                              key={proj.path}
                              title={proj.path}
                              className="rounded-md bg-(--bg-subtle) px-1.5 py-0.5 text-[11px] text-secondary"
                            >
                              {proj.name}
                            </span>
                          ))}
                        </div>
                      ) : null
                    ) : liveProjects.length > 0 ? (
                      liveProjects.map((proj) => {
                        const checked = selectedKeys.has(
                          normalizeBotProjectPath(proj.path, platform),
                        )
                        return (
                          <label
                            key={proj.path}
                            className={cn(
                              'flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-(--bg-hover)',
                              saving && 'pointer-events-none opacity-65',
                            )}
                          >
                            <Checkbox
                              checked={checked}
                              disabled={saving}
                              onCheckedChange={() =>
                                handleToggleProject(entry.hostId, proj.path, proj.name, platform)
                              }
                              className="mt-0.5"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-[12.5px] font-medium text-primary">
                                {proj.name}
                              </div>
                              <div
                                title={proj.path}
                                className="truncate font-mono text-[11px] text-tertiary"
                              >
                                {proj.path}
                              </div>
                            </div>
                          </label>
                        )
                      })
                    ) : entry.projects.length > 0 ? (
                      <div className="flex flex-wrap gap-1 px-2 pb-1">
                        {entry.projects.map((proj) => (
                          <span
                            key={proj.path}
                            title={proj.path}
                            className="rounded-md bg-(--bg-subtle) px-1.5 py-0.5 text-[11px] text-secondary"
                          >
                            {proj.name ?? proj.path}
                          </span>
                        ))}
                      </div>
                    ) : null}

                    {entry.extraFolders && entry.extraFolders.length > 0 && (
                      <div className="mt-1 border-t border-(--border-subtle) pt-1">
                        <div className="flex items-center gap-1 px-2 py-0.5 text-[10.5px] font-medium text-tertiary">
                          <Glyph icon={Folder01Icon} size={11} className="shrink-0" />
                          <span>{t('projectsChip.extraFoldersTitle')}</span>
                        </div>
                        {entry.extraFolders.map((folder) => {
                          const folderLabel =
                            folder.name ?? botProjectBasename(folder.path, platform)
                          return (
                            <div
                              key={folder.path}
                              className={cn(
                                'flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-(--bg-hover)',
                                saving && 'pointer-events-none opacity-65',
                              )}
                            >
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-[12px] font-medium text-primary">
                                  {folderLabel}
                                </div>
                                <div
                                  title={folder.path}
                                  className="truncate font-mono text-[10.5px] text-tertiary"
                                >
                                  {folder.path}
                                </div>
                              </div>
                              <button
                                type="button"
                                disabled={saving}
                                onClick={() =>
                                  handleToggleExtraFolderAccess(
                                    entry.hostId,
                                    folder.path,
                                    folder.access,
                                    platform,
                                  )
                                }
                                className={cn(
                                  'shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium transition-colors',
                                  folder.access === 'write'
                                    ? 'bg-(--control-on-tint) text-(--control-on)'
                                    : 'bg-(--bg-subtle) text-secondary hover:text-primary',
                                )}
                              >
                                {folder.access === 'write'
                                  ? t('projectsChip.folderReadWrite')
                                  : t('projectsChip.folderReadOnly')}
                              </button>
                              <button
                                type="button"
                                disabled={saving}
                                aria-label={`${t('projectsChip.revokeFolder')} ${folderLabel}`}
                                title={t('projectsChip.revokeFolder')}
                                onClick={() =>
                                  handleRevokeExtraFolder(entry.hostId, folder.path, platform)
                                }
                                className="grid size-5 shrink-0 place-items-center rounded text-tertiary transition-colors hover:bg-(--danger-tint) hover:text-(--danger)"
                              >
                                <Glyph icon={Cancel01Icon} size={11.5} />
                              </button>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* Unassigned paired computer names hint (projects hidden from Bot) */}
        {unassignedHosts.length > 0 && (
          <div className="border-t border-(--border-subtle) bg-(--bg-subtle)/60 px-3 py-2 text-[11px] leading-snug text-tertiary">
            {t('projectsChip.unassignedHint', { hosts: unassignedNames })}
          </div>
        )}

        {/* Footer link to manage computers & projects in the Bot editor */}
        <div className="border-t border-(--border-subtle) p-1.5">
          <button
            type="button"
            onClick={() => {
              setOpen(false)
              openBotEditor(bot.id)
            }}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-[12px] font-medium text-secondary transition-colors hover:bg-(--bg-hover) hover:text-primary"
          >
            <span>{t('projectsChip.manage')}</span>
            <Glyph icon={ArrowRight01Icon} size={13} className="text-tertiary" />
          </button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
