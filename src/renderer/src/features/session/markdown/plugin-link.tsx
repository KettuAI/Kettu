import type { ReactNode } from 'react'
import type { PluginLinkCard, PluginLinkCardField, PluginLinkCardFooter } from '@shared/plugin-refs'
import type { PluginViewIcon, PluginViewTone } from '@shared/plugin-views'
import { Avatar, AvatarFallback, AvatarImage } from '@renderer/components/ui/avatar'
import { Badge } from '@renderer/components/ui/badge'
import { Glyph } from '@renderer/features/shell/glyph'
import { Pill, Stat, Title } from '@renderer/features/git/gh-reference'
import { PluginMark } from '@renderer/features/plugin-views/plugin-mark'
import { VIEW_ICONS } from '@renderer/features/plugin-views/icons'
import { cn } from '@renderer/lib/utils'
import { clipLinkTitle, type PluginLink } from './use-plugin-link'

const TONE_TEXT: Record<PluginViewTone, string> = {
  success: 'text-success',
  danger: 'text-danger',
  warning: 'text-warning',
  info: 'text-info',
  neutral: 'text-icon',
}

const TONE_PILL: Record<PluginViewTone, 'open' | 'closed' | 'warning' | 'info' | 'gray'> = {
  success: 'open',
  danger: 'closed',
  warning: 'warning',
  info: 'info',
  neutral: 'gray',
}

const TONE_DOT: Record<PluginViewTone, string> = {
  success: 'bg-success',
  danger: 'bg-danger',
  warning: 'bg-warning',
  info: 'bg-control-on',
  neutral: 'bg-(--text-tertiary)',
}

const TONE_FIELD: Record<PluginViewTone, string> = {
  success: 'font-medium text-(--thread-add)',
  danger: 'font-medium text-(--thread-del)',
  warning: 'font-medium text-warning',
  info: 'font-medium text-control-on',
  neutral: 'text-secondary',
}

function toneOf(card: PluginLinkCard): PluginViewTone {
  return card.badges?.[0]?.tone ?? 'neutral'
}

function initialOf(text: string): string {
  const first = [...text.trim()][0]
  return first ? first.toUpperCase() : '?'
}

/**
 * A plugin reference's text inside its link: its icon in the tone of the first badge, then the
 * agent's own words, or for a bare address the label and the title.
 */
export function PluginReferenceText({
  link,
  bare,
  children,
}: {
  link: PluginLink
  bare: boolean
  children: ReactNode
}) {
  const { card, found } = link
  const icon = card.icon ?? found.link.icon ?? 'link'
  return (
    <>
      <span className="whitespace-nowrap">
        <Glyph
          icon={VIEW_ICONS[icon]}
          size={14}
          className={cn(
            'relative -top-[1.5px] mr-1 inline-block align-middle',
            TONE_TEXT[toneOf(card)],
          )}
        />
        {bare && card.label ? <span className="font-medium">{card.label}</span> : null}
      </span>
      {bare ? (
        <span className={card.label ? 'text-tertiary' : 'font-medium'}>
          {card.label ? ' · ' : ''}
          {clipLinkTitle(card.title)}
        </span>
      ) : (
        children
      )}
    </>
  )
}

function FieldStat({ field }: { field: PluginLinkCardField }) {
  return (
    <Stat>
      <span>{field.label}</span>
      <span
        className={cn(
          field.tone ? TONE_FIELD[field.tone] : 'text-secondary',
          field.mono && 'font-mono text-meta',
        )}
      >
        {field.value}
      </span>
    </Stat>
  )
}

function CardFooterRow({
  footer,
  fallbackImage,
  fields,
  bordered,
}: {
  footer: PluginLinkCardFooter
  fallbackImage?: string | null
  fields?: readonly PluginLinkCardField[]
  bordered: boolean
}) {
  const image = footer.image ?? fallbackImage ?? null
  return (
    <div
      className={cn('flex min-w-0 items-center gap-3', bordered && 'border-t border-subtle pt-2')}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <Avatar aria-hidden className="size-5 after:border-subtle">
          {image && <AvatarImage src={image} alt="" />}
          <AvatarFallback className="bg-subtle text-meta leading-none font-medium text-secondary">
            {initialOf(footer.text)}
          </AvatarFallback>
        </Avatar>
        <span className="min-w-0 truncate text-small">
          <span className="font-medium text-primary">{footer.text}</span>
          {footer.secondary && (
            <span className="ml-2 text-xs text-tertiary">{footer.secondary}</span>
          )}
        </span>
        {footer.tag && (
          <Badge variant="outline" className="h-4 shrink-0 rounded-sm px-1.25 py-0 text-tertiary">
            {footer.tag}
          </Badge>
        )}
      </div>
      {fields && fields.length > 0 && (
        <div className="flex shrink-0 items-center gap-2.5">
          {fields.map((field, i) => (
            <FieldStat key={i} field={field} />
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * Universal structured link card shared by plugins and automatic web link previews.
 * Supports `summary` (default), `grid`, `media-row`, `media-banner` and `reference`
 * (the compact GitHub issue/PR reference card layout).
 */
export function LinkCardView({
  card,
  url,
  sourceTitle,
  headerMark,
  defaultIcon = 'link',
  fallbackFooterImage,
}: {
  card: PluginLinkCard
  url: string
  sourceTitle?: string
  headerMark?: ReactNode
  defaultIcon?: PluginViewIcon
  fallbackFooterImage?: string | null
}) {
  const template = card.template ?? 'summary'
  const [badge, ...others] = card.badges ?? []
  const icon = card.icon ?? defaultIcon
  const headLabel = card.label ?? sourceTitle
  const fields = card.fields ?? []
  const isReference = template === 'reference'
  const compactFooterFields = Boolean(
    card.footer &&
    fields.length > 0 &&
    (isReference || (fields.length <= 2 && template !== 'grid')),
  )

  return (
    <>
      {isReference ? (
        <div className="flex min-w-0 items-center gap-2">
          <Pill tone={badge ? TONE_PILL[badge.tone ?? 'neutral'] : 'gray'}>
            <Glyph icon={VIEW_ICONS[icon]} size={13} className="text-current" />
            {badge?.text}
          </Pill>
          {headLabel && <span className="min-w-0 truncate text-xs text-tertiary">{headLabel}</span>}
          {card.end && (
            <span className="ml-auto shrink-0 text-xs whitespace-nowrap text-tertiary tabular">
              {card.end}
            </span>
          )}
        </div>
      ) : (
        <div className="flex min-w-0 items-center gap-2">
          {badge && (
            <Pill tone={TONE_PILL[badge.tone ?? 'neutral']}>
              <Glyph icon={VIEW_ICONS[icon]} size={13} className="text-current" />
              {badge.text}
            </Pill>
          )}
          <div className="flex min-w-0 items-center gap-1.5">
            {headerMark}
            {headLabel && (
              <span className="min-w-0 truncate font-mono text-meta text-tertiary">
                {headLabel}
              </span>
            )}
          </div>
          {card.end && (
            <span className="ml-auto shrink-0 text-xs whitespace-nowrap text-tertiary tabular">
              {card.end}
            </span>
          )}
        </div>
      )}

      {template === 'media-row' ? (
        <div className="flex items-start gap-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Title url={url} title={card.title} />
            {card.subtitle && (
              <div className="text-xs text-tertiary wrap-anywhere">{card.subtitle}</div>
            )}
            {card.body && (
              <p className="line-clamp-3 text-small leading-snug text-secondary">{card.body}</p>
            )}
          </div>
          {card.media && (
            <div className="size-[68px] shrink-0 overflow-hidden rounded-lg border border-subtle bg-subtle">
              <img
                src={card.media.src}
                alt={card.media.alt ?? ''}
                draggable={false}
                className="size-full object-cover"
              />
            </div>
          )}
        </div>
      ) : (
        <>
          {card.media && (
            <div className="aspect-video w-full overflow-hidden rounded-lg border border-subtle bg-subtle">
              <img
                src={card.media.src}
                alt={card.media.alt ?? ''}
                draggable={false}
                className="size-full object-cover"
              />
            </div>
          )}
          <Title url={url} title={card.title} />
          {card.subtitle && (
            <div className="-mt-1.5 text-xs text-tertiary wrap-anywhere">{card.subtitle}</div>
          )}
          {card.body && (
            <p className="line-clamp-3 text-small leading-snug text-secondary">{card.body}</p>
          )}
        </>
      )}

      {others.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {others.map((other, i) => (
            <span
              key={i}
              className="inline-flex h-5 max-w-40 items-center gap-1.25 rounded-full px-1.75 text-xs text-secondary shadow-[inset_0_0_0_var(--hairline)_var(--border-default)]"
            >
              <span
                aria-hidden
                className={cn('size-1.75 shrink-0 rounded-full', TONE_DOT[other.tone ?? 'neutral'])}
              />
              <span className="truncate">{other.text}</span>
            </span>
          ))}
        </div>
      )}

      {template === 'grid' && fields.length > 0 ? (
        <div className="grid grid-cols-2 gap-x-3 gap-y-1.75 rounded-lg bg-subtle px-2.5 py-2">
          {fields.map((field, i) => (
            <div key={i} className="flex min-w-0 flex-col gap-0.5">
              <span className="truncate text-caption text-tertiary">{field.label}</span>
              <span
                className={cn(
                  'truncate text-xs font-medium',
                  field.tone ? TONE_FIELD[field.tone] : 'text-primary',
                  field.mono && 'font-mono text-meta',
                )}
              >
                {field.value}
              </span>
            </div>
          ))}
        </div>
      ) : (
        !compactFooterFields &&
        fields.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {fields.map((field, i) => (
              <FieldStat key={i} field={field} />
            ))}
          </div>
        )
      )}

      {card.footer && (
        <CardFooterRow
          footer={card.footer}
          fallbackImage={fallbackFooterImage}
          fields={compactFooterFields ? fields : undefined}
          bordered={!isReference}
        />
      )}
    </>
  )
}

/** A plugin reference's card: what it is, its state, what the plugin says of it. */
export function PluginReferenceCard({ link, url }: { link: PluginLink; url: string }) {
  const { card, found } = link
  return (
    <LinkCardView
      card={card}
      url={url}
      sourceTitle={found.source.title}
      headerMark={<PluginMark source={found.source} />}
      defaultIcon={found.link.icon ?? 'link'}
    />
  )
}
