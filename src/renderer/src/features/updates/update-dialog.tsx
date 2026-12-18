import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { ArrowUpRight01Icon, InformationCircleIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { RunningWork } from '@shared/ipc'
import {
  activeReleaseLocale,
  parseFallbackHighlights,
  parseReleaseNotes,
  type ParsedReleaseNotes,
} from '@shared/release-notes-parser'
import {
  compareReleaseVersions,
  releaseUrl,
  restartWaitsFor,
  type ReleaseHighlightLang,
  type ReleaseHighlightTheme,
  type ReleaseNotes,
  type ReleaseNotesRange,
} from '@shared/updates'
import { Button as AffectButton } from '@renderer/components/affect/button'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { BrandIcon } from '@renderer/components/brand'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { useDark } from '@renderer/hooks/use-dark'
import { errorMessage } from '@renderer/lib/host'
import {
  getCachedReleaseNotesRange,
  openUpdateDialog,
  releaseNotesCacheKey,
  releaseNotesRangeCacheKey,
  setCachedReleaseNotesRange,
  useUpdatesStore,
} from '@renderer/stores/updates'
import { Glyph } from '@renderer/features/shell/glyph'
import { ReleaseNotesContent, ReleaseNotesSkeleton } from './release-notes-content'
import {
  buildEyebrow,
  releaseNotesViewFromItems,
  useCompactDialogHeight,
  useHighlightImage,
  useScrollFades,
  type ReleaseNotesView,
} from './release-notes-view'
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

interface ParsedReleaseEntry {
  release: ReleaseNotes
  parsed: ParsedReleaseNotes
}

export interface UpdateDialogViewProps {
  open: boolean
  version: string | null
  /** 当前运行版本，用于眉题里的「从哪个版本更新」。 */
  currentVersion?: string | null
  /** 跨版本区间聚合结果；存在时按版本分页展示，与「更新内容」弹窗同一套分段样式。 */
  range?: ReleaseNotesRange | null
  /** 区间聚合日志是否处于加载中（且超过防闪烁阈值）。 */
  rangeLoading?: boolean
  highlights: string[]
  /** 多版本时选中的版本；为空或不在区间内时展示最新版本。 */
  selectedVersion?: string | null
  highlightImageUrl?: string | null
  compactHeight?: boolean
  work: RunningWork | null
  waiting: boolean
  now: number
  defaultButton: RefObject<HTMLButtonElement | null>
  onSelectVersion?: (version: string) => void
  onOpenChange: (open: boolean) => void
  onRestartNow: () => void
  onRestartWhenIdle: () => void
  onStopWaiting: () => void
}

/**
 * 更新就绪确认弹窗展示层，外框、页头、版本切换、分段内容与页脚都和「更新内容」弹窗一致：
 * - 中部可滚动区展示「本次重点 / 新功能 / 改进 / 修复」分段，多版本时用分段控件切换版本，
 *   离线或未返回时以单版 `highlights` 推断分类兜底；
 * - 内容区下方固定展示重启会停止的会话与终端（含 Linux systemd cgroup 提示），不会被长日志挤出视野；
 * - 页脚左侧链到 GitHub 发布页，右侧保留「稍后 / 立即重启 / 完成后重启」流程。
 */
export function UpdateDialogView({
  open,
  version,
  currentVersion = null,
  range = null,
  rangeLoading = false,
  highlights,
  selectedVersion = null,
  highlightImageUrl = null,
  compactHeight = false,
  work,
  waiting,
  now,
  defaultButton,
  onSelectVersion,
  onOpenChange,
  onRestartNow,
  onRestartWhenIdle,
  onStopWaiting,
}: UpdateDialogViewProps) {
  const { t, i18n } = useTranslation('updates')
  const locale = activeReleaseLocale(i18n.language)
  const english = locale === 'en'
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

  const entries: ParsedReleaseEntry[] = useMemo(() => {
    if (!range || range.releases.length === 0) return []
    return range.releases.map((release) => ({
      release,
      parsed: parseReleaseNotes(release.body, locale),
    }))
  }, [range, locale])

  const activeEntry =
    entries.find((entry) => entry.release.version === selectedVersion) ?? entries[0] ?? null

  const fallbackNotes: ReleaseNotesView | null = useMemo(() => {
    if (entries.length > 0) return null
    const items = parseFallbackHighlights(highlights, locale)
    return items.length > 0 ? releaseNotesViewFromItems(items) : null
  }, [entries.length, highlights, locale])

  const shownNotes = activeEntry?.parsed ?? fallbackNotes
  const shownVersion = activeEntry?.release.version ?? normalizedVersion
  const shownImageUrl = compactHeight ? null : highlightImageUrl
  const hasNotesBlock = (shownNotes !== null && shownVersion !== null) || rangeLoading
  const primaryHtmlUrl =
    activeEntry?.release.htmlUrl ?? (normalizedVersion ? releaseUrl(normalizedVersion) : null)

  const eyebrow = buildEyebrow({
    t,
    context: 'pending',
    canRestart: true,
    normalizedFrom,
    releaseCount: entries.length,
    dateLabel: null,
  })

  const fadeWatch = useMemo(
    () => [shownNotes, shownImageUrl, rangeLoading] as const,
    [shownNotes, shownImageUrl, rangeLoading],
  )
  const { bodyRef, fades, updateFades } = useScrollFades(open, fadeWatch)

  const handleVersionChange = (next: string) => {
    onSelectVersion?.(next)
    const el = bodyRef.current
    if (el) {
      el.scrollTop = 0
      requestAnimationFrame(updateFades)
    }
  }

  const note = waiting
    ? t('dialog.waiting')
    : waitable
      ? `${t('dialog.waitable')}${notWaited ? t('dialog.notWaited') : ''}`
      : busy
        ? `${t('dialog.stops')}${cgroupWarning}`
        : t('dialog.note')

  const close = () => onOpenChange(false)
  let footerActions: ReactNode
  if (waiting) {
    footerActions = (
      <>
        <AffectButton variant="ghost" size="md" onClick={onStopWaiting}>
          {t('dialog.stopWaiting')}
        </AffectButton>
        <AffectButton variant="secondary" size="md" onClick={onRestartNow}>
          {t('dialog.restart')}
        </AffectButton>
        <AffectButton ref={defaultButton} variant="primary" size="md" onClick={close}>
          {t('dialog.keepWaiting')}
        </AffectButton>
      </>
    )
  } else if (waitable) {
    footerActions = (
      <>
        <AffectButton variant="ghost" size="md" onClick={close}>
          {t('dialog.later')}
        </AffectButton>
        <AffectButton variant="secondary" size="md" onClick={onRestartNow}>
          {t('dialog.restart')}
        </AffectButton>
        <AffectButton ref={defaultButton} variant="primary" size="md" onClick={onRestartWhenIdle}>
          {t('dialog.restartWhenIdle')}
        </AffectButton>
      </>
    )
  } else {
    footerActions = (
      <>
        <AffectButton variant="secondary" size="md" onClick={close}>
          {t('dialog.later')}
        </AffectButton>
        <AffectButton ref={defaultButton} variant="primary" size="md" onClick={onRestartNow}>
          {t('dialog.restart')}
        </AffectButton>
      </>
    )
  }

  return (
    <AlertDialog surface="update" open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        initialFocus={defaultButton}
        data-slot="update-dialog"
        className="rn-dlg rn-dlg--update"
      >
        <header data-slot="update-dialog-header" className="rn-head">
          <BrandIcon size={40} className="rn-icon" />
          <div className="rn-titles">
            <p data-slot="update-dialog-eyebrow" className="rn-eyebrow">
              {eyebrow}
            </p>
            <AlertDialogTitle className="rn-title">
              {t('dialog.title', { version: version ?? '' })}
            </AlertDialogTitle>
          </div>
        </header>

        {entries.length > 1 && activeEntry && (
          <div data-slot="update-dialog-version-tabs" className="rn-seg">
            <SegmentedControl<string>
              variant="tray"
              size="sm"
              aria-label={t('releaseNotes.versionTabsLabel')}
              value={activeEntry.release.version}
              onChange={handleVersionChange}
              options={entries.map((entry) => ({
                value: entry.release.version,
                label: entry.release.version,
              }))}
            />
          </div>
        )}

        {hasNotesBlock && (
          <div
            data-slot="update-dialog-body-shell"
            data-fade-top={fades.top ? 'true' : 'false'}
            data-fade-bottom={fades.bottom ? 'true' : 'false'}
            className="rn-body"
          >
            <div
              ref={bodyRef}
              data-slot="update-dialog-body"
              onScroll={updateFades}
              className="rn-scroll"
            >
              {shownNotes && shownVersion ? (
                <ReleaseNotesContent
                  key={shownVersion}
                  notes={shownNotes}
                  version={shownVersion}
                  english={english}
                  highlightImageUrl={activeEntry ? shownImageUrl : null}
                  onImageLoad={updateFades}
                />
              ) : (
                <ReleaseNotesSkeleton english={english} compactHeight />
              )}
            </div>
          </div>
        )}

        <div data-slot="update-dialog-restart" className="rn-restart">
          {busy && (
            <>
              <p className="rn-restart__h">
                {waiting || waitable ? t('dialog.working') : t('dialog.running')}
              </p>
              <RunningWorkList
                sessions={sessions}
                terminals={terminals}
                now={now}
                className="rn-restart__list mt-1"
              />
            </>
          )}
          <AlertDialogDescription className="rn-restart__note">
            <Glyph icon={InformationCircleIcon} size={14} className="rn-restart__icon" />
            <span>{note}</span>
          </AlertDialogDescription>
        </div>

        <footer data-slot="update-dialog-footer" className="rn-foot">
          {primaryHtmlUrl ? (
            <a
              href={primaryHtmlUrl}
              target="_blank"
              rel="noreferrer"
              title={t('releaseNotes.openExternalHint')}
              data-slot="update-dialog-github-link"
              className="rn-link"
            >
              <span>{t('releaseNotes.fullNotesOnGitHub')}</span>
              <HugeiconsIcon icon={ArrowUpRight01Icon} size={13} strokeWidth={1.8} />
            </a>
          ) : (
            <span />
          )}
          <span className="rn-foot__act">{footerActions}</span>
        </footer>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/**
 * A downloaded update, before the restart into it: the release notes of every version it brings,
 * in the same sections as the release notes dialog, the work a restart would stop, and Restart now
 * or Later.
 * With sessions working it offers to restart once they finish instead, and while that waits it can
 * stop waiting. Restart on the update card opens it; it never opens itself.
 */
export function UpdateDialog() {
  const { i18n } = useTranslation('updates')
  const dark = useDark()
  const locale = activeReleaseLocale(i18n.language)
  const highlightLang: ReleaseHighlightLang = locale === 'zh-CN' ? 'zh' : 'en'
  const highlightTheme: ReleaseHighlightTheme = dark ? 'dark' : 'light'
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
  const compactHeight = useCompactDialogHeight(shown)
  const [selectedVersion, setSelectedVersion] = useState<string | null>(null)
  const activeRelease =
    range?.releases.find((release) => release.version === selectedVersion) ??
    range?.releases[0] ??
    null
  const activeHasHighlight = useMemo(
    () =>
      activeRelease ? parseReleaseNotes(activeRelease.body, locale).highlight !== null : false,
    [activeRelease, locale],
  )
  const highlightImageUrl = useHighlightImage(
    activeRelease?.version ?? null,
    shown && activeHasHighlight && !compactHeight,
    highlightLang,
    highlightTheme,
    0,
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

  return (
    <UpdateDialogView
      open={shown}
      version={ready?.version ?? null}
      currentVersion={current}
      range={range}
      rangeLoading={rangeLoading}
      highlights={highlights}
      selectedVersion={activeRelease?.version ?? null}
      highlightImageUrl={highlightImageUrl}
      compactHeight={compactHeight}
      onSelectVersion={setSelectedVersion}
      work={work}
      waiting={waiting}
      now={now}
      defaultButton={defaultButton}
      onOpenChange={(next) => openUpdateDialog(next)}
      onRestartNow={restartNow}
      onRestartWhenIdle={restartWhenIdle}
      onStopWaiting={stopWaiting}
    />
  )
}
