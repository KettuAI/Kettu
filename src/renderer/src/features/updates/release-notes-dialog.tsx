import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowUpRight01Icon, WifiDisconnected01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { Locale } from '@shared/locale'
import {
  activeReleaseLocale,
  formatReleaseEyebrowDate,
  parseReleaseNotes,
  type ParsedReleaseNotes,
  type ReleaseNotesFilter,
} from '@shared/release-notes-parser'
import {
  compareReleaseVersions,
  releaseUrl,
  resolveReleaseNotesErrorBodyKind,
  type ReleaseHighlightLang,
  type ReleaseHighlightTheme,
  type ReleaseNotes,
  type ReleaseNotesRange,
} from '@shared/updates'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Button, buttonVariants } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Spinner } from '@renderer/components/ui/spinner'
import { cn } from '@renderer/lib/utils'
import { useDark } from '@renderer/hooks/use-dark'
import { errorMessage } from '@renderer/lib/host'
import {
  closeReleaseNotes,
  consumeReleaseNotesRangeRevalidate,
  deleteCachedReleaseHighlights,
  deleteCachedReleaseNotesRange,
  getCachedReleaseNotes,
  getCachedReleaseNotesRange,
  releaseNotesCacheKey,
  restartFromReleaseNotes,
  setCachedReleaseNotesRange,
  useUpdatesStore,
  type ReleaseNotesContext,
  type ReleaseNotesTarget,
} from '@renderer/stores/updates'
import { ReleaseNotesContent, ReleaseNotesSkeleton } from './release-notes-content'
import { ReleaseNotesRangeNote } from './release-notes-range-note'
import {
  buildEyebrow,
  useCompactDialogHeight,
  useHighlightImage,
  useScrollFades,
} from './release-notes-view'

const SKELETON_DELAY_MS = 120

export type { ReleaseNotesFilter }

export type ReleaseNotesLoadState =
  | { status: 'loading'; showSkeleton: boolean }
  | { status: 'error'; message: string }
  | { status: 'loaded'; range: ReleaseNotesRange }

interface ParsedReleaseEntry {
  release: ReleaseNotes
  parsed: ParsedReleaseNotes
}

export interface ReleaseNotesDialogViewProps {
  open: boolean
  version: string
  fromVersion?: string | null
  currentVersion?: string | null
  context: ReleaseNotesContext
  canRestart: boolean
  overDialog?: boolean
  loadState: ReleaseNotesLoadState
  selectedVersion: string
  highlightImageUrl: string | null
  compactHeight: boolean
  onSelectVersion: (version: string) => void
  onOpenChange: (open: boolean) => void
  onRetry: () => void
  onRestartToUpdate: () => void
  /** The press on Restart is being carried out. */
  restarting?: boolean
}

export function ReleaseNotesDialogView({
  open,
  version,
  fromVersion,
  currentVersion = null,
  context,
  canRestart,
  overDialog = false,
  loadState,
  selectedVersion,
  highlightImageUrl,
  compactHeight,
  onSelectVersion,
  onOpenChange,
  onRetry,
  onRestartToUpdate,
  restarting = false,
}: ReleaseNotesDialogViewProps) {
  const { t, i18n } = useTranslation('updates')
  const locale: Locale = activeReleaseLocale(i18n.language)
  const english = locale === 'en'
  const externalHint = t('releaseNotes.openExternalHint')

  const normalizedVersion = releaseNotesCacheKey(version)
  const normalizedFrom = useMemo(() => {
    if (!fromVersion) return null
    const key = releaseNotesCacheKey(fromVersion)
    return compareReleaseVersions(key, normalizedVersion) < 0 ? key : null
  }, [fromVersion, normalizedVersion])

  const entries: ParsedReleaseEntry[] = useMemo(() => {
    if (loadState.status !== 'loaded') return []
    return loadState.range.releases.map((release) => ({
      release,
      parsed: parseReleaseNotes(release.body, locale),
    }))
  }, [loadState, locale])

  const activeEntry = useMemo(() => {
    if (entries.length === 0) return null
    return entries.find((entry) => entry.release.version === selectedVersion) ?? entries[0]!
  }, [entries, selectedVersion])

  const activeVersion = activeEntry?.release.version ?? normalizedVersion
  const activeDateLabel = useMemo(
    () => formatReleaseEyebrowDate(activeEntry?.release.publishedAt ?? null, locale),
    [activeEntry, locale],
  )
  const isMultiRelease = entries.length > 1
  const primaryHtmlUrl = activeEntry?.release.htmlUrl ?? releaseUrl(activeVersion)

  const eyebrow = buildEyebrow({
    t,
    context,
    canRestart,
    version: normalizedVersion,
    normalizedFrom,
    currentVersion,
    releaseCount: entries.length,
    dateLabel: activeDateLabel,
  })
  const errorBodyKind = resolveReleaseNotesErrorBodyKind({
    context,
    canRestart,
    version: normalizedVersion,
    fromVersion: normalizedFrom,
    currentVersion,
  })

  const shownImageUrl = compactHeight ? null : highlightImageUrl

  const popupRef = useRef<HTMLDivElement>(null)
  const fadeWatch = useMemo(
    () => [loadState, activeVersion, shownImageUrl] as const,
    [loadState, activeVersion, shownImageUrl],
  )
  const { bodyRef, fades, updateFades } = useScrollFades(open, fadeWatch)

  const handleVersionChange = (next: string) => {
    onSelectVersion(next)
    const el = bodyRef.current
    if (el) {
      el.scrollTop = 0
      requestAnimationFrame(updateFades)
    }
  }

  const closeDialog = () => onOpenChange(false)
  const isPendingRestart = loadState.status !== 'error' && context === 'pending' && canRestart
  const isUpdated = loadState.status !== 'error' && context === 'updated'
  const showX = !isPendingRestart && !isUpdated

  let footerActions: ReactNode = null
  if (isPendingRestart) {
    footerActions = (
      <>
        <Button variant="outline" size="md" onClick={closeDialog}>
          {t('releaseNotes.later')}
        </Button>
        <Button size="md" disabled={restarting} onClick={onRestartToUpdate}>
          {restarting && <Spinner />}
          {t('releaseNotes.restartToUpdate')}
        </Button>
      </>
    )
  } else if (isUpdated) {
    footerActions = (
      <Button size="md" onClick={closeDialog}>
        {t('releaseNotes.gotIt')}
      </Button>
    )
  }

  const protection = isPendingRestart
    ? ({ protected: true, surface: 'update' } as const)
    : ({ protected: false } as const)

  return (
    <Dialog {...protection} open={open} onOpenChange={onOpenChange}>
      <DialogContent
        ref={popupRef}
        initialFocus={popupRef}
        size="wide"
        showCloseButton={showX}
        forceOverlay={overDialog}
        data-slot="release-notes-dialog"
        className="rn-dlg"
      >
        <DialogHeader data-slot="release-notes-header">
          <DialogTitle>{t('releaseNotes.title', { version: activeVersion })}</DialogTitle>
          {eyebrow && (
            <DialogDescription data-slot="release-notes-eyebrow">{eyebrow}</DialogDescription>
          )}
        </DialogHeader>

        {isMultiRelease && (
          <div data-slot="release-notes-version-tabs" className="rn-seg">
            <SegmentedControl<string>
              variant="tray"
              size="sm"
              aria-label={t('releaseNotes.versionTabsLabel')}
              value={activeVersion}
              onChange={handleVersionChange}
              options={entries.map((entry) => ({
                value: entry.release.version,
                label: entry.release.version,
              }))}
            />
          </div>
        )}

        {loadState.status === 'loaded' && (
          <ReleaseNotesRangeNote range={loadState.range} onRetry={onRetry} />
        )}

        <div
          data-slot="release-notes-body-shell"
          data-fade-top={fades.top ? 'true' : 'false'}
          data-fade-bottom={fades.bottom ? 'true' : 'false'}
          className="rn-body"
        >
          <div
            ref={bodyRef}
            data-slot="release-notes-body"
            onScroll={updateFades}
            className="rn-scroll"
          >
            {loadState.status === 'loading' &&
              (loadState.showSkeleton ? (
                <ReleaseNotesSkeleton english={english} compactHeight={compactHeight} />
              ) : (
                <div className="min-h-40" />
              ))}

            {loadState.status === 'error' && (
              <div
                data-slot="release-notes-error"
                className="k-alert rn-err"
                data-tone="red"
                role="alert"
              >
                <HugeiconsIcon icon={WifiDisconnected01Icon} size={16} strokeWidth={1.8} />
                <span className="k-alert__body">
                  <b>{t('releaseNotes.errorLoadTitle', { version: normalizedVersion })}</b>
                  <small>
                    {errorBodyKind === 'pending'
                      ? t('releaseNotes.errorLoadBodyPending')
                      : errorBodyKind === 'available'
                        ? t('releaseNotes.errorLoadBodyAvailable')
                        : t('releaseNotes.errorLoadBody')}
                  </small>
                </span>
                <span className="rn-err__act">
                  <Button variant="outline" size="md" onClick={onRetry}>
                    {t('releaseNotes.retry')}
                  </Button>
                  <Button
                    variant="ghost"
                    size="md"
                    title={externalHint}
                    onClick={() => window.open(primaryHtmlUrl, '_blank', 'noreferrer')}
                  >
                    {t('releaseNotes.viewInBrowser')}
                    <HugeiconsIcon icon={ArrowUpRight01Icon} size={13} strokeWidth={1.8} />
                  </Button>
                </span>
              </div>
            )}

            {loadState.status === 'loaded' && activeEntry && (
              <div data-slot="release-notes-content">
                <ReleaseNotesContent
                  key={activeEntry.release.version}
                  notes={activeEntry.parsed}
                  version={activeEntry.release.version}
                  english={english}
                  highlightImageUrl={shownImageUrl}
                  onImageLoad={updateFades}
                />
              </div>
            )}
          </div>
        </div>

        <DialogFooter data-slot="release-notes-footer">
          <a
            href={primaryHtmlUrl}
            target="_blank"
            rel="noreferrer"
            title={externalHint}
            data-slot="release-notes-github-link"
            className={cn(
              buttonVariants({ variant: 'outline', size: 'md' }),
              footerActions && 'sm:mr-auto',
            )}
          >
            {t('releaseNotes.fullNotesOnGitHub')}
          </a>
          {footerActions}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function initialCachedRange(
  toVersion: string,
  fromVersion: string | null,
): ReleaseNotesRange | undefined {
  const cachedRange = getCachedReleaseNotesRange(toVersion, fromVersion)
  if (cachedRange) return cachedRange
  if (!fromVersion) {
    const cachedSingle = getCachedReleaseNotes(toVersion)
    if (cachedSingle) {
      return {
        fromVersion: null,
        toVersion,
        releases: [cachedSingle],
      }
    }
  }
  return undefined
}

function ReleaseNotesDialogSession({ target }: { target: ReleaseNotesTarget }) {
  const { i18n } = useTranslation('updates')
  const dark = useDark()
  const locale = activeReleaseLocale(i18n.language)
  const highlightLang: ReleaseHighlightLang = locale === 'zh-CN' ? 'zh' : 'en'
  const highlightTheme: ReleaseHighlightTheme = dark ? 'dark' : 'light'

  const readyVersion = useUpdatesStore((s) =>
    s.status?.state.kind === 'ready' ? s.status.state.version : null,
  )
  const currentVersion = useUpdatesStore((s) => s.status?.current ?? null)
  const normalized = releaseNotesCacheKey(target.version)
  const normalizedFrom = useMemo(() => {
    if (!target.fromVersion) return null
    const key = releaseNotesCacheKey(target.fromVersion)
    return compareReleaseVersions(key, normalized) < 0 ? key : null
  }, [target.fromVersion, normalized])

  const [attempt, setAttempt] = useState(0)
  const [restarting, setRestarting] = useState(false)
  const [selectedVersion, setSelectedVersion] = useState(normalized)
  const compactHeight = useCompactDialogHeight(true)

  const [loadState, setLoadState] = useState<ReleaseNotesLoadState>(() => {
    const cached = initialCachedRange(normalized, normalizedFrom)
    return cached ? { status: 'loaded', range: cached } : { status: 'loading', showSkeleton: false }
  })

  useEffect(() => {
    if (attempt === 0) {
      const cached = initialCachedRange(normalized, normalizedFrom)
      if (cached) return
    }

    let cancelled = false
    const skeletonTimer = setTimeout(() => {
      if (!cancelled) {
        setLoadState((prev) =>
          prev.status === 'loading' ? { status: 'loading', showSkeleton: true } : prev,
        )
      }
    }, SKELETON_DELAY_MS)

    const revalidate = attempt > 0 || consumeReleaseNotesRangeRevalidate(normalized, normalizedFrom)
    const request = window.kettu.updates.releaseNotesRange(normalized, {
      ...(normalizedFrom ? { fromVersion: normalizedFrom } : {}),
      ...(revalidate ? { revalidate: true } : {}),
    })

    request
      .then((range) => {
        if (cancelled) return
        clearTimeout(skeletonTimer)
        setCachedReleaseNotesRange(range, normalizedFrom)
        setLoadState({ status: 'loaded', range })
        if (range.releases.length > 0) {
          setSelectedVersion((prev) =>
            range.releases.some((item) => item.version === prev)
              ? prev
              : range.releases[0]!.version,
          )
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return
        clearTimeout(skeletonTimer)
        setLoadState({ status: 'error', message: errorMessage(error) })
      })

    return () => {
      cancelled = true
      clearTimeout(skeletonTimer)
    }
  }, [normalized, normalizedFrom, attempt])

  const activeRelease = useMemo(() => {
    if (loadState.status !== 'loaded') return null
    return (
      loadState.range.releases.find((item) => item.version === selectedVersion) ??
      loadState.range.releases[0] ??
      null
    )
  }, [loadState, selectedVersion])

  const activeHasHighlight = useMemo(() => {
    if (!activeRelease) return false
    return parseReleaseNotes(activeRelease.body, locale).highlight !== null
  }, [activeRelease, locale])

  const highlightImageUrl = useHighlightImage(
    activeRelease?.version ?? null,
    activeHasHighlight && !compactHeight,
    highlightLang,
    highlightTheme,
    attempt,
  )

  const handleRetry = () => {
    deleteCachedReleaseNotesRange(normalized, normalizedFrom)
    deleteCachedReleaseHighlights(normalized)
    setLoadState({ status: 'loading', showSkeleton: false })
    setAttempt((n) => n + 1)
  }

  const handleRestartToUpdate = () => {
    if (restarting) return
    setRestarting(true)
    void restartFromReleaseNotes().finally(() => setRestarting(false))
  }

  const canRestart = readyVersion !== null && releaseNotesCacheKey(readyVersion) === normalized

  return (
    <ReleaseNotesDialogView
      open
      version={normalized}
      fromVersion={normalizedFrom}
      currentVersion={currentVersion}
      context={target.context}
      canRestart={canRestart}
      overDialog={target.overDialog}
      loadState={loadState}
      selectedVersion={activeRelease?.version ?? selectedVersion}
      highlightImageUrl={highlightImageUrl}
      compactHeight={compactHeight}
      onSelectVersion={setSelectedVersion}
      onOpenChange={(next) => {
        if (!next) closeReleaseNotes()
      }}
      onRetry={handleRetry}
      onRestartToUpdate={handleRestartToUpdate}
      restarting={restarting}
    />
  )
}

/** Global in-app Release Notes modal mounted beside `UpdateDialog`. */
export function ReleaseNotesDialog() {
  const target = useUpdatesStore((s) => s.releaseNotesTarget)
  if (!target) return null
  return (
    <ReleaseNotesDialogSession
      key={`${releaseNotesCacheKey(target.version)}:${target.context}:${target.fromVersion ?? ''}`}
      target={target}
    />
  )
}
