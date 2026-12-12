import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowUpRight01Icon,
  Cancel01Icon,
  Copy01Icon,
  Tick02Icon,
  WifiDisconnected01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  compareReleaseVersions,
  releaseCompareUrl,
  releaseUrl,
  type ReleaseNotesRange,
} from '@shared/updates'
import { BrandIcon } from '@renderer/components/brand'
import { Button } from '@renderer/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogTitle } from '@renderer/components/ui/dialog'
import { errorMessage } from '@renderer/lib/host'
import {
  activeReleaseLocale,
  countReleaseCategories,
  DEFAULT_EXPANDED_RELEASE_COUNT,
  defaultExpandedVersions,
  formatReleasePublishedDate,
  parseReleaseNotes,
  type ReleaseNotesFilter,
} from '@renderer/lib/release-notes-parser'
import { cn } from '@renderer/lib/utils'
import {
  closeReleaseNotes,
  consumeReleaseNotesRangeRevalidate,
  deleteCachedReleaseNotesRange,
  getCachedReleaseNotes,
  getCachedReleaseNotesRange,
  openUpdateDialog,
  releaseNotesCacheKey,
  setCachedReleaseNotesRange,
  useUpdatesStore,
  type ReleaseNotesContext,
  type ReleaseNotesTarget,
} from '@renderer/stores/updates'
import { ReleaseRangeTimeline, type ReleaseVersionEntry } from './release-notes-timeline'

// 延迟显示骨架屏，命中缓存时同步无闪烁呈现。
const SKELETON_DELAY_MS = 120
const COPIED_RESET_MS = 1400
const SCROLL_FADE_THRESHOLD_PX = 4

export type { ReleaseNotesFilter }

export type ReleaseNotesLoadState =
  | { status: 'loading'; showSkeleton: boolean }
  | { status: 'error'; message: string }
  | { status: 'loaded'; range: ReleaseNotesRange }

function LoadingSkeleton() {
  return (
    <div data-slot="release-notes-skeleton" aria-busy="true" className="select-none">
      {[0, 1].map((card) => (
        <div
          key={card}
          className="mb-2.5 flex flex-col gap-2.5 rounded-[11px] bg-subtle px-3.5 py-3 motion-safe:animate-pulse"
        >
          <div className="flex items-center justify-between gap-3">
            <div className={cn('h-3.25 rounded-md bg-hover', card === 0 ? 'w-28' : 'w-24')} />
            <div className="h-3 w-12 rounded-md bg-hover" />
          </div>
          <div className="flex flex-col gap-2">
            <div className={cn('h-3 rounded-md bg-hover', card === 0 ? 'w-[92%]' : 'w-[86%]')} />
            <div className={cn('h-3 rounded-md bg-hover', card === 0 ? 'w-[78%]' : 'w-[70%]')} />
          </div>
        </div>
      ))}
    </div>
  )
}

export interface ReleaseNotesDialogViewProps {
  open: boolean
  version: string
  fromVersion?: string | null
  context: ReleaseNotesContext
  /** 当前宿主确实已下载 `version` 并准备好重启安装时为 true。 */
  canRestart: boolean
  overDialog?: boolean
  loadState: ReleaseNotesLoadState
  filter: ReleaseNotesFilter
  copied: boolean
  onFilterChange: (next: ReleaseNotesFilter) => void
  onOpenChange: (open: boolean) => void
  onRetry: () => void
  onCopyVersion: () => void
  onRestartToUpdate: () => void
}

/**
 * 克制中性风格的应用内更新日志弹窗：
 * - 跨版本升级时以「当前版本 → 目标版本」倒序聚合区间内各版本；
 * - 统一采用「新增 / 改进 / 修复」精简标签分层摘要，默认展开最新 1~2 版，其余折叠可展开；
 * - 每版独立提供跳转 GitHub Release 的完整详情外链。
 */
export function ReleaseNotesDialogView({
  open,
  version,
  fromVersion,
  context,
  canRestart,
  overDialog = false,
  loadState,
  filter,
  copied,
  onFilterChange,
  onOpenChange,
  onRetry,
  onCopyVersion,
  onRestartToUpdate,
}: ReleaseNotesDialogViewProps) {
  const { t, i18n } = useTranslation('updates')
  const locale = activeReleaseLocale(i18n.language)
  const externalHint = t('releaseNotes.openExternalHint')

  const normalizedVersion = releaseNotesCacheKey(version)
  const normalizedFrom = useMemo(() => {
    if (!fromVersion) return null
    const key = releaseNotesCacheKey(fromVersion)
    return compareReleaseVersions(key, normalizedVersion) < 0 ? key : null
  }, [fromVersion, normalizedVersion])

  const entries: ReleaseVersionEntry[] = useMemo(() => {
    if (loadState.status !== 'loaded') return []
    return loadState.range.releases.map((release) => ({
      release,
      parsed: parseReleaseNotes(release.body, locale),
    }))
  }, [loadState, locale])

  const counts = useMemo(
    () => countReleaseCategories(entries.map((entry) => entry.parsed)),
    [entries],
  )

  const nonZeroCategoryCount =
    (counts.added > 0 ? 1 : 0) + (counts.improved > 0 ? 1 : 0) + (counts.fixed > 0 ? 1 : 0)
  const showFilters = loadState.status === 'loaded' && nonZeroCategoryCount >= 2

  // 若当前选中的筛选分类在本次数据中数量为 0，自动回落为「全部」。
  const effectiveFilter: ReleaseNotesFilter =
    filter === 'added' && counts.added === 0
      ? 'all'
      : filter === 'improved' && counts.improved === 0
        ? 'all'
        : filter === 'fixed' && counts.fixed === 0
          ? 'all'
          : filter

  // 记录用户手动切换过的版本展开状态，其余版本按默认规则展开最新 2 版。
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
      setToggledVersions((prev) => {
        const currentlyExpanded = expandedVersions.has(targetVersion)
        return { ...prev, [targetVersion]: !currentlyExpanded }
      })
    },
    [expandedVersions],
  )

  const loadedRange = loadState.status === 'loaded' ? loadState.range : null
  const isMultiRelease = entries.length > 1
  const singleEntry = entries.length === 1 ? entries[0]! : null
  const primaryHtmlUrl =
    isMultiRelease && normalizedFrom
      ? releaseCompareUrl(normalizedFrom, normalizedVersion)
      : (singleEntry?.release.htmlUrl ?? releaseUrl(normalizedVersion))

  const showPendingActions = context === 'pending' && canRestart && loadState.status === 'loaded'

  // 滚动时顶部与底部柔光渐隐边。
  const bodyRef = useRef<HTMLDivElement>(null)
  const [fades, setFades] = useState({ top: false, bottom: false })

  const updateFades = useCallback(() => {
    const el = bodyRef.current
    if (!el) return
    const top = el.scrollTop > SCROLL_FADE_THRESHOLD_PX
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight > SCROLL_FADE_THRESHOLD_PX
    setFades((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }))
  }, [])

  useEffect(() => {
    if (!open) return
    const el = bodyRef.current
    if (!el) return
    const frame = requestAnimationFrame(updateFades)
    if (typeof ResizeObserver === 'undefined') {
      return () => cancelAnimationFrame(frame)
    }
    const observer = new ResizeObserver(updateFades)
    observer.observe(el)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [open, loadState, effectiveFilter, expandedVersions, updateFades])

  const handleFilterClick = (next: ReleaseNotesFilter) => {
    onFilterChange(next)
    const el = bodyRef.current
    if (el) {
      el.scrollTop = 0
      requestAnimationFrame(updateFades)
    }
  }

  // 顶部版本范围胶囊。
  let versionPill: ReactNode
  if (context === 'pending' && canRestart) {
    versionPill = (
      <span
        data-slot="release-notes-version-pill"
        className="inline-flex h-5.25 items-center gap-1.25 rounded-md bg-(--shell-accent-soft) px-2 font-mono text-[11.5px] leading-none font-medium text-(--control-on) shadow-[inset_0_0_0_var(--hairline)_color-mix(in_srgb,var(--control-on)_24%,transparent)]"
      >
        <span aria-hidden="true" className="size-[5.5px] rounded-full bg-(--control-on)" />
        <span>
          {normalizedFrom ? `${normalizedFrom} → ${normalizedVersion}` : `v${normalizedVersion}`}
        </span>
      </span>
    )
  } else if (normalizedFrom) {
    versionPill = (
      <span
        data-slot="release-notes-version-pill"
        className="inline-flex h-5.25 items-center gap-1 rounded-md bg-subtle px-2 font-mono text-[11.5px] leading-none font-medium text-tertiary shadow-[inset_0_0_0_var(--hairline)_var(--border-subtle)]"
      >
        <span>{normalizedFrom} →</span>
        <strong className="font-semibold text-(--shell-ink)">{normalizedVersion}</strong>
      </span>
    )
  } else if (context === 'about') {
    versionPill = (
      <span
        data-slot="release-notes-version-pill"
        className="inline-flex h-5.25 items-center rounded-md bg-subtle px-2 text-[11.5px] leading-none font-medium text-(--shell-ink) shadow-[inset_0_0_0_var(--hairline)_var(--border-subtle)]"
      >
        {t('releaseNotes.installedBadge')}
      </span>
    )
  } else {
    versionPill = (
      <span
        data-slot="release-notes-version-pill"
        className="inline-flex h-5.25 items-center rounded-md bg-subtle px-2 font-mono text-[11.5px] leading-none font-semibold text-(--shell-ink) shadow-[inset_0_0_0_var(--hairline)_var(--border-subtle)]"
      >
        v{normalizedVersion}
      </span>
    )
  }

  // 顶部副标题元信息汇总。
  const metaParts: string[] = []
  if (loadState.status === 'loading') {
    metaParts.push(
      normalizedFrom
        ? t('releaseNotes.loadingRangeMeta', {
            from: normalizedFrom,
            version: normalizedVersion,
          })
        : t('releaseNotes.loadingMeta', { version: normalizedVersion }),
    )
  } else if (loadState.status === 'error') {
    metaParts.push(t('releaseNotes.errorMeta', { version: normalizedVersion }))
  } else {
    if (context === 'pending' && canRestart) {
      metaParts.push(t('releaseNotes.readyMeta'))
    }
    if (isMultiRelease) {
      metaParts.push(t('releaseNotes.releaseCount', { count: entries.length }))
    } else if (!(context === 'pending' && canRestart) && singleEntry) {
      const formattedDate = formatReleasePublishedDate(singleEntry.release.publishedAt, locale)
      if (formattedDate) metaParts.push(t('releaseNotes.publishedOn', { date: formattedDate }))
    }
    if (counts.added > 0) {
      metaParts.push(t('releaseNotes.addedCount', { count: counts.added }))
    }
    if (counts.improved > 0) {
      metaParts.push(t('releaseNotes.improvedCount', { count: counts.improved }))
    }
    if (counts.fixed > 0) {
      metaParts.push(t('releaseNotes.fixCount', { count: counts.fixed }))
    }
  }

  const filterTabs: Array<{ id: ReleaseNotesFilter; label: string; count: number }> = [
    { id: 'all', label: t('releaseNotes.filters.all'), count: counts.all },
    ...(counts.added > 0
      ? [{ id: 'added' as const, label: t('releaseNotes.filters.added'), count: counts.added }]
      : []),
    ...(counts.improved > 0
      ? [
          {
            id: 'improved' as const,
            label: t('releaseNotes.filters.improved'),
            count: counts.improved,
          },
        ]
      : []),
    ...(counts.fixed > 0
      ? [{ id: 'fixed' as const, label: t('releaseNotes.filters.fixed'), count: counts.fixed }]
      : []),
  ]

  const primaryButtonClass =
    'h-7.5 rounded-lg bg-(--shell-button) px-3.25 text-[12.5px] font-medium text-(--shell-on-ink) shadow-none hover:bg-(--shell-button-hover)'
  const outlineButtonClass = 'h-7.5 rounded-lg px-3.25 text-[12.5px] font-medium'

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        forceOverlay={overDialog}
        data-slot="release-notes-dialog"
        className="flex max-h-[min(82svh,680px)] w-[600px] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden rounded-2xl bg-surface p-0 text-primary shadow-(--shell-dialog-shadow) select-text sm:max-w-[600px]"
      >
        {/* 固定头部 */}
        <header
          data-slot="release-notes-header"
          className={cn(
            'shrink-0 border-b-[0.5px] border-subtle bg-surface px-5.5 pt-5',
            showFilters ? 'pb-3.5' : 'pb-4',
          )}
        >
          <div className="flex items-center gap-3.25">
            <BrandIcon size={42} className="drop-shadow-xs" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <DialogTitle className="m-0 font-display text-[17px] leading-5.5 font-semibold tracking-[-0.02em] text-(--shell-ink)">
                  {t('releaseNotes.title', { version: normalizedVersion })}
                </DialogTitle>
                {versionPill}
              </div>
              {metaParts.length > 0 && (
                <p
                  data-slot="release-notes-meta"
                  className="mt-0.75 mb-0 flex flex-wrap items-center gap-1.5 text-[12.5px] text-tertiary"
                >
                  {metaParts.map((part, idx) => (
                    <span key={idx} className="inline-flex items-center gap-1.5">
                      {idx > 0 && (
                        <span aria-hidden="true" className="text-(--shell-faint)">
                          ·
                        </span>
                      )}
                      <span>{part}</span>
                    </span>
                  ))}
                </p>
              )}
            </div>
            <DialogClose
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('close')}
                  className="-mt-0.5 -mr-1 self-start rounded-[7px] text-tertiary hover:bg-hover hover:text-(--shell-ink)"
                />
              }
            >
              <HugeiconsIcon icon={Cancel01Icon} size={15} strokeWidth={1.8} />
            </DialogClose>
          </div>

          {showFilters && (
            <div
              role="tablist"
              aria-label={t('releaseNotes.filters.label')}
              data-slot="release-notes-filters"
              className="mt-3.5 inline-flex items-center gap-0.5 rounded-lg bg-subtle p-[2.5px] shadow-[inset_0_0_0_var(--hairline)_var(--border-subtle)]"
            >
              {filterTabs.map((tab) => {
                const active = effectiveFilter === tab.id
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    data-rn-filter={tab.id}
                    onClick={() => handleFilterClick(tab.id)}
                    className={cn(
                      'inline-flex h-6 cursor-pointer items-center gap-1.25 rounded-md border-0 px-2.5 text-xs leading-none font-medium transition-all outline-none focus-ring',
                      active
                        ? 'bg-surface text-(--shell-ink) shadow-[0_0_0_var(--hairline)_var(--border-default),var(--elevation-raised)]'
                        : 'bg-transparent text-secondary hover:text-(--shell-ink)',
                    )}
                  >
                    <span>{tab.label}</span>
                    <span className="font-mono text-[11px] text-tertiary">{tab.count}</span>
                  </button>
                )
              })}
            </div>
          )}
        </header>

        {/* 可滚动内容区 + 上下边缘渐隐 */}
        <div
          data-slot="release-notes-body-shell"
          data-fade-top={fades.top ? '' : undefined}
          data-fade-bottom={fades.bottom ? '' : undefined}
          className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          <div
            aria-hidden="true"
            className={cn(
              'pointer-events-none absolute top-0 right-2 left-0 z-10 h-5.5 border-t-[0.5px] border-subtle bg-gradient-to-b from-surface to-transparent transition-opacity duration-(--duration-fast)',
              fades.top ? 'opacity-100' : 'opacity-0',
            )}
          />
          <div
            ref={bodyRef}
            data-slot="release-notes-body"
            onScroll={updateFades}
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5.5 pt-4 pb-5"
          >
            {loadState.status === 'loading' &&
              (loadState.showSkeleton ? <LoadingSkeleton /> : <div className="min-h-40" />)}

            {loadState.status === 'error' && (
              <div
                data-slot="release-notes-error"
                className="flex flex-col items-center gap-2.25 px-6 py-9 text-center"
              >
                <div className="grid size-10.5 place-items-center rounded-[11px] bg-subtle text-secondary shadow-[inset_0_0_0_var(--hairline)_var(--border-default)]">
                  <HugeiconsIcon icon={WifiDisconnected01Icon} size={19} strokeWidth={1.8} />
                </div>
                <h4 className="mt-0.5 mb-0 text-[14.5px] font-semibold text-(--shell-ink)">
                  {t('releaseNotes.errorTitle')}
                </h4>
                <p className="m-0 max-w-[370px] text-[12.5px] leading-[1.55] text-secondary">
                  {t('releaseNotes.errorBody')}
                </p>
                {loadState.message && (
                  <p className="m-0 max-w-[380px] font-mono text-[11.5px] text-tertiary">
                    {loadState.message}
                  </p>
                )}
                <div className="mt-2 flex items-center gap-2">
                  <Button type="button" size="sm" onClick={onRetry} className={primaryButtonClass}>
                    {t('releaseNotes.tryAgain')}
                  </Button>
                  <a
                    href={primaryHtmlUrl}
                    target="_blank"
                    rel="noreferrer"
                    title={externalHint}
                    className={cn(
                      'inline-flex h-7.5 items-center justify-center gap-1 rounded-lg bg-surface px-3.25 text-[12.5px] font-medium text-primary no-underline shadow-outline transition-colors hover:bg-subtle focus-ring',
                    )}
                  >
                    <span>{t('releaseNotes.viewInBrowser')}</span>
                    <HugeiconsIcon icon={ArrowUpRight01Icon} size={13} strokeWidth={1.8} />
                  </a>
                </div>
              </div>
            )}

            {loadState.status === 'loaded' && loadedRange && (
              <div data-slot="release-notes-structured">
                <ReleaseRangeTimeline
                  entries={entries}
                  locale={locale}
                  filter={effectiveFilter}
                  expandedVersions={expandedVersions}
                  onToggleVersion={handleToggleVersion}
                  variant="detailed"
                  partial={loadedRange.partial}
                  truncated={loadedRange.truncated}
                  fromVersion={loadedRange.fromVersion ?? normalizedFrom}
                  toVersion={normalizedVersion}
                />

                {!loadedRange.partial && !loadedRange.truncated && (
                  <div className="mt-3.5 rounded-[10px] bg-subtle px-3.25 py-2.25 text-xs leading-[1.55] text-secondary">
                    {t('releaseNotes.footnotePrefix')}
                    <a
                      href={
                        isMultiRelease && normalizedFrom
                          ? releaseCompareUrl(normalizedFrom, normalizedVersion)
                          : (singleEntry?.parsed.compareUrl ?? primaryHtmlUrl)
                      }
                      target="_blank"
                      rel="noreferrer"
                      title={externalHint}
                      className="inline-flex items-center gap-0.5 border-b border-strong text-(--shell-ink) no-underline transition-colors hover:border-(--control-on) hover:text-(--control-on)"
                    >
                      <span>
                        {isMultiRelease && normalizedFrom
                          ? t('releaseNotes.compareLink', {
                              from: normalizedFrom,
                              to: normalizedVersion,
                            })
                          : t('releaseNotes.footnoteLink', { version: normalizedVersion })}
                      </span>
                      <HugeiconsIcon icon={ArrowUpRight01Icon} size={12} strokeWidth={1.8} />
                    </a>
                    {t('releaseNotes.footnoteSuffix')}
                  </div>
                )}
              </div>
            )}
          </div>
          <div
            aria-hidden="true"
            className={cn(
              'pointer-events-none absolute right-2 bottom-0 left-0 z-10 h-5.5 border-b-[0.5px] border-subtle bg-gradient-to-t from-surface to-transparent transition-opacity duration-(--duration-fast)',
              fades.bottom ? 'opacity-100' : 'opacity-0',
            )}
          />
        </div>

        {/* 固定底部操作栏 */}
        <footer
          data-slot="release-notes-footer"
          className="flex shrink-0 items-center justify-between gap-3 border-t-[0.5px] border-subtle bg-surface px-5 py-3"
        >
          <div className="flex items-center gap-3.5">
            <a
              href={primaryHtmlUrl}
              target="_blank"
              rel="noreferrer"
              title={externalHint}
              data-slot="release-notes-github-link"
              className="inline-flex items-center gap-1 text-[12.5px] leading-none font-medium text-secondary no-underline transition-colors hover:text-(--shell-ink) focus-ring"
            >
              <span>
                {isMultiRelease
                  ? t('releaseNotes.viewFullChangelog')
                  : t('releaseNotes.viewOnGitHub')}
              </span>
              <HugeiconsIcon icon={ArrowUpRight01Icon} size={13} strokeWidth={1.8} />
            </a>
            <button
              type="button"
              data-slot="release-notes-copy-version"
              onClick={onCopyVersion}
              className="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-[12.5px] leading-none font-medium text-secondary transition-colors hover:text-(--shell-ink) focus-ring"
            >
              <HugeiconsIcon icon={copied ? Tick02Icon : Copy01Icon} size={13} strokeWidth={1.8} />
              <span>{copied ? t('releaseNotes.copied') : t('releaseNotes.copyVersion')}</span>
            </button>
          </div>

          <div className="flex items-center gap-2">
            {loadState.status === 'loading' || loadState.status === 'error' ? (
              <DialogClose
                render={<Button variant="outline" size="sm" className={outlineButtonClass} />}
              >
                {t('close')}
              </DialogClose>
            ) : showPendingActions ? (
              <>
                <DialogClose
                  render={<Button variant="outline" size="sm" className={outlineButtonClass} />}
                >
                  {t('releaseNotes.later')}
                </DialogClose>
                <Button
                  type="button"
                  size="sm"
                  onClick={onRestartToUpdate}
                  className={primaryButtonClass}
                >
                  {t('releaseNotes.restartToUpdate')}
                </Button>
              </>
            ) : (
              <DialogClose render={<Button size="sm" className={primaryButtonClass} />}>
                {context === 'updated' ? t('releaseNotes.gotIt') : t('close')}
              </DialogClose>
            )}
          </div>
        </footer>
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
  const readyVersion = useUpdatesStore((s) =>
    s.status?.state.kind === 'ready' ? s.status.state.version : null,
  )
  const normalized = releaseNotesCacheKey(target.version)
  const normalizedFrom = useMemo(() => {
    if (!target.fromVersion) return null
    const key = releaseNotesCacheKey(target.fromVersion)
    return compareReleaseVersions(key, normalized) < 0 ? key : null
  }, [target.fromVersion, normalized])

  const [attempt, setAttempt] = useState(0)
  const [filter, setFilter] = useState<ReleaseNotesFilter>('all')
  const [copied, setCopied] = useState(false)
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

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

  useEffect(() => () => clearTimeout(copiedTimer.current), [])

  const handleRetry = () => {
    deleteCachedReleaseNotesRange(normalized, normalizedFrom)
    setLoadState({ status: 'loading', showSkeleton: false })
    setAttempt((n) => n + 1)
  }

  const handleCopyVersion = () => {
    const text = `v${normalized}`
    void navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(true)
        clearTimeout(copiedTimer.current)
        copiedTimer.current = setTimeout(() => setCopied(false), COPIED_RESET_MS)
      },
      () => undefined,
    )
  }

  const handleRestartToUpdate = () => {
    closeReleaseNotes()
    openUpdateDialog(false)
    void window.kettu.updates
      .restart()
      .catch((error: unknown) =>
        console.warn(`Could not restart to update: ${errorMessage(error)}`),
      )
  }

  const canRestart = readyVersion !== null && releaseNotesCacheKey(readyVersion) === normalized

  return (
    <ReleaseNotesDialogView
      open
      version={normalized}
      fromVersion={normalizedFrom}
      context={target.context}
      canRestart={canRestart}
      overDialog={target.overDialog}
      loadState={loadState}
      filter={filter}
      copied={copied}
      onFilterChange={setFilter}
      onOpenChange={(next) => {
        if (!next) closeReleaseNotes()
      }}
      onRetry={handleRetry}
      onCopyVersion={handleCopyVersion}
      onRestartToUpdate={handleRestartToUpdate}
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
