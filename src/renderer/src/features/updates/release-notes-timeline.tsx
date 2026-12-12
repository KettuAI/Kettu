// 跨版本更新日志区间聚合与「新增 / 改进 / 修复」精简分层视图组件。
// 同时服务于重启更新弹窗（compact）与更新日志详情弹窗（detailed）：
// - 按版本号倒序展示区间内各版本，默认展开最新 1~2 版，其余较早版本折叠可点击展开；
// - 每版独立附带跳转 GitHub Release 的「详情」外链；
// - 严格遵循 Kettu 中性表面与语义柔和标签风格，不使用左侧彩色竖条。

import { useMemo, type ComponentProps } from 'react'
import { ArrowDown01Icon, ArrowUpRight01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { Components, ExtraProps } from 'streamdown'
import type { Locale } from '@shared/locale'
import { RELEASES_URL, releaseCompareUrl, releaseUrl, type ReleaseNotes } from '@shared/updates'
import { Markdown } from '@renderer/features/session/markdown'
import {
  filterParsedItems,
  formatReleasePublishedDate,
  parseInlineMarkdown,
  type ParsedReleaseNotes,
  type ReleaseChangeCategory,
  type ReleaseItem,
  type ReleaseNotesFilter,
} from '@renderer/lib/release-notes-parser'
import { cn } from '@renderer/lib/utils'

const CATEGORY_TAG_CLASS: Record<ReleaseChangeCategory, string> = {
  added: 'bg-success-tint text-success',
  improved: 'bg-control-on-tint text-control-on',
  fixed: 'bg-warning-tint text-warning',
}

function isWebUrl(raw: string): boolean {
  const parsed = URL.parse(raw)
  return parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
}

export function InlineReleaseText({ text, externalHint }: { text: string; externalHint: string }) {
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
                className="rounded-[5px] bg-hover px-1.25 py-0.5 font-mono text-[11px] text-(--shell-ink)"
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

/** 精简更新类型标签（新增 / 改进 / 修复），使用语义柔和底色，严禁左侧彩色竖条。 */
export function ReleaseCategoryTag({
  category,
  compact = false,
}: {
  category: ReleaseChangeCategory
  compact?: boolean
}) {
  const { t } = useTranslation('updates')
  const label =
    category === 'added'
      ? t('releaseNotes.tags.added')
      : category === 'improved'
        ? t('releaseNotes.tags.improved')
        : t('releaseNotes.tags.fixed')

  return (
    <span
      data-slot="release-category-tag"
      data-category={category}
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-[5px] font-medium whitespace-nowrap',
        compact
          ? 'h-4.25 min-w-8.5 px-1.25 text-[10.5px] leading-none'
          : 'h-4.75 min-w-9.5 px-1.5 text-[11px] leading-none',
        CATEGORY_TAG_CLASS[category],
      )}
    >
      {label}
    </span>
  )
}

/** 单条精简更新要点行：左侧语义小标签 + 标题与一句话摘要。 */
function ReleaseSummaryRow({
  item,
  locale,
  compact,
  externalHint,
}: {
  item: ReleaseItem
  locale: Locale
  compact: boolean
  externalHint: string
}) {
  const separator = locale === 'zh-CN' ? '：' : ': '
  const hasLead = Boolean(item.lead)
  const hasSummary = Boolean(item.summary)

  return (
    <li
      data-slot="release-summary-item"
      data-category={item.category}
      className={cn(
        'flex items-start gap-2 border-b-[0.5px] border-subtle last:border-b-0',
        compact ? 'py-1.75 text-[12.5px] leading-[1.52]' : 'py-2.25 text-[13px] leading-[1.58]',
      )}
    >
      <span className={cn('shrink-0', compact ? 'mt-[1.5px]' : 'mt-[2px]')}>
        <ReleaseCategoryTag category={item.category} compact={compact} />
      </span>
      <span className="min-w-0 flex-1 text-secondary">
        {hasLead && (
          <>
            <strong className="font-semibold text-(--shell-ink)">
              <InlineReleaseText text={item.lead!} externalHint={externalHint} />
            </strong>
            {hasSummary ? separator : null}
          </>
        )}
        {hasSummary && <InlineReleaseText text={item.summary} externalHint={externalHint} />}
      </span>
    </li>
  )
}

/** 折叠态下在版本卡片标题旁展示的精简计数摘要（如 `2 新增 · 1 改进 · 1 修复`）。 */
function CollapsedCountsMeta({ parsed }: { parsed: ParsedReleaseNotes }) {
  const { t } = useTranslation('updates')
  if (parsed.mode !== 'structured') return null
  const parts: string[] = []
  if (parsed.added.length > 0) {
    parts.push(`${parsed.added.length} ${t('releaseNotes.tags.added')}`)
  }
  if (parsed.improved.length > 0) {
    parts.push(`${parsed.improved.length} ${t('releaseNotes.tags.improved')}`)
  }
  if (parsed.fixed.length > 0) {
    parts.push(`${parsed.fixed.length} ${t('releaseNotes.tags.fixed')}`)
  }
  if (parts.length === 0) return null
  return <span className="truncate text-[11.5px] text-tertiary">{parts.join(' · ')}</span>
}

export interface ReleaseVersionEntry {
  release: ReleaseNotes
  parsed: ParsedReleaseNotes
}

export interface ReleaseRangeTimelineProps {
  entries: readonly ReleaseVersionEntry[]
  locale: Locale
  /** 当前筛选分类；多版本或单版本均生效。 */
  filter?: ReleaseNotesFilter
  /** 当前已展开的版本号集合（仅多版本可折叠时使用）。 */
  expandedVersions: ReadonlySet<string>
  onToggleVersion: (version: string) => void
  /** `compact` 用于更新重启弹窗，`detailed` 用于完整更新日志弹窗。 */
  variant: 'compact' | 'detailed'
  /** 是否因离线/限流回退仅展示部分版本。 */
  partial?: boolean
  /** 区间内是否有超过最大展示上限而被截断的更早版本。 */
  truncated?: boolean
  fromVersion?: string | null
  toVersion: string
}

/**
 * 倒序跨版本区间更新日志视图：
 * - 多版本时默认展开最新 1~2 版，其余版本折叠可点击展开；
 * - 每版独立展示版本号、发布日期与 GitHub Release「详情 ↗」外链；
 * - 统一以「新增 / 改进 / 修复」标签呈现一句话精简摘要。
 */
export function ReleaseRangeTimeline({
  entries,
  locale,
  filter = 'all',
  expandedVersions,
  onToggleVersion,
  variant,
  partial = false,
  truncated = false,
  fromVersion = null,
  toVersion,
}: ReleaseRangeTimelineProps) {
  const { t } = useTranslation('updates')
  const externalHint = t('releaseNotes.openExternalHint')
  const compact = variant === 'compact'
  const isMulti = entries.length > 1
  const markdownComponents = useMemo(
    () => createReleaseMarkdownComponents(externalHint),
    [externalHint],
  )

  const visibleEntries = useMemo(() => {
    if (filter === 'all') return entries
    return entries.filter((entry) => filterParsedItems(entry.parsed, filter).length > 0)
  }, [entries, filter])

  const compareHref =
    fromVersion && fromVersion !== toVersion
      ? releaseCompareUrl(fromVersion, toVersion)
      : RELEASES_URL

  return (
    <div
      data-slot="release-range-timeline"
      data-multi={isMulti ? 'true' : 'false'}
      className={cn('flex flex-col', compact ? 'gap-2' : 'gap-2.5')}
    >
      {visibleEntries.map(({ release, parsed }, index) => {
        const collapsible = isMulti
        // 处于分类筛选态时自动展开匹配的版本，避免匹配结果被折叠隐藏。
        const expanded = !collapsible || filter !== 'all' || expandedVersions.has(release.version)
        const items = filterParsedItems(parsed, filter)
        const publishedLabel = formatReleasePublishedDate(release.publishedAt, locale, compact)
        const isLatest = isMulti && index === 0 && release.version === toVersion
        const versionUrl = release.htmlUrl || releaseUrl(release.version)

        return (
          <section
            key={release.version}
            data-slot="release-version-card"
            data-version={release.version}
            data-expanded={expanded ? 'true' : 'false'}
            className="overflow-hidden rounded-[11px] bg-subtle shadow-[inset_0_0_0_var(--hairline)_var(--border-subtle)]"
          >
            {/* 版本头栏：左侧折叠开关（多版本时）与元信息，右侧独立 GitHub 详情外链 */}
            <div className={cn('flex items-center gap-2', compact ? 'px-3 py-2' : 'px-3.5 py-2.5')}>
              {collapsible ? (
                <button
                  type="button"
                  data-slot="release-version-toggle"
                  aria-expanded={expanded}
                  aria-label={
                    expanded
                      ? t('releaseNotes.collapseVersion', { version: release.version })
                      : t('releaseNotes.expandVersion', { version: release.version })
                  }
                  onClick={() => onToggleVersion(release.version)}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent p-0 text-left outline-none focus-ring"
                >
                  <HugeiconsIcon
                    icon={ArrowDown01Icon}
                    size={13}
                    strokeWidth={2}
                    className={cn(
                      'shrink-0 text-tertiary transition-transform duration-(--duration-frame-rise)',
                      !expanded && '-rotate-90',
                    )}
                  />
                  <span className="shrink-0 font-mono text-[12.5px] leading-none font-semibold text-(--shell-ink)">
                    v{release.version}
                  </span>
                  {isLatest && (
                    <span className="inline-flex h-4.25 shrink-0 items-center rounded-sm bg-control-on-tint px-1.5 text-[10.5px] leading-none font-medium text-control-on">
                      {t('releaseNotes.latestBadge')}
                    </span>
                  )}
                  {!expanded ? (
                    <CollapsedCountsMeta parsed={parsed} />
                  ) : (
                    publishedLabel && (
                      <span className="truncate text-[11.5px] text-tertiary">{publishedLabel}</span>
                    )
                  )}
                </button>
              ) : (
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="shrink-0 font-mono text-[12.5px] leading-none font-semibold text-(--shell-ink)">
                    v{release.version}
                  </span>
                  {publishedLabel && (
                    <span className="truncate text-[11.5px] text-tertiary">{publishedLabel}</span>
                  )}
                </div>
              )}

              <a
                href={versionUrl}
                target="_blank"
                rel="noreferrer"
                title={externalHint}
                aria-label={t('releaseNotes.detailsAria', { version: release.version })}
                data-slot="release-version-details-link"
                className="inline-flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11.5px] leading-none font-medium text-secondary no-underline transition-colors hover:bg-hover hover:text-(--shell-ink) focus-ring"
              >
                <span>{t('releaseNotes.details')}</span>
                <HugeiconsIcon icon={ArrowUpRight01Icon} size={12} strokeWidth={1.8} />
              </a>
            </div>

            {/* 展开内容区：平滑 grid-rows 折叠动画 */}
            <div
              className={cn(
                'grid transition-[grid-template-rows] duration-(--duration-frame-rise) ease-out',
                expanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
              )}
            >
              <div className="overflow-hidden">
                <div
                  className={cn(
                    'border-t-[0.5px] border-subtle bg-surface',
                    compact ? 'px-3 py-1' : 'px-3.5 py-1.5',
                  )}
                >
                  {parsed.mode === 'structured' ? (
                    items.length > 0 ? (
                      <ul className="m-0 list-none p-0">
                        {items.map((item) => (
                          <ReleaseSummaryRow
                            key={item.id}
                            item={item}
                            locale={locale}
                            compact={compact}
                            externalHint={externalHint}
                          />
                        ))}
                      </ul>
                    ) : (
                      <p className="m-0 py-2.5 text-[12px] text-tertiary">
                        {t('releaseNotes.empty', { version: release.version })}
                      </p>
                    )
                  ) : parsed.markdown.trim().length > 0 ? (
                    <div className={cn(compact ? 'py-2' : 'py-2.5')}>
                      <Markdown
                        markdown={parsed.markdown}
                        components={markdownComponents}
                        className={cn(
                          'rn-prose text-primary',
                          compact ? 'text-[12.5px] leading-[1.58]' : 'text-[13px] leading-[1.64]',
                        )}
                      />
                    </div>
                  ) : (
                    <p className="m-0 py-2.5 text-[12px] text-tertiary">
                      {t('releaseNotes.empty', { version: release.version })}
                    </p>
                  )}
                </div>
              </div>
            </div>
          </section>
        )
      })}

      {/* 离线回退部分加载或超过区间上限截断时的克制外链提示 */}
      {(partial || truncated) && fromVersion && (
        <div
          data-slot="release-range-notice"
          className="rounded-[10px] bg-subtle px-3 py-2 text-[11.5px] leading-[1.52] text-secondary"
        >
          {truncated
            ? t('releaseNotes.truncatedNotice', { count: entries.length })
            : t('releaseNotes.partialNotice')}
          <a
            href={compareHref}
            target="_blank"
            rel="noreferrer"
            title={externalHint}
            className="inline-flex items-center gap-0.5 border-b border-strong text-(--shell-ink) no-underline transition-colors hover:border-(--control-on) hover:text-(--control-on)"
          >
            <span>
              {fromVersion !== toVersion
                ? t('releaseNotes.compareLink', { from: fromVersion, to: toVersion })
                : t('releaseNotes.allReleasesLink')}
            </span>
            <HugeiconsIcon icon={ArrowUpRight01Icon} size={11.5} strokeWidth={1.8} />
          </a>
        </div>
      )}
    </div>
  )
}

/** 离线或区间日志尚未返回时用于 UpdateDialog 的轻量兜底卡片，同样展示分层标签与详情外链。 */
export function FallbackHighlightsCard({
  version,
  items,
  locale,
}: {
  version: string
  items: readonly ReleaseItem[]
  locale: Locale
}) {
  const { t } = useTranslation('updates')
  const externalHint = t('releaseNotes.openExternalHint')
  const normalized = version.replace(/^v/i, '')

  return (
    <section
      data-slot="release-fallback-card"
      className="overflow-hidden rounded-[11px] bg-subtle shadow-[inset_0_0_0_var(--hairline)_var(--border-subtle)]"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <span className="font-mono text-[12.5px] leading-none font-semibold text-(--shell-ink)">
          v{normalized}
        </span>
        <a
          href={releaseUrl(normalized)}
          target="_blank"
          rel="noreferrer"
          title={externalHint}
          aria-label={t('releaseNotes.detailsAria', { version: normalized })}
          data-slot="release-version-details-link"
          className="inline-flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11.5px] leading-none font-medium text-secondary no-underline transition-colors hover:bg-hover hover:text-(--shell-ink) focus-ring"
        >
          <span>{t('releaseNotes.details')}</span>
          <HugeiconsIcon icon={ArrowUpRight01Icon} size={12} strokeWidth={1.8} />
        </a>
      </div>
      <div className="border-t-[0.5px] border-subtle bg-surface px-3 py-1">
        <ul className="m-0 list-none p-0">
          {items.map((item) => (
            <ReleaseSummaryRow
              key={item.id}
              item={item}
              locale={locale}
              compact
              externalHint={externalHint}
            />
          ))}
        </ul>
      </div>
    </section>
  )
}
