import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import { ArrowUpRight01Icon } from '@hugeicons/core-free-icons'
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
  deriveUpdateDialogTiming,
  isUpdateRestartError,
  releaseUrl,
  type ReleaseHighlightLang,
  type ReleaseHighlightTheme,
  type ReleaseNotes,
  type ReleaseNotesRange,
  type UpdateDialogTimingState,
} from '@shared/updates'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Button } from '@renderer/components/ui/button'
import { DialogNote } from '@renderer/components/ui/dialog-parts'
import { Spinner } from '@renderer/components/ui/spinner'
import { useDark } from '@renderer/hooks/use-dark'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import {
  getCachedReleaseNotesRange,
  openUpdateDialog,
  releaseNotesCacheKey,
  releaseNotesRangeCacheKey,
  setCachedReleaseNotesRange,
  useUpdatesStore,
} from '@renderer/stores/updates'
import { useWebHostStore } from '@renderer/stores/web-host'
import { ReleaseNotesContent, ReleaseNotesSkeleton } from './release-notes-content'
import { ReleaseNotesRangeNote } from './release-notes-range-note'
import {
  releaseNotesViewFromItems,
  useCompactDialogHeight,
  useHighlightImage,
  useScrollFades,
  type ReleaseNotesView,
} from './release-notes-view'
import { RunningWorkList } from './running-work'
import { clearBeat, setBeatInterval } from '@renderer/lib/beat'

// 弹窗打开期间持续轮询运行中的会话与终端状态。
const WORK_POLL_MS = 2000
// 仅在无任何本地兜底摘要且跨网请求超过 120ms 时才展示轻量占位，避免瞬时闪烁。
const RANGE_SKELETON_DELAY_MS = 120

/** What a restart would stop, read again while `open`; null until the first answer. */
function useRunningWork(open: boolean): { work: RunningWork | null; refresh: () => void } {
  const [work, setWork] = useState<RunningWork | null>(null)
  const readRef = useRef<(() => void) | null>(null)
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
    readRef.current = read
    read()
    const timer = setInterval(read, WORK_POLL_MS)
    return () => {
      live = false
      readRef.current = null
      clearInterval(timer)
      // 下次打开弹窗前清空旧列表，避免残留上次快照。
      setWork(null)
    }
  }, [open])
  const refresh = useCallback(() => {
    readRef.current?.()
  }, [])
  return { work, refresh }
}

function useNow(open: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!open) return
    const tick = (): void => setNow(Date.now())
    const first = setTimeout(tick, 0)
    const timer = setBeatInterval(tick, 1000)
    return () => {
      clearTimeout(first)
      clearBeat(timer)
    }
  }, [open])
  return now
}

/** 异步拉取「当前版本 → 目标版本」跨版本区间更新日志，不阻塞重启操作且离线自动静默降级。 */
function useUpdateDialogRange(
  open: boolean,
  targetVersion: string | null,
  currentVersion: string | null,
): {
  range: ReleaseNotesRange | null
  loading: boolean
  retrying: boolean
  retry: () => void
} {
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
  const [retryingKey, setRetryingKey] = useState<string | null>(null)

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

  // What was read stays on screen while the rest is asked for again.
  const retry = () => {
    if (!normalizedTarget || !rangeKey || retryingKey === rangeKey) return
    setRetryingKey(rangeKey)
    window.kettu.updates
      .releaseNotesRange(normalizedTarget, {
        ...(normalizedFrom ? { fromVersion: normalizedFrom } : {}),
        revalidate: true,
      })
      .then((nextRange) => {
        setCachedReleaseNotesRange(nextRange, normalizedFrom)
        setFetched({ key: rangeKey, range: nextRange })
      })
      .catch((error: unknown) =>
        console.warn(`Could not read the release notes again: ${errorMessage(error)}`),
      )
      .finally(() => setRetryingKey((prev) => (prev === rangeKey ? null : prev)))
  }

  return {
    range: resolvedRange,
    loading: Boolean(open && rangeKey && !resolvedRange && skeletonKey === rangeKey),
    retrying: rangeKey !== null && retryingKey === rangeKey,
    retry,
  }
}

function warnOnFailure(call: Promise<void>, what: string): void {
  call.catch((error: unknown) => console.warn(`Could not ${what}: ${errorMessage(error)}`))
}

interface ParsedReleaseEntry {
  release: ReleaseNotes
  parsed: ParsedReleaseNotes
}

export type UpdateDialogPendingAction = 'now' | 'whenIdle' | 'stopWaiting'

export interface UpdateDialogViewProps {
  open: boolean
  version: string | null
  /** 当前运行版本，用于眉题里的「从哪个版本更新」。 */
  currentVersion?: string | null
  /** 跨版本区间聚合结果；存在时按版本分页展示，与「更新内容」弹窗同一套分段样式。 */
  range?: ReleaseNotesRange | null
  /** 区间聚合日志是否处于加载中（且超过防闪烁阈值）。 */
  rangeLoading?: boolean
  rangeRetrying?: boolean
  highlights: string[]
  /** 多版本时选中的版本；为空或不在区间内时展示最新版本。 */
  selectedVersion?: string | null
  highlightImageUrl?: string | null
  compactHeight?: boolean
  work: RunningWork | null
  waiting: boolean
  /** Host-aware timing and confirmation state derived for Desktop or Web. */
  timing?: UpdateDialogTimingState
  /** In-flight action currently awaiting host confirmation/ack. */
  pendingAction?: UpdateDialogPendingAction | null
  /** Inline error surfaced when confirming or scheduling restart fails, preserving retry controls. */
  actionError?: string | null
  now: number
  defaultButton: RefObject<HTMLButtonElement | null>
  onSelectVersion?: (version: string) => void
  /** Asks again for the versions of the range that were not read. */
  onRetryRange: () => void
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
  rangeRetrying = false,
  highlights,
  selectedVersion = null,
  highlightImageUrl = null,
  compactHeight = false,
  work,
  waiting,
  timing,
  pendingAction = null,
  actionError = null,
  now,
  defaultButton,
  onSelectVersion,
  onRetryRange,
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
  const hasWorkList = sessions.length + terminals.length > 0
  const resolvedTiming = useMemo(
    () =>
      timing ??
      deriveUpdateDialogTiming({
        isWeb: false,
        work,
        status: waiting ? { restartWhenIdle: { sessions: 1 } } : null,
        hostSupportsConfirm: true,
      }),
    [timing, work, waiting],
  )
  const busy = resolvedTiming.busy
  const waitable = resolvedTiming.waitable
  const notWaited = resolvedTiming.notWaited
  const cgroupWarning = resolvedTiming.hasCgroupKillWarning ? t('dialog.cgroupKillWarning') : ''
  const actionPending = pendingAction !== null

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

  const description =
    resolvedTiming.harnessInstalling && !hasWorkList && !notWaited
      ? t(waiting ? 'dialog.harnessWaiting' : 'dialog.harnessBusy')
      : waiting
        ? t('dialog.waiting')
        : waitable
          ? t(notWaited ? 'dialog.waitableBody' : 'dialog.waitableBodyClean')
          : busy
            ? `${t('dialog.stops')}${cgroupWarning}`
            : normalizedFrom
              ? t('dialog.readyDescFrom', { from: normalizedFrom })
              : t('dialog.readyDesc')

  const close = () => {
    if (!actionPending) onOpenChange(false)
  }
  let timingNotice: { tone: 'info' | 'warn'; text: string } | null = null
  if (resolvedTiming.waitUnavailableReason === 'host_unsupported') {
    timingNotice = { tone: 'info', text: t('dialog.waitUnsupportedNote') }
  } else if (resolvedTiming.waitUnavailableReason === 'unsaved_files') {
    timingNotice = {
      tone: 'warn',
      text: t('dialog.unsavedFilesNote', { count: Math.max(1, resolvedTiming.unsavedFiles) }),
    }
  } else if (resolvedTiming.waitUnavailableReason === 'background_terminals') {
    timingNotice = { tone: 'warn', text: t('dialog.backgroundTerminalsNote') }
  } else if (resolvedTiming.waitUnavailableReason === 'probe_incomplete') {
    timingNotice = { tone: 'warn', text: t('dialog.probeIncompleteNote') }
  } else if (resolvedTiming.waitUnavailableReason === 'other_initiator') {
    timingNotice = {
      tone: 'warn',
      text: resolvedTiming.otherInitiatorName
        ? t('dialog.otherInitiatorNoteNamed', { device: resolvedTiming.otherInitiatorName })
        : t('dialog.otherInitiatorNote'),
    }
  }

  let footerActions: ReactNode
  if (waiting) {
    footerActions = (
      <>
        <Button
          variant="outline"
          size="md"
          className="sm:mr-auto"
          disabled={actionPending}
          onClick={onRestartNow}
        >
          {pendingAction === 'now' && <Spinner />}
          {t('dialog.restart')}
        </Button>
        <Button variant="outline" size="md" disabled={actionPending} onClick={onStopWaiting}>
          {pendingAction === 'stopWaiting' && <Spinner />}
          {t('dialog.stopWaiting')}
        </Button>
        <Button ref={defaultButton} size="md" disabled={actionPending} onClick={close}>
          {t('dialog.keepWaiting')}
        </Button>
      </>
    )
  } else if (waitable) {
    footerActions = (
      <>
        <Button
          variant="outline"
          size="md"
          className="sm:mr-auto"
          disabled={actionPending}
          onClick={onRestartNow}
        >
          {pendingAction === 'now' && <Spinner />}
          {t('dialog.restart')}
        </Button>
        <Button variant="outline" size="md" disabled={actionPending} onClick={close}>
          {t('dialog.later')}
        </Button>
        <Button ref={defaultButton} size="md" disabled={actionPending} onClick={onRestartWhenIdle}>
          {pendingAction === 'whenIdle' && <Spinner />}
          {t(resolvedTiming.harnessInstalling ? 'fleet.restartWhenIdle' : 'dialog.restartWhenIdle')}
        </Button>
      </>
    )
  } else {
    footerActions = (
      <>
        <Button variant="outline" size="md" disabled={actionPending} onClick={close}>
          {t('dialog.later')}
        </Button>
        <Button ref={defaultButton} size="md" disabled={actionPending} onClick={onRestartNow}>
          {pendingAction === 'now' && <Spinner />}
          {resolvedTiming.waitUnavailableReason !== null
            ? t('dialog.restart')
            : t('dialog.restartSimple')}
        </Button>
      </>
    )
  }

  return (
    <AlertDialog
      protected
      surface="update"
      open={open}
      onOpenChange={(next) => {
        if (!next && actionPending) return
        onOpenChange(next)
      }}
    >
      <AlertDialogContent
        size="wide"
        initialFocus={defaultButton}
        data-slot="update-dialog"
        className="rn-dlg rn-dlg--update"
      >
        <AlertDialogHeader data-slot="update-dialog-header">
          <AlertDialogTitle>{t('dialog.title', { version: version ?? '' })}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>

        {hasWorkList && (
          <RunningWorkList
            sessions={sessions}
            terminals={terminals}
            now={now}
            className="rn-restart__list"
          />
        )}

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

        {range && (
          <ReleaseNotesRangeNote range={range} retrying={rangeRetrying} onRetry={onRetryRange} />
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
              {primaryHtmlUrl && (
                <div className="mt-3">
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
                </div>
              )}
            </div>
          </div>
        )}

        {timingNotice && (
          <DialogNote tone={timingNotice.tone} data-slot="update-dialog-timing-note">
            {timingNotice.text}
          </DialogNote>
        )}

        {busy && (
          <DialogNote tone="info" data-slot="update-dialog-restart">
            {resolvedTiming.harnessInstalling && (hasWorkList || notWaited)
              ? t('dialog.harnessBusy')
              : t('dialog.note')}
          </DialogNote>
        )}

        {actionError && (
          <DialogNote tone="danger" data-slot="update-dialog-error">
            {actionError}
          </DialogNote>
        )}

        <AlertDialogFooter data-slot="update-dialog-footer">{footerActions}</AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/**
 * A downloaded update, before the restart into it: the release notes of every version it brings,
 * in the same sections as the release notes dialog, the work a restart would stop, and Restart now
 * or Later.
 * With sessions working it offers to restart once they finish instead, and while that waits it can
 * stop waiting. Restart on the update card opens it; it never opens itself. Restart in the release
 * notes opens it only for work that would stop, without the notes.
 */
export function UpdateDialog() {
  const { t, i18n } = useTranslation('updates')
  const dark = useDark()
  const locale = activeReleaseLocale(i18n.language)
  const highlightLang: ReleaseHighlightLang = locale === 'zh-CN' ? 'zh' : 'en'
  const highlightTheme: ReleaseHighlightTheme = dark ? 'dark' : 'light'
  const defaultButton = useRef<HTMLButtonElement>(null)
  const open = useUpdatesStore((s) => s.dialogOpen)
  const status = useUpdatesStore((s) => s.status)
  const current = status?.current ?? null
  const state = status?.state ?? null
  const ready = state?.kind === 'ready' ? state : null
  const shown = open && !!ready
  const afterNotes = useUpdatesStore((s) => s.dialogAfterNotes)
  const webHostInfo = useWebHostStore((s) => (isWeb ? s.info : null))
  const selfDeviceId = useWebHostStore((s) => (isWeb ? (s.host?.device.id ?? null) : null))
  const hostSupportsConfirm = isWeb
    ? webHostInfo
      ? webHostInfo.remoteUpdateFlow === true
      : null
    : true
  const { work, refresh: refreshWork } = useRunningWork(shown)
  const now = useNow(shown)
  const timing = useMemo(
    () =>
      deriveUpdateDialogTiming({
        isWeb,
        work,
        status,
        hostSupportsConfirm,
        selfDeviceId,
      }),
    [work, status, hostSupportsConfirm, selfDeviceId],
  )
  const waiting = timing.waiting
  const {
    range,
    loading: rangeLoading,
    retrying: rangeRetrying,
    retry: retryRange,
  } = useUpdateDialogRange(shown && !afterNotes, ready?.version ?? null, current)
  const compactHeight = useCompactDialogHeight(shown)
  const [selectedVersion, setSelectedVersion] = useState<string | null>(null)
  const [pendingAction, setPendingAction] = useState<UpdateDialogPendingAction | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const shownRef = useRef(shown)
  useEffect(() => {
    shownRef.current = shown
    if (!shown) return
    return () => {
      setPendingAction(null)
      setActionError(null)
    }
  }, [shown])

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
  const highlights = afterNotes
    ? []
    : ((i18n.language.startsWith('zh') ? notes?.['zh-CN'] : undefined) ?? notes?.en ?? [])

  const formatActionError = (error: unknown): string => {
    if (isUpdateRestartError(error)) {
      switch (error.code) {
        case 'when_idle_unsupported':
          return t('dialog.errorWhenIdleUnsupported')
        case 'when_idle_disallowed':
          return t('dialog.errorWhenIdleDisallowed')
        case 'unsaved_files_confirmation_required':
          return t('dialog.errorUnsavedFiles')
        case 'confirmation_other_initiator':
          return t('dialog.errorOtherInitiator')
        case 'confirmation_timeout':
          return t('dialog.errorConfirmationTimeout')
        case 'confirmation_not_applied':
          return t('dialog.errorConfirmationNotApplied')
        case 'restart_failed':
          return error.message || t('dialog.errorConfirmationNotApplied')
        case 'confirmation_required':
          return error.message
      }
    }
    return errorMessage(error)
  }

  const runAction = async (
    kind: UpdateDialogPendingAction,
    what: string,
    call: () => Promise<void>,
  ): Promise<void> => {
    if (pendingAction !== null) return
    setActionError(null)
    if (afterNotes?.error) useUpdatesStore.setState({ dialogAfterNotes: { error: null } })
    setPendingAction(kind)
    try {
      await call()
      if (shownRef.current) openUpdateDialog(false)
    } catch (error: unknown) {
      if (!shownRef.current) return
      if (isUpdateRestartError(error, 'confirmation_required')) {
        refreshWork()
        return
      }
      if (
        isUpdateRestartError(error, 'when_idle_disallowed') ||
        isUpdateRestartError(error, 'unsaved_files_confirmation_required')
      ) {
        refreshWork()
      }
      console.warn(`Could not ${what}: ${errorMessage(error)}`)
      setActionError(formatActionError(error))
    } finally {
      if (shownRef.current) setPendingAction(null)
    }
  }

  const restartNow = () => {
    // The work shown was confirmed here; with none shown, main or host still asks if work started.
    const updates = window.kettu.updates
    void runAction('now', 'restart to update', () =>
      timing.useConfirmedRestart ? updates.restartConfirmed() : updates.restart(),
    )
  }
  const restartWhenIdle = () => {
    void runAction('whenIdle', 'wait to restart to update', () =>
      window.kettu.updates.restartWhenIdle(),
    )
  }
  const stopWaiting = () => {
    void runAction('stopWaiting', 'stop waiting to restart', () =>
      window.kettu.updates.cancelRestartWhenIdle(),
    )
  }
  const handleOpenChange = (next: boolean) => {
    if (!next && pendingAction !== null) return
    if (!next && isWeb && timing.ownsConfirmation) {
      warnOnFailure(window.kettu.updates.cancel(), 'cancel pending update confirmation')
    }
    openUpdateDialog(next)
  }

  // Work that started meanwhile is no failure: the dialog lists it and asks.
  const notesError =
    afterNotes?.error && !isUpdateRestartError(afterNotes.error, 'confirmation_required')
      ? formatActionError(afterNotes.error)
      : null

  return (
    <UpdateDialogView
      open={shown}
      version={ready?.version ?? null}
      currentVersion={current}
      range={afterNotes ? null : range}
      rangeLoading={rangeLoading}
      rangeRetrying={rangeRetrying}
      highlights={highlights}
      selectedVersion={activeRelease?.version ?? null}
      highlightImageUrl={highlightImageUrl}
      compactHeight={compactHeight}
      onSelectVersion={setSelectedVersion}
      onRetryRange={retryRange}
      work={work}
      waiting={waiting}
      timing={timing}
      pendingAction={pendingAction}
      actionError={actionError ?? notesError}
      now={now}
      defaultButton={defaultButton}
      onOpenChange={handleOpenChange}
      onRestartNow={restartNow}
      onRestartWhenIdle={restartWhenIdle}
      onStopWaiting={stopWaiting}
    />
  )
}
