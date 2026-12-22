import { useCallback, useMemo, useState, type ComponentProps } from 'react'
import {
  BrowserIcon,
  BubbleChatIcon,
  CloudUploadIcon,
  ComputerPhoneSyncIcon,
  ComputerTerminal01Icon,
  Folder01Icon,
  GitBranchIcon,
  Globe02Icon,
  InboxDownloadIcon,
  KanbanIcon,
  LayoutLeftIcon,
  MessageMultiple01Icon,
  PackageIcon,
  PaintBoardIcon,
  PieChartIcon,
  PlugSocketIcon,
  RefreshIcon,
  RoboticIcon,
  Settings02Icon,
  SparklesIcon,
  StackStarIcon,
  Store01Icon,
  TimeScheduleIcon,
  WorkflowSquare03Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { Components, ExtraProps } from 'streamdown'
import {
  groupReleaseItemsByArea,
  parseInlineMarkdown,
  type ReleaseAreaId,
  type ReleaseChangeCategory,
  type ReleaseItem,
} from '@shared/release-notes-parser'
import { Markdown } from '@renderer/features/session/markdown'
import { cn } from '@renderer/lib/utils'
import { isWebUrl, type ReleaseNotesView } from './release-notes-view'
import './release-notes.css'

/** Each area's icon, the one its page, pane or Settings section uses. */
const AREA_ICONS: Readonly<Record<ReleaseAreaId, IconSvgElement>> = {
  'model-api': PlugSocketIcon,
  agents: SparklesIcon,
  settings: Settings02Icon,
  remote: ComputerPhoneSyncIcon,
  updates: RefreshIcon,
  harness: PackageIcon,
  appearance: PaintBoardIcon,
  sessions: MessageMultiple01Icon,
  composer: BubbleChatIcon,
  sidebar: LayoutLeftIcon,
  overview: KanbanIcon,
  bots: RoboticIcon,
  routines: TimeScheduleIcon,
  workflows: WorkflowSquare03Icon,
  marketplace: Store01Icon,
  artifacts: StackStarIcon,
  files: Folder01Icon,
  browser: Globe02Icon,
  terminal: ComputerTerminal01Icon,
  git: GitBranchIcon,
  import: InboxDownloadIcon,
  sync: CloudUploadIcon,
  usage: PieChartIcon,
  'web-client': BrowserIcon,
}

const SECTION_ORDER: readonly ReleaseChangeCategory[] = ['added', 'improved', 'fixed']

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

export function ReleaseNotesSkeleton({
  english,
  compactHeight,
}: {
  english: boolean
  compactHeight: boolean
}) {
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

/**
 * One release's notes: the optional highlight card, then New / Improved / Fixed sections with the
 * area column, or the Markdown when the notes cannot be split into sections.
 */
export function ReleaseNotesContent({
  notes,
  version,
  english,
  highlightImageUrl,
  onImageLoad,
}: {
  notes: ReleaseNotesView
  version: string
  english: boolean
  highlightImageUrl: string | null
  onImageLoad?: () => void
}) {
  const { t } = useTranslation('updates')
  const externalHint = t('releaseNotes.openExternalHint')
  const prHint = useCallback((number: number) => t('releaseNotes.openPrHint', { number }), [t])
  const fallbackMarkdownComponents = useMemo(
    () => createFallbackMarkdownComponents(externalHint),
    [externalHint],
  )
  const [brokenImageUrl, setBrokenImageUrl] = useState<string | null>(null)
  const shownImageUrl =
    highlightImageUrl && highlightImageUrl !== brokenImageUrl ? highlightImageUrl : null

  if (notes.mode !== 'structured') {
    return notes.markdown.trim().length > 0 ? (
      <div className="rn-md" data-slot="release-notes-markdown">
        <Markdown markdown={notes.markdown} components={fallbackMarkdownComponents} />
      </div>
    ) : (
      <p className="rn-empty">{t('releaseNotes.empty', { version })}</p>
    )
  }

  const sectionItems = (kind: ReleaseChangeCategory): readonly ReleaseItem[] => {
    switch (kind) {
      case 'added':
        return notes.added
      case 'improved':
        return notes.improved
      case 'fixed':
        return notes.fixed
    }
  }

  return (
    <>
      {notes.highlight && (
        <article
          data-slot="release-notes-highlight"
          className={cn('rn-hl', !shownImageUrl && 'rn-hl--text')}
        >
          <div className="rn-hl__t">
            <p className="rn-hl__k">{t('releaseNotes.highlightKicker')}</p>
            <h3>
              <ReleaseInlineText text={notes.highlight.title} externalHint={externalHint} />
            </h3>
            {notes.highlight.line && (
              <p className="rn-hl__line">
                <ReleaseInlineText text={notes.highlight.line} externalHint={externalHint} />
              </p>
            )}
          </div>
          {shownImageUrl && (
            <div className="rn-hl__img" data-slot="release-notes-highlight-image">
              <img
                src={shownImageUrl}
                alt=""
                draggable={false}
                onLoad={onImageLoad}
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
          items={sectionItems(kind)}
          showAreas={notes.hasAreas}
          english={english}
          heading={t(`releaseNotes.sections.${kind}`)}
          externalHint={externalHint}
          prHint={prHint}
        />
      ))}
    </>
  )
}
