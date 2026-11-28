// Bot 受管项目速选胶囊（挂载于 Bot 主对话输入区与首次空态输入区左下工具栏 `+` 右侧）：
// - 轻巧胶囊呈现 `📁 N projects ⌄` 或 `📁 Any project ⌄`；
// - 点击弹出原生 Popover：顶部 `Any project on demand` 原生软方 Switch，下方按电脑分组多选项目并实时保存。

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown01Icon,
  ComputerIcon,
  Folder01Icon,
  LaptopIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BotTargetRef, BotView } from '@shared/bots'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Switch } from '@renderer/components/ui/switch'
import { toast } from '@renderer/components/ui/toast'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'

/** 生成受管项目唯一键，区分不同主机下的同名路径。 */
function targetKey(hostId: string | null, projectPath: string): string {
  return `${hostId ?? 'local'}::${projectPath}`
}

export function BotProjectsChip({
  bot,
  className,
}: {
  bot: BotView
  className?: string
}) {
  const { t } = useTranslation('bots')
  const targets = useBotsStore((s) => s.targets)
  const refreshTargets = useBotsStore((s) => s.refreshTargets)
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  // 暂存上次非空受管项目集合，方便在关闭「按需任意项目」开关时一键恢复
  const lastPickedRef = useRef<BotTargetRef[]>(bot.targets)

  useEffect(() => {
    if (bot.targets.length > 0) {
      lastPickedRef.current = bot.targets
    }
  }, [bot.targets])

  useEffect(() => {
    if (open) {
      void refreshTargets()
    }
  }, [open, refreshTargets])

  const selectedKeys = useMemo(
    () => new Set(bot.targets.map((item) => targetKey(item.hostId, item.projectPath))),
    [bot.targets],
  )
  const anyProject = bot.targetMode === 'all'
  const localOnly = bot.targetMode === 'local'

  const allAvailableTargets = useMemo(() => {
    const list: BotTargetRef[] = []
    for (const host of targets) {
      for (const proj of host.projects) {
        list.push({
          hostId: host.hostId,
          projectPath: proj.path,
          projectName: proj.name,
        })
      }
    }
    return list
  }, [targets])

  const localAvailableTargets = useMemo(
    () => allAvailableTargets.filter((item) => item.hostId === null),
    [allAvailableTargets],
  )

  const commitScope = async (
    nextMode: 'local' | 'selected' | 'all',
    nextTargets: BotTargetRef[],
  ) => {
    setSaving(true)
    try {
      await useBotsStore.getState().update(bot.id, {
        targetMode: nextMode,
        targets: nextTargets,
      })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setSaving(false)
    }
  }

  const handleToggleAny = (checked: boolean) => {
    if (checked) {
      if (bot.targets.length > 0) {
        lastPickedRef.current = bot.targets
      }
      void commitScope('all', [])
      return
    }
    // 关闭「按需任意项目」时恢复上次白名单，若历史为空则回退到安全的本机项目默认模式
    if (lastPickedRef.current.length > 0) {
      void commitScope('selected', lastPickedRef.current)
      return
    }
    void commitScope('local', [])
  }

  const handleToggleProject = (hostId: string | null, projectPath: string, projectName: string) => {
    const key = targetKey(hostId, projectPath)
    // 当前处于 local 模式时，以本机全部项目作为初始选中基线再做增减
    const baseTargets = localOnly ? localAvailableTargets : bot.targets
    const baseKeys = new Set(baseTargets.map((item) => targetKey(item.hostId, item.projectPath)))
    const exists = baseKeys.has(key)
    const nextTargets: BotTargetRef[] = exists
      ? baseTargets.filter((item) => targetKey(item.hostId, item.projectPath) !== key)
      : [...baseTargets, { hostId, projectPath, projectName }]
    void commitScope('selected', nextTargets)
  }

  const label = anyProject
    ? t('projectsChip.any')
    : localOnly
      ? t('projectsChip.count', { count: localAvailableTargets.length })
      : t('projectsChip.count', { count: bot.targets.length })

  const hostsWithProjects = targets.filter((host) => host.projects.length > 0)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={t('projectsChip.title')}
            title={t('projectsChip.title')}
            className={cn(
              'inline-flex h-7 max-w-[180px] shrink-0 items-center gap-1.5 rounded-lg px-2 text-[12.5px] font-medium text-secondary transition-colors hover:bg-(--bg-hover) hover:text-primary focus-visible:outline-none data-[popup-open]:bg-(--bg-hover) data-[popup-open]:text-primary',
              className,
            )}
          />
        }
      >
        <Glyph icon={Folder01Icon} size={13.5} className="shrink-0 text-tertiary" />
        <span className="truncate">{label}</span>
        <Glyph icon={ArrowDown01Icon} size={12} className="shrink-0 text-tertiary" />
      </PopoverTrigger>

      <PopoverContent
        align="start"
        side="top"
        sideOffset={8}
        className="w-[310px] gap-0 overflow-hidden p-0"
      >
        {/* 顶部：按需任意项目开关 */}
        <div className="flex items-center justify-between gap-3 border-b border-(--border-subtle) px-3 py-2.5">
          <div className="min-w-0">
            <div className="text-[12.5px] font-medium text-primary">
              {t('workbench.anyProject')}
            </div>
            <div className="mt-0.5 text-[11px] leading-snug text-tertiary">
              {t('projectsChip.anyHint')}
            </div>
          </div>
          <Switch
            checked={anyProject}
            disabled={saving}
            aria-label={t('workbench.anyProject')}
            onCheckedChange={handleToggleAny}
          />
        </div>

        {/* 下方：按电脑分组的项目多选列表 */}
        <div className="max-h-[280px] overflow-y-auto p-1.5">
          {hostsWithProjects.length === 0 ? (
            <div className="px-2.5 py-4 text-center text-[12px] text-tertiary">
              {t('projectsChip.noProjects')}
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {hostsWithProjects.map((host) => (
                <div key={host.hostId ?? 'local'} className="flex flex-col gap-0.5">
                  <div className="flex items-center gap-1.5 px-2 py-1 text-[11px] font-medium text-tertiary">
                    {host.self ? (
                      <Glyph
                        icon={host.platform === 'darwin' ? LaptopIcon : ComputerIcon}
                        size={12}
                        className="shrink-0"
                      />
                    ) : (
                      <HostIcon platform={host.platform} className="size-3 shrink-0" />
                    )}
                    <span className="truncate">{host.name}</span>
                    {host.self && (
                      <span className="shrink-0 text-[10.5px] text-(--text-disabled)">
                        · {t('thisComputer')}
                      </span>
                    )}
                    {!host.online && (
                      <span className="ml-auto shrink-0 text-[10.5px] text-(--warning)">
                        {t('work.offline')}
                      </span>
                    )}
                  </div>

                  {host.projects.map((proj) => {
                    const key = targetKey(host.hostId, proj.path)
                    const checked =
                      anyProject || (localOnly && host.hostId === null) || selectedKeys.has(key)
                    return (
                      <label
                        key={key}
                        className={cn(
                          'flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-(--bg-hover)',
                          saving && 'pointer-events-none opacity-65',
                        )}
                      >
                        <Checkbox
                          checked={checked}
                          disabled={saving}
                          onCheckedChange={() =>
                            handleToggleProject(host.hostId, proj.path, proj.name)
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
                  })}
                </div>
              ))}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
