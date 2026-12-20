import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type { useTranslation } from 'react-i18next'
import type { ParsedReleaseNotes, ReleaseItem } from '@shared/release-notes-parser'
import {
  resolveReleaseNotesEyebrowState,
  type ReleaseHighlightLang,
  type ReleaseHighlightTheme,
} from '@shared/updates'
import {
  getCachedReleaseHighlight,
  releaseNotesCacheKey,
  setCachedReleaseHighlight,
  type ReleaseNotesContext,
} from '@renderer/stores/updates'

const SCROLL_FADE_THRESHOLD_PX = 4
// Max dialog height is min(82svh, 680px); hide highlight images when the dialog height budget is under 560 px.
const HIGHLIGHT_IMAGE_MIN_DIALOG_HEIGHT_PX = 560
const DIALOG_MAX_HEIGHT_RATIO = 0.82
const DIALOG_MAX_HEIGHT_CAP_PX = 680

export function isWebUrl(raw: string): boolean {
  const parsed = URL.parse(raw)
  return parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
}

function isDialogShortForImage(): boolean {
  if (typeof window === 'undefined') return false
  const budget = Math.min(window.innerHeight * DIALOG_MAX_HEIGHT_RATIO, DIALOG_MAX_HEIGHT_CAP_PX)
  return budget < HIGHLIGHT_IMAGE_MIN_DIALOG_HEIGHT_PX
}

/** True while the window is too short for the highlight image to fit the dialog. */
export function useCompactDialogHeight(open: boolean): boolean {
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

/** Edge fades for the dialog's scrolling body, re-measured when `watch` changes or it resizes. */
export function useScrollFades(
  open: boolean,
  watch: unknown,
): {
  bodyRef: RefObject<HTMLDivElement | null>
  fades: { top: boolean; bottom: boolean }
  updateFades: () => void
} {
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
  }, [open, watch, updateFades])

  return { bodyRef, fades, updateFades }
}

export function useHighlightImage(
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

export function buildEyebrow({
  t,
  context,
  canRestart,
  version,
  normalizedFrom,
  currentVersion,
  releaseCount,
  dateLabel,
}: {
  t: ReturnType<typeof useTranslation<'updates'>>['t']
  context: ReleaseNotesContext
  canRestart: boolean
  version?: string | null
  normalizedFrom: string | null
  currentVersion?: string | null
  releaseCount: number
  dateLabel: string | null
}): string {
  const isMulti = releaseCount > 1
  const eyebrowState = resolveReleaseNotesEyebrowState({
    context,
    canRestart,
    version,
    fromVersion: normalizedFrom,
    currentVersion,
  })

  if (eyebrowState === 'pending') {
    if (isMulti) {
      return normalizedFrom
        ? t('releaseNotes.eyebrow.pendingFromRange', { from: normalizedFrom, count: releaseCount })
        : t('releaseNotes.eyebrow.pendingRange', { count: releaseCount })
    }
    return normalizedFrom
      ? t('releaseNotes.eyebrow.pendingFrom', { from: normalizedFrom })
      : t('releaseNotes.eyebrow.pending')
  }

  if (eyebrowState === 'updated') {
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

  if (eyebrowState === 'available') {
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

/** The parts of parsed notes the sectioned view reads; offline highlights fill only the lists. */
export type ReleaseNotesView = Pick<
  ParsedReleaseNotes,
  'mode' | 'markdown' | 'highlight' | 'hasAreas' | 'added' | 'improved' | 'fixed'
>

/** Builds a sectioned view from flat release items, such as the update's offline highlights. */
export function releaseNotesViewFromItems(items: readonly ReleaseItem[]): ReleaseNotesView {
  return {
    mode: 'structured',
    markdown: '',
    highlight: null,
    hasAreas: items.some((item) => item.area !== null),
    added: items.filter((item) => item.category === 'added'),
    improved: items.filter((item) => item.category === 'improved'),
    fixed: items.filter((item) => item.category === 'fixed'),
  }
}
