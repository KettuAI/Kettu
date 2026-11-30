import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react'
import {
  ArrowUpRight01Icon,
  Cancel01Icon,
  Copy01Icon,
  Tick02Icon,
  WifiDisconnected01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { Components, ExtraProps } from 'streamdown'
import type { Locale } from '@shared/locale'
import { releaseUrl, type ReleaseNotes } from '@shared/updates'
import { BrandIcon } from '@renderer/components/brand'
import { Button } from '@renderer/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogTitle } from '@renderer/components/ui/dialog'
import { Markdown } from '@renderer/features/session/markdown'
import { errorMessage } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import {
  closeReleaseNotes,
  consumeReleaseNotesRevalidate,
  deleteCachedReleaseNotes,
  getCachedReleaseNotes,
  openUpdateDialog,
  releaseNotesCacheKey,
  setCachedReleaseNotes,
  useUpdatesStore,
  type ReleaseNotesContext,
  type ReleaseNotesTarget,
} from '@renderer/stores/updates'
import {
  parseInlineMarkdown,
  parseReleaseNotes,
  type ParsedReleaseNotes,
  type ReleaseItem,
  type ReleasePrRef,
} from './release-notes-parser'

// Delay skeleton visibility so cached hits render immediately without flashing.
const SKELETON_DELAY_MS = 120
const COPIED_RESET_MS = 1400
const SCROLL_FADE_THRESHOLD_PX = 4

export type ReleaseNotesFilter = 'all' | 'feat' | 'fix'

export type ReleaseNotesLoadState =
  | { status: 'loading'; showSkeleton: boolean }
  | { status: 'error'; message: string }
  | { status: 'loaded'; notes: ReleaseNotes }

function activeLocale(language: string): Locale {
  return language.startsWith('zh') ? 'zh-CN' : 'en'
}

function formatPublishedDate(publishedAt: string | null, locale: Locale): string | null {
  if (!publishedAt) return null
  const date = new Date(publishedAt)
  if (Number.isNaN(date.getTime())) return null
  try {
    return new Intl.DateTimeFormat(locale === 'zh-CN' ? 'zh-CN' : 'en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    }).format(date)
  } catch {
    return date.toISOString().slice(0, 10)
  }
}

function isWebUrl(raw: string): boolean {
  const parsed = URL.parse(raw)
  return parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
}

function InlineMarkdownText({ text, externalHint }: { text: string; externalHint: string }) {
  const tokens = useMemo(() => parseInlineMarkdown(text), [text])
  return (
    <>
      {tokens.map((token, index) => {
        switch (token.kind) {
          case 'text':
            return <span key={index}>{token.text}</span>
          case 'code':
            return (
              <code
                key={index}
                className="rounded-[5px] bg-hover px-1.25 py-0.5 font-mono text-[11.5px] text-(--shell-ink)"
              >
                {token.text}
              </code>
            )
          case 'strong':
            return (
              <strong key={index} className="font-semibold text-(--shell-ink)">
                {token.text}
              </strong>
            )
          case 'em':
            return <em key={index}>{token.text}</em>
          case 'link':
            return (
              <a
                key={index}
                href={token.url}
                target="_blank"
                rel="noreferrer"
                title={externalHint}
                className="border-b border-strong text-(--shell-ink) no-underline transition-colors hover:border-(--control-on) hover:text-(--control-on)"
              >
                {token.text}
              </a>
            )
        }
      })}
    </>
  )
}

function PrPills({ prs, externalHint }: { prs: ReleasePrRef[]; externalHint: string }) {
  if (prs.length === 0) return null
  return (
    <span className="flex shrink-0 items-center gap-1">
      {prs.map((pr) => (
        <a
          key={pr.number}
          href={pr.url}
          target="_blank"
          rel="noreferrer"
          title={externalHint}
          className="rounded-[5px] bg-surface px-1.5 py-0.5 font-mono text-[11px] leading-tight whitespace-nowrap text-tertiary no-underline shadow-[inset_0_0_0_var(--hairline)_var(--border-default)] transition-colors hover:text-(--shell-ink) hover:shadow-[inset_0_0_0_var(--hairline)_var(--border-strong)] focus-ring"
        >
          {pr.label}
        </a>
      ))}
    </span>
  )
}

function FeatureCard({ item, externalHint }: { item: ReleaseItem; externalHint: string }) {
  const hasLead = Boolean(item.lead)
  return (
    <article
      data-slot="release-notes-feature-card"
      className="rounded-[11px] bg-subtle px-3.5 py-3 shadow-[inset_0_0_0_var(--hairline)_var(--border-subtle)] transition-shadow hover:shadow-[inset_0_0_0_var(--hairline)_var(--border-default)]"
    >
      <div
        className={cn(
          'flex items-baseline justify-between gap-2.5',
          hasLead && item.body && 'mb-1',
        )}
      >
        <span className="text-[13.5px] leading-[1.4] font-semibold text-(--shell-ink)">
          {hasLead ? (
            <InlineMarkdownText text={item.lead!} externalHint={externalHint} />
          ) : (
            <InlineMarkdownText text={item.body} externalHint={externalHint} />
          )}
        </span>
        <PrPills prs={item.prs} externalHint={externalHint} />
      </div>
      {hasLead && item.body && (
        <p className="m-0 text-[12.8px] leading-[1.62] text-secondary">
          <InlineMarkdownText text={item.body} externalHint={externalHint} />
        </p>
      )}
    </article>
  )
}

function FixRow({
  item,
  locale,
  externalHint,
}: {
  item: ReleaseItem
  locale: Locale
  externalHint: string
}) {
  const separator = locale === 'zh-CN' ? '：' : ': '
  return (
    <li
      data-slot="release-notes-fix-row"
      className="grid grid-cols-[10px_1fr_auto] items-baseline gap-2.5 border-b-[0.5px] border-subtle px-0.5 py-2.25 text-[13px] leading-[1.56] text-secondary last:border-b-0 last:pb-0.5"
    >
      <span
        aria-hidden="true"
        className="size-[4.5px] -translate-y-[1.5px] justify-self-center rounded-full bg-border-strong"
      />
      <span className="min-w-0">
        {item.lead && (
          <>
            <strong className="font-semibold text-(--shell-ink)">
              <InlineMarkdownText text={item.lead} externalHint={externalHint} />
            </strong>
            {item.body ? separator : null}
          </>
        )}
        {item.body && <InlineMarkdownText text={item.body} externalHint={externalHint} />}
      </span>
      <PrPills prs={item.prs} externalHint={externalHint} />
    </li>
  )
}

function LoadingSkeleton() {
  return (
    <div data-slot="release-notes-skeleton" aria-busy="true" className="select-none">
      <div className="mb-3 h-3.5 w-22 rounded-md bg-subtle motion-safe:animate-pulse" />
      {[0, 1].map((card) => (
        <div
          key={card}
          className="mb-2 flex flex-col gap-2 rounded-[11px] bg-subtle px-3.5 py-3.25 motion-safe:animate-pulse"
        >
          <div className={cn('h-3.25 rounded-md bg-hover', card === 0 ? 'w-[58%]' : 'w-[48%]')} />
          <div className={cn('h-2.75 rounded-md bg-hover', card === 0 ? 'w-[94%]' : 'w-[90%]')} />
          <div className={cn('h-2.75 rounded-md bg-hover', card === 0 ? 'w-[74%]' : 'w-[68%]')} />
        </div>
      ))}
      <div className="mt-4.5 mb-3 h-3.5 w-17 rounded-md bg-subtle motion-safe:animate-pulse" />
      <div className="flex flex-col gap-2.75 motion-safe:animate-pulse">
        <div className="h-3 w-[96%] rounded-md bg-subtle" />
        <div className="h-3 w-[86%] rounded-md bg-subtle" />
        <div className="h-3 w-[90%] rounded-md bg-subtle" />
      </div>
    </div>
  )
}

function createReleaseMarkdownComponents(externalHint: string): Components {
  return {
    a(props: ComponentProps<'a'> & ExtraProps) {
      const href = typeof props.href === 'string' ? props.href : ''
      if (!isWebUrl(href)) return <span>{props.children}</span>
      return (
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          title={externalHint}
          className="border-b border-strong text-(--shell-ink) no-underline transition-colors hover:border-(--control-on) hover:text-(--control-on)"
        >
          {props.children}
        </a>
      )
    },
    inlineCode({ className, children }: ComponentProps<'code'> & ExtraProps) {
      return (
        <code
          className={cn(
            'rounded-[5px] bg-hover px-1.25 py-0.5 font-mono text-[11.5px] text-(--shell-ink)',
            className,
          )}
        >
          {children}
        </code>
      )
    },
    img(props: ComponentProps<'img'> & ExtraProps) {
      const src = typeof props.src === 'string' ? props.src : ''
      if (isWebUrl(src)) {
        const label = (typeof props.alt === 'string' && props.alt.trim()) || URL.parse(src)?.host
        return (
          <a
            href={src}
            target="_blank"
            rel="noreferrer"
            title={externalHint}
            className="border-b border-strong text-(--shell-ink) no-underline transition-colors hover:border-(--control-on) hover:text-(--control-on)"
          >
            {label ?? src}
          </a>
        )
      }
      return props.alt ? <span>{props.alt}</span> : null
    },
  }
}

export interface ReleaseNotesDialogViewProps {
  open: boolean
  version: string
  fromVersion?: string | null
  context: ReleaseNotesContext
  /** True when the host actually has `version` downloaded and ready to restart into. */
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
 * Restrained monochrome in-app Release Notes modal aligned with Kettu's v2 Hi-Fi specification.
 * Uses only native Kettu primitives (`Dialog`, `Button`, `BrandIcon`, shared `Markdown`).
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
  const locale = activeLocale(i18n.language)
  const externalHint = t('releaseNotes.openExternalHint')

  const normalizedVersion = releaseNotesCacheKey(version)
  const htmlUrl =
    loadState.status === 'loaded' ? loadState.notes.htmlUrl : releaseUrl(normalizedVersion)

  const parsed: ParsedReleaseNotes | null = useMemo(() => {
    if (loadState.status !== 'loaded') return null
    return parseReleaseNotes(loadState.notes.body, locale)
  }, [loadState, locale])

  const markdownComponents = useMemo(
    () => createReleaseMarkdownComponents(externalHint),
    [externalHint],
  )

  const showFilters =
    loadState.status === 'loaded' &&
    parsed !== null &&
    parsed.mode === 'structured' &&
    parsed.features.length > 0 &&
    parsed.fixes.length > 0

  const totalItems = parsed ? parsed.features.length + parsed.fixes.length : 0
  const showPendingActions = context === 'pending' && canRestart && loadState.status === 'loaded'

  // Soft 22 px top/bottom edge fades while scrolling.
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
  }, [open, loadState, filter, parsed?.markdown, updateFades])

  const handleFilterClick = (next: ReleaseNotesFilter) => {
    onFilterChange(next)
    const el = bodyRef.current
    if (el) {
      el.scrollTop = 0
      requestAnimationFrame(updateFades)
    }
  }

  // Build header version badge based on context.
  let versionPill: ReactNode
  if (context === 'pending' && canRestart) {
    versionPill = (
      <span
        data-slot="release-notes-version-pill"
        className="inline-flex h-5.25 items-center gap-1.25 rounded-md bg-(--shell-accent-soft) px-2 font-mono text-[11.5px] leading-none font-medium text-(--control-on) shadow-[inset_0_0_0_var(--hairline)_color-mix(in_srgb,var(--control-on)_24%,transparent)]"
      >
        <span aria-hidden="true" className="size-[5.5px] rounded-full bg-(--control-on)" />
        <span>
          {fromVersion ? `${fromVersion} → ${normalizedVersion}` : `v${normalizedVersion}`}
        </span>
      </span>
    )
  } else if (fromVersion) {
    versionPill = (
      <span
        data-slot="release-notes-version-pill"
        className="inline-flex h-5.25 items-center gap-1 rounded-md bg-subtle px-2 font-mono text-[11.5px] leading-none font-medium text-tertiary shadow-[inset_0_0_0_var(--hairline)_var(--border-subtle)]"
      >
        <span>{fromVersion} →</span>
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

  // Build header meta subtitle.
  const metaParts: string[] = []
  if (loadState.status === 'loading') {
    metaParts.push(t('releaseNotes.loadingMeta', { version: normalizedVersion }))
  } else if (loadState.status === 'error') {
    metaParts.push(t('releaseNotes.errorMeta', { version: normalizedVersion }))
  } else {
    if (context === 'pending' && canRestart) {
      metaParts.push(t('releaseNotes.readyMeta'))
    } else {
      const formattedDate = formatPublishedDate(loadState.notes.publishedAt, locale)
      if (formattedDate) metaParts.push(t('releaseNotes.publishedOn', { date: formattedDate }))
    }
    if (parsed?.mode === 'structured') {
      if (parsed.features.length > 0) {
        metaParts.push(t('releaseNotes.featureCount', { count: parsed.features.length }))
      }
      if (parsed.fixes.length > 0) {
        metaParts.push(t('releaseNotes.fixCount', { count: parsed.fixes.length }))
      }
    }
  }

  const showFeaturesSection =
    parsed?.mode === 'structured' &&
    parsed.features.length > 0 &&
    (filter === 'all' || filter === 'feat')
  const showFixesSection =
    parsed?.mode === 'structured' &&
    parsed.fixes.length > 0 &&
    (filter === 'all' || filter === 'fix')

  const primaryButtonClass =
    'h-7.5 rounded-lg bg-(--shell-button) px-3.25 text-[12.5px] font-medium text-(--shell-on-ink) shadow-none hover:bg-(--shell-button-hover)'
  const outlineButtonClass = 'h-7.5 rounded-lg px-3.25 text-[12.5px] font-medium'

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        forceOverlay={overDialog}
        data-slot="release-notes-dialog"
        className="flex max-h-[min(82svh,664px)] w-[600px] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden rounded-2xl bg-surface p-0 text-primary shadow-(--shell-dialog-shadow) select-text sm:max-w-[600px]"
      >
        {/* Fixed monochrome header */}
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
              {(
                [
                  { id: 'all', label: t('releaseNotes.filters.all'), count: totalItems },
                  {
                    id: 'feat',
                    label: t('releaseNotes.filters.features'),
                    count: parsed.features.length,
                  },
                  {
                    id: 'fix',
                    label: t('releaseNotes.filters.fixes'),
                    count: parsed.fixes.length,
                  },
                ] as const
              ).map((tab) => {
                const active = filter === tab.id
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

        {/* Scrollable body with soft top/bottom edge fades */}
        <div
          data-slot="release-notes-body-shell"
          data-fade-top={fades.top ? '' : undefined}
          data-fade-bottom={fades.bottom ? '' : undefined}
          className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          <div
            aria-hidden="true"
            className={cn(
              'pointer-events-none absolute top-0 right-2 left-0 z-10 h-5.5 border-t-[0.5px] border-subtle bg-gradient-to-b from-surface to-transparent transition-opacity duration-150',
              fades.top ? 'opacity-100' : 'opacity-0',
            )}
          />
          <div
            ref={bodyRef}
            data-slot="release-notes-body"
            onScroll={updateFades}
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5.5 pt-4.5 pb-5.5"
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
                    href={htmlUrl}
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

            {loadState.status === 'loaded' && parsed && parsed.mode === 'structured' && (
              <div data-slot="release-notes-structured">
                {parsed.intro && (
                  <p className="mt-0 mb-4 text-[13px] leading-[1.6] text-secondary">
                    <InlineMarkdownText text={parsed.intro} externalHint={externalHint} />
                  </p>
                )}

                {showFeaturesSection && (
                  <section data-group="feat" className={cn(showFixesSection ? 'mb-5.5' : 'mb-0')}>
                    <div className="mb-2.5 flex items-center justify-between">
                      <span className="text-xs font-semibold tracking-[0.01em] text-tertiary">
                        {t('releaseNotes.sections.features')}
                      </span>
                      <span className="font-mono text-[11px] text-(--shell-faint)">
                        {parsed.features.length}
                      </span>
                    </div>
                    <div className="flex flex-col gap-2">
                      {parsed.features.map((item) => (
                        <FeatureCard key={item.id} item={item} externalHint={externalHint} />
                      ))}
                    </div>
                  </section>
                )}

                {showFixesSection && (
                  <section data-group="fix">
                    <div className="mb-2.5 flex items-center justify-between">
                      <span className="text-xs font-semibold tracking-[0.01em] text-tertiary">
                        {t('releaseNotes.sections.fixes')}
                      </span>
                      <span className="font-mono text-[11px] text-(--shell-faint)">
                        {parsed.fixes.length}
                      </span>
                    </div>
                    <ul className="m-0 list-none p-0">
                      {parsed.fixes.map((item) => (
                        <FixRow
                          key={item.id}
                          item={item}
                          locale={locale}
                          externalHint={externalHint}
                        />
                      ))}
                    </ul>
                  </section>
                )}

                <div className="mt-4 rounded-[10px] bg-subtle px-3.25 py-2.5 text-xs leading-[1.55] text-secondary">
                  {t('releaseNotes.footnotePrefix')}
                  <a
                    href={parsed.compareUrl ?? htmlUrl}
                    target="_blank"
                    rel="noreferrer"
                    title={externalHint}
                    className="inline-flex items-center gap-0.5 border-b border-strong text-(--shell-ink) no-underline transition-colors hover:border-(--control-on) hover:text-(--control-on)"
                  >
                    <span>{t('releaseNotes.footnoteLink', { version: normalizedVersion })}</span>
                    <HugeiconsIcon icon={ArrowUpRight01Icon} size={12} strokeWidth={1.8} />
                  </a>
                  {t('releaseNotes.footnoteSuffix')}
                </div>
              </div>
            )}

            {loadState.status === 'loaded' && parsed && parsed.mode === 'markdown' && (
              <div data-slot="release-notes-markdown">
                {parsed.markdown.trim().length > 0 ? (
                  <Markdown
                    markdown={parsed.markdown}
                    components={markdownComponents}
                    className="rn-prose text-[13.5px] leading-[1.68] text-primary"
                  />
                ) : (
                  <p className="m-0 py-6 text-center text-[13px] text-secondary">
                    {t('releaseNotes.empty', { version: normalizedVersion })}
                  </p>
                )}
              </div>
            )}
          </div>
          <div
            aria-hidden="true"
            className={cn(
              'pointer-events-none absolute right-2 bottom-0 left-0 z-10 h-5.5 border-b-[0.5px] border-subtle bg-gradient-to-t from-surface to-transparent transition-opacity duration-150',
              fades.bottom ? 'opacity-100' : 'opacity-0',
            )}
          />
        </div>

        {/* Fixed footer */}
        <footer
          data-slot="release-notes-footer"
          className="flex shrink-0 items-center justify-between gap-3 border-t-[0.5px] border-subtle bg-surface px-5 py-3"
        >
          <div className="flex items-center gap-3.5">
            <a
              href={htmlUrl}
              target="_blank"
              rel="noreferrer"
              title={externalHint}
              data-slot="release-notes-github-link"
              className="inline-flex items-center gap-1 text-[12.5px] leading-none font-medium text-secondary no-underline transition-colors hover:text-(--shell-ink) focus-ring"
            >
              <span>{t('releaseNotes.viewOnGitHub')}</span>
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

function ReleaseNotesDialogSession({ target }: { target: ReleaseNotesTarget }) {
  const readyVersion = useUpdatesStore((s) =>
    s.status?.state.kind === 'ready' ? s.status.state.version : null,
  )
  const normalized = releaseNotesCacheKey(target.version)
  const [attempt, setAttempt] = useState(0)
  const [filter, setFilter] = useState<ReleaseNotesFilter>('all')
  const [copied, setCopied] = useState(false)
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const [loadState, setLoadState] = useState<ReleaseNotesLoadState>(() => {
    const cached = getCachedReleaseNotes(normalized)
    return cached ? { status: 'loaded', notes: cached } : { status: 'loading', showSkeleton: false }
  })

  useEffect(() => {
    if (attempt === 0) {
      const cached = getCachedReleaseNotes(normalized)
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

    const revalidate = attempt > 0 || consumeReleaseNotesRevalidate(normalized)
    const request = revalidate
      ? window.kettu.updates.releaseNotes(normalized, { revalidate: true })
      : window.kettu.updates.releaseNotes(normalized)
    request
      .then((notes) => {
        if (cancelled) return
        clearTimeout(skeletonTimer)
        setCachedReleaseNotes(notes)
        setLoadState({ status: 'loaded', notes })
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
  }, [normalized, attempt])

  useEffect(() => () => clearTimeout(copiedTimer.current), [])

  const handleRetry = () => {
    deleteCachedReleaseNotes(normalized)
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
      fromVersion={target.fromVersion}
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
