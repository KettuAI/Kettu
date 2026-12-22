import { memo, useCallback, useContext, useMemo, useState } from 'react'
import { AlertCircleIcon, LanguageSkillIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { sliceClampedThoughtPreview } from '@shared/thought-disclosure'
import { ToolCallCardOpenContext } from '@renderer/components/affect/tool-call-card'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { cn } from '@renderer/lib/utils'
import {
  thoughtTranslationOf,
  useThoughtTranslationsStore,
  type ThoughtTranslateRequester,
} from '@renderer/stores/thought-translations'
import { Clamp } from '../clamp'
import { Markdown } from '../markdown'
import { EntryIdContext, SessionIdContext } from '../media/grants'

export interface ThoughtTranslationActionProps {
  sessionId: string
  entryId: string
  markdown: string
  streaming: boolean
  /** 测试钩子：覆盖翻译 RPC 请求函数 */
  requester?: ThoughtTranslateRequester
}

export interface ThoughtSummaryViewProps extends ThoughtTranslationActionProps {
  /** Stable lineage token across pure `entry.appendText` updates of the thought entry. */
  textLineage?: symbol
  maxHeight: number
  defaultOpen?: boolean
  resetKey?: string
  forceOpenNonce?: number
  className?: string
  /** 控件位置：external 表示由卡片标题栏承载，inline 表示在正文底部左对齐展示 */
  controlsPlacement?: 'inline' | 'external'
}

/** 统一订阅单条思考摘要的翻译状态、来源归属与切换回调 */
function useThoughtTranslationState({
  sessionId,
  entryId,
  markdown,
  streaming,
  requester,
}: ThoughtTranslationActionProps) {
  const { t, i18n } = useTranslation(['session', 'common'])
  const language = i18n.language || 'en'
  const record = useThoughtTranslationsStore((s) =>
    thoughtTranslationOf(s.records, sessionId, entryId, markdown, language),
  )
  const translate = useThoughtTranslationsStore((s) => s.translate)
  const setView = useThoughtTranslationsStore((s) => s.setView)

  const hasText = markdown.trim() !== ''
  const canTranslate = hasText && !streaming
  const showingTranslation =
    canTranslate &&
    record.status === 'translated' &&
    record.view === 'translation' &&
    record.translation !== null
  const translationAgent = record.agent?.trim() || null
  const translationModel = record.model?.trim() || null
  const translationFallbackFrom = record.fallbackFrom?.trim() || null
  const translationAttribution =
    translationAgent && translationModel
      ? translationAgent.toLowerCase() === translationModel.toLowerCase()
        ? translationAgent
        : `${translationAgent} · ${translationModel}`
      : (translationAgent ?? translationModel)
  const translationSource = translationAttribution
    ? translationFallbackFrom
      ? t('thoughtTranslation.translatedByFallback', {
          agent: translationAttribution,
          from: translationFallbackFrom,
        })
      : t('thoughtTranslation.translatedBy', { agent: translationAttribution })
    : null
  const displayedMarkdown = showingTranslation ? record.translation! : markdown

  const handleTranslate = useCallback(() => {
    void translate(sessionId, entryId, markdown, language, requester)
  }, [translate, sessionId, entryId, markdown, language, requester])

  const handleSelectOriginal = useCallback(() => {
    setView(sessionId, entryId, markdown, language, 'original')
  }, [setView, sessionId, entryId, markdown, language])

  const handleSelectTranslation = useCallback(() => {
    setView(sessionId, entryId, markdown, language, 'translation')
  }, [setView, sessionId, entryId, markdown, language])

  return {
    t,
    record,
    canTranslate,
    showingTranslation,
    translationSource,
    displayedMarkdown,
    handleTranslate,
    handleSelectOriginal,
    handleSelectTranslation,
  }
}

/** 原文 / 译文紧凑分段切换器 */
function ThoughtViewToggle({
  view,
  switchLabel,
  originalLabel,
  translationLabel,
  compact,
  onSelectOriginal,
  onSelectTranslation,
}: {
  view: 'original' | 'translation'
  switchLabel: string
  originalLabel: string
  translationLabel: string
  compact: boolean
  onSelectOriginal: () => void
  onSelectTranslation: () => void
}) {
  const itemClass = compact
    ? 'inline-flex h-4.5 items-center rounded-sm px-1.5 text-[calc(11px*var(--ui-scale))] leading-none font-medium transition-colors outline-none focus-ring'
    : 'inline-flex h-5 items-center rounded-sm px-2 text-caption font-medium transition-colors outline-none focus-ring'
  return (
    <div
      role="group"
      aria-label={switchLabel}
      data-thought-toggle=""
      className="inline-flex items-center gap-0.5 rounded-md bg-segment-track p-0.5 shadow-[inset_0_0_0_var(--hairline)_var(--segment-track-border)]"
    >
      <button
        type="button"
        aria-pressed={view === 'original'}
        data-thought-view="original"
        className={cn(
          itemClass,
          view === 'original'
            ? 'bg-segment-thumb text-(--segment-text-active) shadow-segment'
            : 'text-(--segment-text) hover:text-(--segment-text-hover)',
        )}
        onClick={onSelectOriginal}
      >
        {originalLabel}
      </button>
      <button
        type="button"
        aria-pressed={view === 'translation'}
        data-thought-view="translation"
        className={cn(
          itemClass,
          view === 'translation'
            ? 'bg-segment-thumb text-(--segment-text-active) shadow-segment'
            : 'text-(--segment-text) hover:text-(--segment-text-hover)',
        )}
        onClick={onSelectTranslation}
      >
        {translationLabel}
      </button>
    </div>
  )
}

/**
 * 嵌入思考卡片标题栏右侧（耗时左侧）的轻量翻译控件：
 * 未翻译/失败时展示纯图标，翻译中展示加载态，译后展示紧凑的原文/译文切换。
 */
export const ThoughtTranslationHeaderAction = memo(function ThoughtTranslationHeaderAction(
  props: ThoughtTranslationActionProps,
) {
  const {
    t,
    record,
    canTranslate,
    handleTranslate,
    handleSelectOriginal,
    handleSelectTranslation,
  } = useThoughtTranslationState(props)

  if (!canTranslate) return null

  if (record.status === 'translated') {
    return (
      <ThoughtViewToggle
        view={record.view}
        switchLabel={t('thoughtTranslation.switchLabel')}
        originalLabel={t('thoughtTranslation.original')}
        translationLabel={t('thoughtTranslation.translation')}
        compact
        onSelectOriginal={handleSelectOriginal}
        onSelectTranslation={handleSelectTranslation}
      />
    )
  }

  if (record.status === 'loading') {
    return (
      <Button
        variant="quiet"
        size="xs"
        disabled
        aria-busy="true"
        className="h-5 gap-1 px-1.5 text-[calc(11px*var(--ui-scale))]"
        data-thought-translating=""
      >
        <Spinner className="size-3" />
        <span>{t('thoughtTranslation.translating')}</span>
      </Button>
    )
  }

  return (
    <Button
      variant="quiet"
      size="icon-xs"
      className="size-5.5 text-muted-foreground hover:text-foreground"
      title={t('thoughtTranslation.translate')}
      aria-label={t('thoughtTranslation.translate')}
      data-thought-translate=""
      onClick={handleTranslate}
    >
      <HugeiconsIcon
        icon={LanguageSkillIcon}
        strokeWidth={1.85}
        aria-hidden
        className="size-3.5 shrink-0"
      />
    </Button>
  )
})

/**
 * 渲染智能体思考摘要并支持按需手动翻译与原文/译文切换。
 * 自动翻译由线程 store 触发，不在这里；在步骤卡片内（controlsPlacement="external"）正文顶格紧贴标题栏，
 * 翻译动作由卡片标题栏承载，仅译文态在正文底部轻放来源注脚。
 */
export const ThoughtSummaryView = memo(function ThoughtSummaryView({
  sessionId,
  entryId,
  markdown,
  streaming,
  textLineage,
  maxHeight,
  defaultOpen = false,
  resetKey,
  forceOpenNonce = 0,
  className,
  controlsPlacement = 'inline',
  requester,
}: ThoughtSummaryViewProps) {
  const {
    t,
    record,
    canTranslate,
    showingTranslation,
    translationSource,
    displayedMarkdown,
    handleTranslate,
    handleSelectOriginal,
    handleSelectTranslation,
  } = useThoughtTranslationState({ sessionId, entryId, markdown, streaming, requester })

  const [clampOpen, setClampOpen] = useState(defaultOpen || forceOpenNonce > 0)
  const [everExpanded, setEverExpanded] = useState(defaultOpen || forceOpenNonce > 0)
  const [seenResetKey, setSeenResetKey] = useState(resetKey)
  const [seenDefaultOpen, setSeenDefaultOpen] = useState(defaultOpen)
  const [seenForceNonce, setSeenForceNonce] = useState(forceOpenNonce)
  if (resetKey !== seenResetKey || defaultOpen !== seenDefaultOpen) {
    setSeenResetKey(resetKey)
    setSeenDefaultOpen(defaultOpen)
    const nextOpen = defaultOpen || forceOpenNonce > 0
    setClampOpen(nextOpen)
    if (nextOpen) setEverExpanded(true)
  }
  if (forceOpenNonce !== seenForceNonce) {
    setSeenForceNonce(forceOpenNonce)
    if (forceOpenNonce > 0) {
      setClampOpen(true)
      setEverExpanded(true)
    }
  }
  const handleClampOpenChange = useCallback((next: boolean) => {
    setClampOpen(next)
    if (next) setEverExpanded(true)
  }, [])

  const cardOpen = useContext(ToolCallCardOpenContext)
  // Slice long settled thoughts to a short preview while collapsed behind Clamp so first card
  // expansion does not synchronously parse hundreds of clipped lines.
  const usePreview = !everExpanded && !clampOpen && !streaming && forceOpenNonce === 0
  const preview = useMemo(
    () => (usePreview ? sliceClampedThoughtPreview(displayedMarkdown) : null),
    [usePreview, displayedMarkdown],
  )
  const renderedMarkdown = preview ? preview.markdown : displayedMarkdown
  const hasMore = preview?.truncated ?? false
  const progressive: boolean | 'paused' =
    !usePreview && !streaming && forceOpenNonce === 0
      ? cardOpen && clampOpen
        ? true
        : 'paused'
      : false

  const sourceNode =
    showingTranslation && translationSource ? (
      <span
        data-thought-translated-source=""
        className="min-w-0 truncate text-[calc(11px*var(--ui-scale))] leading-4 text-tertiary"
        title={translationSource}
      >
        {translationSource}
      </span>
    ) : null

  // 独立 ThoughtEntry（无卡片标题栏）下把操作左对齐沉到正文底部，避免顶部出现大片空白
  const inlineFooter =
    controlsPlacement === 'inline' && canTranslate && record.status !== 'error' ? (
      <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
        {record.status === 'translated' ? (
          <ThoughtViewToggle
            view={record.view}
            switchLabel={t('thoughtTranslation.switchLabel')}
            originalLabel={t('thoughtTranslation.original')}
            translationLabel={t('thoughtTranslation.translation')}
            compact={false}
            onSelectOriginal={handleSelectOriginal}
            onSelectTranslation={handleSelectTranslation}
          />
        ) : record.status === 'loading' ? (
          <Button
            variant="quiet"
            size="xs"
            disabled
            aria-busy="true"
            className="-ml-1.5 h-5.5 gap-1 px-1.5 text-caption"
            data-thought-translating=""
          >
            <Spinner className="size-3" />
            <span>{t('thoughtTranslation.translating')}</span>
          </Button>
        ) : (
          <Button
            variant="quiet"
            size="xs"
            className="-ml-1.5 h-5.5 gap-1 px-1.5 text-caption"
            data-thought-translate=""
            onClick={handleTranslate}
          >
            <HugeiconsIcon
              icon={LanguageSkillIcon}
              strokeWidth={1.9}
              aria-hidden
              className="size-3 shrink-0"
            />
            <span>{t('thoughtTranslation.translate')}</span>
          </Button>
        )}
        {sourceNode}
      </span>
    ) : null

  const footerExtra = controlsPlacement === 'external' ? sourceNode : inlineFooter

  return (
    <div
      data-selectable=""
      data-thought-view-mode={showingTranslation ? 'translation' : 'original'}
      className={cn('min-w-0 text-muted-foreground', className)}
    >
      {canTranslate && record.status === 'error' && (
        <div
          role="alert"
          data-thought-error=""
          className="mb-1.5 flex items-center justify-between gap-2 rounded-lg bg-danger-tint px-2.5 py-1.5 text-xs text-danger"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <HugeiconsIcon
              icon={AlertCircleIcon}
              strokeWidth={1.9}
              aria-hidden
              className="size-3.5 shrink-0"
            />
            <span className="min-w-0 break-words">
              {record.error || t('thoughtTranslation.failed')}
            </span>
          </span>
          <Button size="xs" variant="outline" data-thought-retry="" onClick={handleTranslate}>
            {t('common:actions.retry')}
          </Button>
        </div>
      )}
      <SessionIdContext value={sessionId}>
        <EntryIdContext value={entryId}>
          <Clamp
            maxHeight={maxHeight}
            defaultOpen={defaultOpen}
            resetKey={resetKey}
            forceOpenNonce={forceOpenNonce}
            hasMore={hasMore}
            onOpenChange={handleClampOpenChange}
            buttonClassName="-ml-1.5"
            footerExtra={footerExtra}
          >
            <div data-search-body="" className="min-w-0">
              <Markdown
                markdown={renderedMarkdown}
                streaming={showingTranslation ? false : streaming}
                textLineage={showingTranslation || usePreview ? undefined : textLineage}
                progressive={progressive}
                className="markdown-muted markdown-thought"
              />
            </div>
          </Clamp>
        </EntryIdContext>
      </SessionIdContext>
    </div>
  )
})
