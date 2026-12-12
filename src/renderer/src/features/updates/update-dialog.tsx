import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { InformationCircleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { RunningWork } from '@shared/ipc'
import { compareReleaseVersions, restartWaitsFor, type ReleaseNotesRange } from '@shared/updates'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Button } from '@renderer/components/ui/button'
import { errorMessage } from '@renderer/lib/host'
import {
  activeReleaseLocale,
  DEFAULT_EXPANDED_RELEASE_COUNT,
  defaultExpandedVersions,
  parseFallbackHighlights,
  parseReleaseNotes,
} from '@renderer/lib/release-notes-parser'
import { cn } from '@renderer/lib/utils'
import {
  getCachedReleaseNotesRange,
  openReleaseNotes,
  openUpdateDialog,
  releaseNotesCacheKey,
  releaseNotesRangeCacheKey,
  setCachedReleaseNotesRange,
  useUpdatesStore,
} from '@renderer/stores/updates'
import { Glyph } from '@renderer/features/shell/glyph'
import {
  FallbackHighlightsCard,
  ReleaseRangeTimeline,
  type ReleaseVersionEntry,
} from './release-notes-timeline'
import { RunningWorkList } from './running-work'

// 弹窗打开期间持续轮询运行中的会话与终端状态。
const WORK_POLL_MS = 2000
// 仅在无任何本地兜底摘要且跨网请求超过 120ms 时才展示轻量占位，避免瞬时闪烁。
const RANGE_SKELETON_DELAY_MS = 120

/** What a restart would stop, read again while `open`; null until the first answer. */
function useRunningWork(open: boolean): RunningWork | null {
  const [work, setWork] = useState<RunningWork | null>(null)
  useEffect(() => {
    if (!open) return
    let live = true
    const read = (): void => {
      window.kettu.updates
        .runningWork()
        .then((next) => live && setWork(next))
        .catch((error: unknown) =>
          console.warn(`Could not read the running work: ${errorMessage(error)}`),
        )
    }
    read()
    const timer = setInterval(read, WORK_POLL_MS)
    return () => {
      live = false
      clearInterval(timer)
      // 下次打开弹窗前清空旧列表，避免残留上次快照。
      setWork(null)
    }
  }, [open])
  return work
}

function useNow(open: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!open) return
    const tick = (): void => setNow(Date.now())
    const first = setTimeout(tick, 0)
    const timer = setInterval(tick, 1000)
    return () => {
      clearTimeout(first)
      clearInterval(timer)
    }
  }, [open])
  return now
}

/** 异步拉取「当前版本 → 目标版本」跨版本区间更新日志，不阻塞重启操作且离线自动静默降级。 */
function useUpdateDialogRange(
  open: boolean,
  targetVersion: string | null,
  currentVersion: string | null,
): { range: ReleaseNotesRange | null; loading: boolean } {
  const normalizedTarget = targetVersion ? releaseNotesCacheKey(targetVersion) : null
  const normalizedFrom = useMemo(() => {
    if (!normalizedTarget || !currentVersion) return null
    const fromKey = releaseNotesCacheKey(currentVersion)
    return compareReleaseVersions(fromKey, normalizedTarget) < 0 ? fromKey : null
  }, [currentVersion, normalizedTarget])

  const rangeKey = normalizedTarget
    ? releaseNotesRangeCacheKey(normalizedTarget, normalizedFrom)
    : null
  const cachedRange =
    open && normalizedTarget
      ? (getCachedReleaseNotesRange(normalizedTarget, normalizedFrom) ?? null)
      : null

  const [fetched, setFetched] = useState<{ key: string; range: ReleaseNotesRange } | null>(null)
  const [skeletonKey, setSkeletonKey] = useState<string | null>(null)

  const resolvedRange =
    cachedRange ?? (rangeKey && fetched?.key === rangeKey ? fetched.range : null)

  useEffect(() => {
    if (!open || !normalizedTarget || !rangeKey || cachedRange) return

    let cancelled = false
    const timer = setTimeout(() => {
      if (!cancelled) setSkeletonKey(rangeKey)
    }, RANGE_SKELETON_DELAY_MS)

    window.kettu.updates
      .releaseNotesRange(normalizedTarget, {
        ...(normalizedFrom ? { fromVersion: normalizedFrom } : {}),
      })
      .then((nextRange) => {
        if (cancelled) return
        clearTimeout(timer)
        setCachedReleaseNotesRange(nextRange, normalizedFrom)
        setFetched({ key: rangeKey, range: nextRange })
        setSkeletonKey((prev) => (prev === rangeKey ? null : prev))
      })
      .catch(() => {
        // 离线或拉取异常时静默保留 highlights 兜底，不阻断用户执行重启。
        if (cancelled) return
        clearTimeout(timer)
        setSkeletonKey((prev) => (prev === rangeKey ? null : prev))
      })

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [open, normalizedTarget, normalizedFrom, rangeKey, cachedRange])

  return {
    range: resolvedRange,
    loading: Boolean(open && rangeKey && !resolvedRange && skeletonKey === rangeKey),
  }
}

function warnOnFailure(call: Promise<void>, what: string): void {
  call.catch((error: unknown) => console.warn(`Could not ${what}: ${errorMessage(error)}`))
}

export interface UpdateDialogViewProps {
  open: boolean
  version: string | null
  /** 当前运行版本，用于展示「当前版本 → 目标版本」升级区间。 */
  currentVersion?: string | null
  /** 跨版本区间聚合结果；存在时优先以倒序分层视图展示。 */
  range?: ReleaseNotesRange | null
  /** 区间聚合日志是否处于加载中（且超过防闪烁阈值）。 */
  rangeLoading?: boolean
  highlights: string[]
  work: RunningWork | null
  waiting: boolean
  now: number
  defaultButton: RefObject<HTMLButtonElement | null>
  onOpenChange: (open: boolean) => void
  onRestartNow: () => void
  onRestartWhenIdle: () => void
  onStopWaiting: () => void
  onOpenReleaseNotes?: () => void
}

/**
 * 更新就绪确认弹窗展示层：
 * - 顶部固定标题与「当前版本 → 目标版本」区间胶囊，底部固定操作栏；
 * - 中部可滚动区展示跨版本倒序分层摘要（默认展开最新 1~2 版，其余折叠，每版带 GitHub 详情外链），
 *   离线或未返回时以单版 `highlights` 分层卡片兜底；
 * - 完整保留活跃会话/终端/Linux systemd cgroup 后台进程提示及「立即重启 / 完成后重启」流程。
 */
export function UpdateDialogView({
  open,
  version,
  currentVersion = null,
  range = null,
  rangeLoading = false,
  highlights,
  work,
  waiting,
  now,
  defaultButton,
  onOpenChange,
  onRestartNow,
  onRestartWhenIdle,
  onStopWaiting,
  onOpenReleaseNotes,
}: UpdateDialogViewProps) {
  const { t, i18n } = useTranslation('updates')
  const locale = activeReleaseLocale(i18n.language)
  const sessions = work?.sessions ?? []
  const terminals = work?.terminals ?? []
  const hasBackgroundTerminals = terminals.some((terminal) => terminal.background)
  const busy = sessions.length + terminals.length > 0
  const waitable = !hasBackgroundTerminals && sessions.some(restartWaitsFor)
  // Waiting covers turns and subagents; terminal commands and background tasks still stop.
  const notWaited = terminals.length > 0 || sessions.some((s) => !restartWaitsFor(s))
  const cgroupWarning =
    work?.systemdCgroupKill && hasBackgroundTerminals ? t('dialog.cgroupKillWarning') : ''

  const normalizedVersion = version ? releaseNotesCacheKey(version) : null
  const normalizedFrom = useMemo(() => {
    if (!normalizedVersion || !currentVersion) return null
    const fromKey = releaseNotesCacheKey(currentVersion)
    return compareReleaseVersions(fromKey, normalizedVersion) < 0 ? fromKey : null
  }, [currentVersion, normalizedVersion])

  const entries: ReleaseVersionEntry[] = useMemo(() => {
    if (!range || range.releases.length === 0) return []
    return range.releases.map((release) => ({
      release,
      parsed: parseReleaseNotes(release.body, locale),
    }))
  }, [range, locale])

  const fallbackItems = useMemo(
    () => (entries.length === 0 ? parseFallbackHighlights(highlights, locale) : []),
    [entries.length, highlights, locale],
  )

  const [toggledVersions, setToggledVersions] = useState<Readonly<Record<string, boolean>>>({})
  const expandedVersions = useMemo(() => {
    const defaults = defaultExpandedVersions(
      entries.map((entry) => entry.release.version),
      DEFAULT_EXPANDED_RELEASE_COUNT,
    )
    const result = new Set(defaults)
    for (const [ver, isOpen] of Object.entries(toggledVersions)) {
      if (isOpen) result.add(ver)
      else result.delete(ver)
    }
    return result
  }, [entries, toggledVersions])

  const handleToggleVersion = useCallback(
    (targetVersion: string) => {
      setToggledVersions((prev) => ({
        ...prev,
        [targetVersion]: !expandedVersions.has(targetVersion),
      }))
    },
    [expandedVersions],
  )

  const hasNotesBlock = entries.length > 0 || fallbackItems.length > 0 || rangeLoading

  const note = waiting
    ? t('dialog.waiting')
    : waitable
      ? `${t('dialog.waitable')}${notWaited ? t('dialog.notWaited') : ''}`
      : busy
        ? `${t('dialog.stops')}${cgroupWarning}`
        : t('dialog.note')

  return (
    <AlertDialog surface="update" open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        initialFocus={defaultButton}
        className="flex max-h-[min(82svh,640px)] flex-col gap-0 overflow-hidden px-0 pt-5 pb-4.5 data-[size=default]:sm:max-w-[520px]"
      >
        <AlertDialogHeader className="shrink-0 px-5.5">
          <div className="flex flex-wrap items-center gap-2">
            <AlertDialogTitle>{t('dialog.title', { version: version ?? '' })}</AlertDialogTitle>
            {normalizedFrom && normalizedVersion && (
              <span
                data-slot="update-dialog-version-range"
                className="inline-flex h-5 items-center gap-1 rounded-md bg-subtle px-2 font-mono text-[11px] leading-none font-medium text-tertiary shadow-[inset_0_0_0_var(--hairline)_var(--border-subtle)]"
              >
                <span>v{normalizedFrom} →</span>
                <strong className="font-semibold text-(--shell-ink)">v{normalizedVersion}</strong>
                {entries.length > 1 && (
                  <>
                    <span aria-hidden="true" className="text-(--shell-faint)">
                      ·
                    </span>
                    <span className="font-sans text-[11px] font-normal text-tertiary">
                      {t('dialog.versionCount', { count: entries.length })}
                    </span>
                  </>
                )}
              </span>
            )}
          </div>
        </AlertDialogHeader>
        <div
          data-slot="update-dialog-body"
          className={cn(
            hasNotesBlock || busy ? 'mt-3.5' : 'mt-3',
            'min-h-0 flex-1 overflow-y-auto px-5.5',
          )}
        >
          {entries.length > 0 && normalizedVersion ? (
            <ReleaseRangeTimeline
              entries={entries}
              locale={locale}
              expandedVersions={expandedVersions}
              onToggleVersion={handleToggleVersion}
              variant="compact"
              partial={range?.partial}
              truncated={range?.truncated}
              fromVersion={range?.fromVersion ?? normalizedFrom}
              toVersion={normalizedVersion}
            />
          ) : fallbackItems.length > 0 && normalizedVersion ? (
            <FallbackHighlightsCard
              version={normalizedVersion}
              items={fallbackItems}
              locale={locale}
            />
          ) : rangeLoading ? (
            <div
              data-slot="update-dialog-notes-skeleton"
              aria-busy="true"
              className="flex flex-col gap-2 rounded-[11px] bg-subtle px-3 py-2.5 motion-safe:animate-pulse"
            >
              <div className="h-3 w-24 rounded-md bg-hover" />
              <div className="h-2.75 w-[90%] rounded-md bg-hover" />
              <div className="h-2.75 w-[74%] rounded-md bg-hover" />
            </div>
          ) : null}
          {busy && (
            <>
              <p className={cn(hasNotesBlock ? 'mt-4' : 'mt-0.5', 'text-control text-secondary')}>
                {waiting || waitable ? t('dialog.working') : t('dialog.running')}
              </p>
              <RunningWorkList sessions={sessions} terminals={terminals} now={now} />
            </>
          )}
          <AlertDialogDescription
            className={cn(
              (hasNotesBlock || busy) && 'mt-3',
              'flex gap-2 rounded-[10px] bg-(--shell-chip) px-3 py-2.5 text-hint leading-normal text-secondary',
            )}
          >
            <Glyph
              icon={InformationCircleIcon}
              size={14}
              className="mt-0.5 shrink-0 text-tertiary"
            />
            {note}
          </AlertDialogDescription>
        </div>
        <AlertDialogFooter className="mt-4.5 shrink-0 items-center px-5.5">
          {version !== null && (
            <button
              type="button"
              onClick={onOpenReleaseNotes}
              className="mr-auto cursor-pointer border-0 bg-transparent p-0 text-control text-secondary underline underline-offset-2 hover:text-foreground focus-ring"
            >
              {t('dialog.releaseNotes')}
            </button>
          )}
          {waiting ? (
            <>
              <Button variant="ghost" size="dialog" onClick={onStopWaiting}>
                {t('dialog.stopWaiting')}
              </Button>
              <Button variant="outline" size="dialog" onClick={onRestartNow}>
                {t('dialog.restart')}
              </Button>
              <AlertDialogCancel ref={defaultButton} variant="default">
                {t('dialog.keepWaiting')}
              </AlertDialogCancel>
            </>
          ) : waitable ? (
            <>
              <AlertDialogCancel variant="ghost">{t('dialog.later')}</AlertDialogCancel>
              <Button variant="outline" size="dialog" onClick={onRestartNow}>
                {t('dialog.restart')}
              </Button>
              <AlertDialogAction ref={defaultButton} onClick={onRestartWhenIdle}>
                {t('dialog.restartWhenIdle')}
              </AlertDialogAction>
            </>
          ) : (
            <>
              <AlertDialogCancel variant="outline">{t('dialog.later')}</AlertDialogCancel>
              <AlertDialogAction ref={defaultButton} onClick={onRestartNow}>
                {t('dialog.restart')}
              </AlertDialogAction>
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/**
 * A downloaded update, before the restart into it: its version range, concise layered release
 * notes across intermediate versions, the work a restart would stop, and Restart now or Later.
 * With sessions working it offers to restart once they finish instead, and while that waits it can
 * stop waiting. Restart on the update card opens it; it never opens itself.
 */
export function UpdateDialog() {
  const { i18n } = useTranslation('updates')
  const defaultButton = useRef<HTMLButtonElement>(null)
  const open = useUpdatesStore((s) => s.dialogOpen)
  const current = useUpdatesStore((s) => s.status?.current ?? null)
  const state = useUpdatesStore((s) => s.status?.state ?? null)
  const waiting = useUpdatesStore((s) => s.status?.restartWhenIdle ?? null) !== null
  const ready = state?.kind === 'ready' ? state : null
  const shown = open && !!ready
  const work = useRunningWork(shown)
  const now = useNow(shown)
  const { range, loading: rangeLoading } = useUpdateDialogRange(
    shown,
    ready?.version ?? null,
    current,
  )
  const notes = ready?.notes
  const highlights =
    (i18n.language.startsWith('zh') ? notes?.['zh-CN'] : undefined) ?? notes?.en ?? []
  const busy = (work?.sessions.length ?? 0) + (work?.terminals.length ?? 0) > 0

  const restartNow = () => {
    openUpdateDialog(false)
    // The work shown was confirmed here; with none shown, main still asks if some has started.
    const updates = window.kettu.updates
    warnOnFailure(busy ? updates.restartConfirmed() : updates.restart(), 'restart to update')
  }
  const restartWhenIdle = () => {
    openUpdateDialog(false)
    warnOnFailure(window.kettu.updates.restartWhenIdle(), 'wait to restart to update')
  }
  const stopWaiting = () => {
    openUpdateDialog(false)
    warnOnFailure(window.kettu.updates.cancelRestartWhenIdle(), 'stop waiting to restart')
  }

  const openReleaseNotesModal = () => {
    if (!ready) return
    openReleaseNotes({
      version: ready.version,
      fromVersion: current && current !== ready.version ? current : null,
      context: 'pending',
      overDialog: true,
    })
  }

  return (
    <UpdateDialogView
      open={shown}
      version={ready?.version ?? null}
      currentVersion={current}
      range={range}
      rangeLoading={rangeLoading}
      highlights={highlights}
      work={work}
      waiting={waiting}
      now={now}
      defaultButton={defaultButton}
      onOpenChange={(next) => openUpdateDialog(next)}
      onRestartNow={restartNow}
      onRestartWhenIdle={restartWhenIdle}
      onStopWaiting={stopWaiting}
      onOpenReleaseNotes={openReleaseNotesModal}
    />
  )
}
