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
  AiBrain01Icon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  InformationCircleIcon,
  Key01Icon,
  PackageIcon,
  PaintBoardIcon,
  Settings02Icon,
  Wifi01Icon,
  WifiDisconnected01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { Components, ExtraProps } from 'streamdown'
import type { Locale } from '@shared/locale'
import {
  activeReleaseLocale,
  formatReleaseEyebrowDate,
  groupReleaseItemsByArea,
  parseInlineMarkdown,
  parseReleaseNotes,
  type ParsedReleaseNotes,
  type ReleaseAreaId,
  type ReleaseChangeCategory,
  type ReleaseItem,
  type ReleaseNotesFilter,
} from '@shared/release-notes-parser'
import {
  compareReleaseVersions,
  releaseUrl,
  type ReleaseHighlightLang,
  type ReleaseHighlightTheme,
  type ReleaseNotes,
  type ReleaseNotesRange,
} from '@shared/updates'
import { Button as AffectButton } from '@renderer/components/affect/button'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { BrandIcon } from '@renderer/components/brand'
import { Dialog, DialogClose, DialogContent, DialogTitle } from '@renderer/components/ui/dialog'
import { Markdown } from '@renderer/features/session/markdown'
import { useDark } from '@renderer/hooks/use-dark'
import { errorMessage } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import {
  closeReleaseNotes,
  consumeReleaseNotesRangeRevalidate,
  deleteCachedReleaseHighlights,
  deleteCachedReleaseNotesRange,
  getCachedReleaseHighlight,
  getCachedReleaseNotes,
  getCachedReleaseNotesRange,
  openUpdateDialog,
  releaseNotesCacheKey,
  setCachedReleaseHighlight,
  setCachedReleaseNotesRange,
  useUpdatesStore,
  type ReleaseNotesContext,
  type ReleaseNotesTarget,
} from '@renderer/stores/updates'
import './release-notes.css'

const SKELETON_DELAY_MS = 120
const SCROLL_FADE_THRESHOLD_PX = 4
// Max dialog height is min(82svh, 680px); hide highlight images when the dialog height budget is under 560 px.
const HIGHLIGHT_IMAGE_MIN_DIALOG_HEIGHT_PX = 560
const DIALOG_MAX_HEIGHT_RATIO = 0.82
const DIALOG_MAX_HEIGHT_CAP_PX = 680

export type { ReleaseNotesFilter }

export type ReleaseNotesLoadState =
  | { status: 'loading'; showSkeleton: boolean }
  | { status: 'error'; message: string }
  | { status: 'loaded'; range: ReleaseNotesRange }

const AREA_ICONS: Readonly<Record<ReleaseAreaId, IconSvgElement>> = {
  'model-api': Key01Icon,
  agents: AiBrain01Icon,
  settings: Settings02Icon,
  remote: Wifi01Icon,
  updates: InformationCircleIcon,
  harness: PackageIcon,
  appearance: PaintBoardIcon,
}

const SECTION_ORDER: readonly ReleaseChangeCategory[] = ['added', 'improved', 'fixed']

function isWebUrl(raw: string): boolean {
  const parsed = URL.parse(raw)
  return parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
}

function isDialogShortForImage(): boolean {
  if (typeof window === 'undefined') return false
  const budget = Math.min(window.innerHeight * DIALOG_MAX_HEIGHT_RATIO, DIALOG_MAX_HEIGHT_CAP_PX)
  return budget < HIGHLIGHT_IMAGE_MIN_DIALOG_HEIGHT_PX
}

function useCompactDialogHeight(open: boolean): boolean {
  const [compact, setCompact] = useState(isDialogShortForImage)
  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const sync = (): void => setCompact(isDialogShortForImage())
    sync()
    window.addEventListener('resize', sync)
    return () => window.removeEventListener('resize', sync)
  }, [open])
  return compact
}

function ReleaseInlineText({ text, externalHint }: { text: string; externalHint: string }) {
  const tokens = useMemo(() => parseInlineMarkdown(text), [text])
  return (
    <>
      {tokens.map((token, index) => {
        switch (token.kind) {
          case 'text':
            return <span key={index}>{token.text}</span>
          case 'code':
            return <code key={index}>{token.text}</code>
          case 'strong':
            return <strong key={index}>{token.text}</strong>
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
                className="rn-inline-link"
              >
                {token.text}
              </a>
            )
        }
      })}
    </>
  )
}

function createFallbackMarkdownComponents(externalHint: string): Components {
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
          className="rn-inline-link"
        >
          {props.children}
        </a>
      )
    },
    inlineCode({ className, children }: ComponentProps<'code'> & ExtraProps) {
      return <code className={className}>{children}</code>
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
            className="rn-inline-link"
          >
            {label ?? src}
          </a>
        )
      }
      return props.alt ? <span>{props.alt}</span> : null
    },
  }
}

function LoadingSkeleton({ english, compactHeight }: { english: boolean; compactHeight: boolean }) {
  return (
    <div
      data-slot="release-notes-skeleton"
      aria-busy="true"
      className={cn('rn-sk', english && 'rn-sk--en')}
    >
      <div className={cn('rn-sk-hl', compactHeight && 'rn-sk-hl--compact')}>
        <i style={{ width: '22%' }} />
        <i style={{ width: '78%', height: '16px' }} />
        <i style={{ width: '92%' }} />
        {!compactHeight && <div className="rn-sk-img" />}
      </div>
      <i className="rn-sk-h" />
      {(
        [
          ['86%', '54%'],
          ['72%', '40%'],
          ['80%', '62%'],
        ] as const
      ).map(([first, second], index) => (
        <div key={index} className="rn-sk-row">
          <i />
          <div>
            <i style={{ width: first }} />
            <i style={{ width: second }} />
          </div>
        </div>
      ))}
    </div>
  )
}

function ReleaseEntryLine({
  item,
  externalHint,
  prHint,
}: {
  item: ReleaseItem
  externalHint: string
  prHint: (number: number) => string
}) {
  return (
    <div className="rn-rows__x">
      {item.lead && (
        <b>
          <ReleaseInlineText text={item.lead} externalHint={externalHint} />
        </b>
      )}
      {item.body && (
        <span>
          <ReleaseInlineText text={item.body} externalHint={externalHint} />
        </span>
      )}
      {item.prs.length > 0 && (
        <span className="rn-prs">
          {item.prs.map((pr) => (
            <a
              key={pr.number}
              href={pr.url}
              target="_blank"
              rel="noreferrer"
              title={prHint(pr.number)}
              className="rn-pr"
            >
              {pr.label}
            </a>
          ))}
        </span>
      )}
    </div>
  )
}

function ReleaseSection({
  kind,
  items,
  showAreas,
  english,
  heading,
  externalHint,
  prHint,
}: {
  kind: ReleaseChangeCategory
  items: readonly ReleaseItem[]
  showAreas: boolean
  english: boolean
  heading: string
  externalHint: string
  prHint: (number: number) => string
}) {
  const groups = useMemo(
    () => (showAreas ? groupReleaseItemsByArea(items) : []),
    [items, showAreas],
  )
  if (items.length === 0) return null

  return (
    <section className="rn-sec" data-kind={kind} data-slot="release-notes-section">
      <h3 className="rn-sec__h">
        <i className="rn-sec__dot" aria-hidden="true" />
        <span>{heading}</span>
        <small>{items.length}</small>
      </h3>
      {showAreas ? (
        <ul className={cn('rn-rows', english && 'rn-rows--en')}>
          {groups.map((group) => {
            const Icon = group.areaId ? AREA_ICONS[group.areaId] : null
            const multi = group.items.length > 1
            return (
              <li key={group.key} data-multi={multi ? '' : undefined}>
                <span className="rn-area" title={group.label ?? undefined}>
                  {Icon && <HugeiconsIcon icon={Icon} size={15} strokeWidth={1.8} />}
                  {group.label && <span>{group.label}</span>}
                </span>
                <div className="rn-rows__list">
                  {group.items.map((item) => (
                    <ReleaseEntryLine
                      key={item.id}
                      item={item}
                      externalHint={externalHint}
                      prHint={prHint}
                    />
                  ))}
                </div>
              </li>
            )
          })}
        </ul>
      ) : (
        <ul className="rn-rows rn-rows--no-area">
          {items.map((item) => (
            <li key={item.id}>
              <ReleaseEntryLine item={item} externalHint={externalHint} prHint={prHint} />
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

interface ParsedReleaseEntry {
  release: ReleaseNotes
  parsed: ParsedReleaseNotes
}

function useHighlightImage(
  version: string | null,
  enabled: boolean,
  lang: ReleaseHighlightLang,
  theme: ReleaseHighlightTheme,
  attempt: number,
): string | null {
  const requestKey = version && enabled ? `${releaseNotesCacheKey(version)}:${lang}:${theme}` : null
  const [resolved, setResolved] = useState<{ key: string; url: string | null } | null>(null)
  const cached =
    version && enabled && attempt === 0
      ? getCachedReleaseHighlight(version, lang, theme)
      : undefined

  useEffect(() => {
    if (!version || !enabled || !requestKey) return
    if (attempt === 0 && getCachedReleaseHighlight(version, lang, theme) !== undefined) return

    let cancelled = false
    window.kettu.updates
      .releaseNotesHighlight(version, {
        lang,
        theme,
        ...(attempt > 0 ? { revalidate: true } : {}),
      })
      .then((url) => {
        if (cancelled) return
        setCachedReleaseHighlight(version, lang, theme, url)
        setResolved({ key: requestKey, url })
      })
      .catch(() => {
        if (cancelled) return
        setResolved({ key: requestKey, url: null })
      })

    return () => {
      cancelled = true
    }
  }, [version, enabled, lang, theme, attempt, requestKey])

  if (!requestKey) return null
  if (cached !== undefined) return cached
  return resolved?.key === requestKey ? resolved.url : null
}

function buildEyebrow({
  t,
  context,
  canRestart,
  normalizedFrom,
  releaseCount,
  dateLabel,
}: {
  t: ReturnType<typeof useTranslation<'updates'>>['t']
  context: ReleaseNotesContext
  canRestart: boolean
  normalizedFrom: string | null
  releaseCount: number
  dateLabel: string | null
}): string {
  const isMulti = releaseCount > 1

  if (context === 'pending' && canRestart) {
    if (isMulti) {
      return normalizedFrom
        ? t('releaseNotes.eyebrow.pendingFromRange', { from: normalizedFrom, count: releaseCount })
        : t('releaseNotes.eyebrow.pendingRange', { count: releaseCount })
    }
    return normalizedFrom
      ? t('releaseNotes.eyebrow.pendingFrom', { from: normalizedFrom })
      : t('releaseNotes.eyebrow.pending')
  }

  if (context === 'updated') {
    if (isMulti && normalizedFrom) {
      return t('releaseNotes.eyebrow.updatedFromRange', {
        from: normalizedFrom,
        count: releaseCount,
      })
    }
    if (normalizedFrom) {
      return dateLabel
        ? t('releaseNotes.eyebrow.updatedFromDated', { from: normalizedFrom, date: dateLabel })
        : t('releaseNotes.eyebrow.updatedFrom', { from: normalizedFrom })
    }
    return dateLabel
      ? t('releaseNotes.eyebrow.released', { date: dateLabel })
      : t('releaseNotes.eyebrow.about')
  }

  if (normalizedFrom) {
    if (isMulti) {
      return t('releaseNotes.eyebrow.availableRange', { count: releaseCount })
    }
    return dateLabel
      ? t('releaseNotes.eyebrow.availableDated', { date: dateLabel })
      : t('releaseNotes.eyebrow.available')
  }

  if (isMulti) {
    return t('releaseNotes.eyebrow.aboutRange', { count: releaseCount })
  }
  return dateLabel
    ? t('releaseNotes.eyebrow.aboutDated', { date: dateLabel })
    : t('releaseNotes.eyebrow.about')
}

export interface ReleaseNotesDialogViewProps {
  open: boolean
  version: string
  fromVersion?: string | null
  context: ReleaseNotesContext
  canRestart: boolean
  overDialog?: boolean
  overProtected?: boolean
  loadState: ReleaseNotesLoadState
  selectedVersion: string
  highlightImageUrl: string | null
  compactHeight: boolean
  onSelectVersion: (version: string) => void
  onOpenChange: (open: boolean) => void
  onRetry: () => void
  onRestartToUpdate: () => void
}

export function ReleaseNotesDialogView({
  open,
  version,
  fromVersion,
  context,
  canRestart,
  overDialog = false,
  overProtected = false,
  loadState,
  selectedVersion,
  highlightImageUrl,
  compactHeight,
  onSelectVersion,
  onOpenChange,
  onRetry,
  onRestartToUpdate,
}: ReleaseNotesDialogViewProps) {
  const { t, i18n } = useTranslation('updates')
  const locale: Locale = activeReleaseLocale(i18n.language)
  const english = locale === 'en'
  const externalHint = t('releaseNotes.openExternalHint')
  const prHint = useCallback((number: number) => t('releaseNotes.openPrHint', { number }), [t])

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
    normalizedFrom,
    releaseCount: entries.length,
    dateLabel: activeDateLabel,
  })

  const fallbackMarkdownComponents = useMemo(
    () => createFallbackMarkdownComponents(externalHint),
    [externalHint],
  )

  const [brokenImageUrl, setBrokenImageUrl] = useState<string | null>(null)
  const shownImageUrl =
    !compactHeight && highlightImageUrl && highlightImageUrl !== brokenImageUrl
      ? highlightImageUrl
      : null

  const popupRef = useRef<HTMLDivElement>(null)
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
  }, [open, loadState, activeVersion, shownImageUrl, updateFades])

  const handleVersionChange = (next: string) => {
    onSelectVersion(next)
    const el = bodyRef.current
    if (el) {
      el.scrollTop = 0
      requestAnimationFrame(updateFades)
    }
  }

  const closeDialog = () => onOpenChange(false)

  let footerActions: ReactNode
  if (loadState.status === 'error') {
    footerActions = (
      <AffectButton variant="secondary" size="md" onClick={closeDialog}>
        {t('close')}
      </AffectButton>
    )
  } else if (context === 'pending' && canRestart) {
    footerActions = (
      <>
        <AffectButton variant="secondary" size="md" onClick={closeDialog}>
          {t('releaseNotes.later')}
        </AffectButton>
        <AffectButton variant="primary" size="md" onClick={onRestartToUpdate}>
          {t('releaseNotes.restartToUpdate')}
        </AffectButton>
      </>
    )
  } else if (context === 'updated') {
    footerActions = (
      <AffectButton variant="primary" size="md" onClick={closeDialog}>
        {t('releaseNotes.gotIt')}
      </AffectButton>
    )
  } else {
    footerActions = (
      <AffectButton variant="secondary" size="md" onClick={closeDialog}>
        {t('close')}
      </AffectButton>
    )
  }

  const sectionItems = (
    parsed: ParsedReleaseNotes,
    kind: ReleaseChangeCategory,
  ): readonly ReleaseItem[] => {
    switch (kind) {
      case 'added':
        return parsed.added
      case 'improved':
        return parsed.improved
      case 'fixed':
        return parsed.fixed
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} protected={overProtected} surface="update">
      <DialogContent
        ref={popupRef}
        initialFocus={popupRef}
        showCloseButton={false}
        forceOverlay={overDialog || overProtected}
        data-slot="release-notes-dialog"
        className="rn-dlg"
      >
        <header data-slot="release-notes-header" className="rn-head">
          <BrandIcon size={40} className="rn-icon" />
          <div className="rn-titles">
            <p data-slot="release-notes-eyebrow" className="rn-eyebrow">
              {eyebrow}
            </p>
            <DialogTitle className="rn-title">
              {t('releaseNotes.title', { version: activeVersion })}
            </DialogTitle>
          </div>
          <DialogClose
            render={
              <button
                type="button"
                aria-label={t('close')}
                className="rn-close"
                data-slot="release-notes-close"
              />
            }
          >
            <HugeiconsIcon icon={Cancel01Icon} size={16} strokeWidth={1.8} />
          </DialogClose>
        </header>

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
                <LoadingSkeleton english={english} compactHeight={compactHeight} />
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
                    {context === 'pending' && canRestart
                      ? t('releaseNotes.errorLoadBodyPending')
                      : t('releaseNotes.errorLoadBody')}
                  </small>
                </span>
                <span className="rn-err__act">
                  <AffectButton variant="secondary" size="sm" onClick={onRetry}>
                    {t('releaseNotes.retry')}
                  </AffectButton>
                  <AffectButton
                    variant="ghost"
                    size="sm"
                    iconRight={
                      <HugeiconsIcon icon={ArrowUpRight01Icon} size={13} strokeWidth={1.8} />
                    }
                    title={externalHint}
                    onClick={() => window.open(primaryHtmlUrl, '_blank', 'noreferrer')}
                  >
                    {t('releaseNotes.viewInBrowser')}
                  </AffectButton>
                </span>
              </div>
            )}

            {loadState.status === 'loaded' && activeEntry && (
              <div data-slot="release-notes-content">
                {activeEntry.parsed.mode === 'structured' ? (
                  <>
                    {activeEntry.parsed.highlight && (
                      <article
                        data-slot="release-notes-highlight"
                        className={cn('rn-hl', !shownImageUrl && 'rn-hl--text')}
                      >
                        <div className="rn-hl__t">
                          <p className="rn-hl__k">{t('releaseNotes.highlightKicker')}</p>
                          <h3>
                            <ReleaseInlineText
                              text={activeEntry.parsed.highlight.title}
                              externalHint={externalHint}
                            />
                          </h3>
                          {activeEntry.parsed.highlight.line && (
                            <p className="rn-hl__line">
                              <ReleaseInlineText
                                text={activeEntry.parsed.highlight.line}
                                externalHint={externalHint}
                              />
                            </p>
                          )}
                        </div>
                        {shownImageUrl && (
                          <div className="rn-hl__img" data-slot="release-notes-highlight-image">
                            <img
                              src={shownImageUrl}
                              alt=""
                              draggable={false}
                              onLoad={updateFades}
                              onError={() => setBrokenImageUrl(shownImageUrl)}
                            />
                          </div>
                        )}
                      </article>
                    )}

                    {SECTION_ORDER.map((kind) => (
                      <ReleaseSection
                        key={kind}
                        kind={kind}
                        items={sectionItems(activeEntry.parsed, kind)}
                        showAreas={activeEntry.parsed.hasAreas}
                        english={english}
                        heading={t(`releaseNotes.sections.${kind}`)}
                        externalHint={externalHint}
                        prHint={prHint}
                      />
                    ))}
                  </>
                ) : activeEntry.parsed.markdown.trim().length > 0 ? (
                  <div className="rn-md" data-slot="release-notes-markdown">
                    <Markdown
                      markdown={activeEntry.parsed.markdown}
                      components={fallbackMarkdownComponents}
                    />
                  </div>
                ) : (
                  <p className="rn-empty">
                    {t('releaseNotes.empty', { version: activeEntry.release.version })}
                  </p>
                )}
              </div>
            )}
          </div>
        </div>

        <footer data-slot="release-notes-footer" className="rn-foot">
          <a
            href={primaryHtmlUrl}
            target="_blank"
            rel="noreferrer"
            title={externalHint}
            data-slot="release-notes-github-link"
            className="rn-link"
          >
            <span>{t('releaseNotes.fullNotesOnGitHub')}</span>
            <HugeiconsIcon icon={ArrowUpRight01Icon} size={13} strokeWidth={1.8} />
          </a>
          <span className="rn-foot__act">{footerActions}</span>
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
  const { i18n } = useTranslation('updates')
  const dark = useDark()
  const locale = activeReleaseLocale(i18n.language)
  const highlightLang: ReleaseHighlightLang = locale === 'zh-CN' ? 'zh' : 'en'
  const highlightTheme: ReleaseHighlightTheme = dark ? 'dark' : 'light'

  const readyVersion = useUpdatesStore((s) =>
    s.status?.state.kind === 'ready' ? s.status.state.version : null,
  )
  const updateDialogOpen = useUpdatesStore((s) => s.dialogOpen)
  const normalized = releaseNotesCacheKey(target.version)
  const normalizedFrom = useMemo(() => {
    if (!target.fromVersion) return null
    const key = releaseNotesCacheKey(target.fromVersion)
    return compareReleaseVersions(key, normalized) < 0 ? key : null
  }, [target.fromVersion, normalized])

  const [attempt, setAttempt] = useState(0)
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
      overProtected={updateDialogOpen}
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
