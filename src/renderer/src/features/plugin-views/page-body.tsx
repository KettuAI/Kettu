// A page a plugin puts together from blocks, drawn with Kettu's own parts. What the user did in a
// block, such as the tab they are on or what they typed, is kept by the block's id, or by its
// place when it has none, so the page can be read again under it.

import { Fragment, memo, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import {
  Alert02Icon,
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  Image01Icon,
  InformationCircleIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type {
  PluginCodeBlock,
  PluginColumnsBlock,
  PluginDisclosureBlock,
  PluginEmptyBlock,
  PluginFieldsBlock,
  PluginFormBlock,
  PluginHeadingBlock,
  PluginImageBlock,
  PluginNoticeBlock,
  PluginPageBlock,
  PluginProgressBlock,
  PluginStatsBlock,
  PluginTabsBlock,
  PluginTextBlock,
} from '@shared/plugin-page'
import type { PluginPageContent, PluginViewTone } from '@shared/plugin-views'
import { Alert, AlertDescription, AlertTitle } from '@renderer/components/ui/alert'
import { Badge } from '@renderer/components/ui/badge'
import { Bar } from '@renderer/components/ui/bar'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@renderer/components/ui/collapsible'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@renderer/components/ui/empty'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { Markdown, type MarkdownProps } from '@renderer/features/session/markdown'
import { CodeFrame } from '@renderer/features/session/markdown/code-frame'
import { Glyph } from '@renderer/features/shell/glyph'
import { duration, percent } from '@renderer/lib/format'
import { useSeconds } from '@renderer/lib/use-now'
import { PluginForm } from './form-body'
import { VIEW_ICONS } from './icons'
import { ListRows, ProgressBar } from './list-rows'
import { PageChart } from './page-chart'
import { PageTable } from './page-table'
import { Value } from './page-values'
import { ActionButtons, Badges, FootActions, ViewGlyph } from './parts'
import { toneFill, TONES } from './tones'
import type { ActionHandle } from './use-plugin-view'
import './plugin-page.css'

function codeOf(children: unknown): string {
  if (typeof children === 'string') return children
  return Array.isArray(children) ? children.map(codeOf).join('') : ''
}

/** Text is words: a fence is its code whatever its language, and a picture is what it is called. */
const TEXT_PARTS: MarkdownProps['components'] = {
  code: ({ className, children }) => (
    <CodeFrame
      code={codeOf(children)}
      language={/language-(\S+)/.exec(className ?? '')?.[1] ?? ''}
      isIncomplete={false}
    />
  ),
  img: ({ alt }) => <>{alt}</>,
}

const Words = memo(function Words({ block }: { block: PluginTextBlock }) {
  return (
    <div className="kpv-text" data-muted={block.muted || undefined} data-selectable="">
      <Markdown markdown={block.text} className="kpv-prose" components={TEXT_PARTS} />
    </div>
  )
})

/** Code as a fence, since only Markdown colours it, with its name over it. */
const Code = memo(function Code({ block }: { block: PluginCodeBlock }) {
  const { code, title, language = '' } = block
  const markdown = useMemo(() => {
    const longest = Math.max(0, ...(code.match(/`+/g) ?? []).map((run) => run.length))
    const fence = '`'.repeat(Math.max(3, longest + 1))
    return `${fence}${language}\n${code}\n${fence}`
  }, [code, language])
  const parts = useMemo<MarkdownProps['components']>(
    () => ({
      code: ({ children }) => (
        <CodeFrame
          code={codeOf(children)}
          language={language}
          isIncomplete={false}
          name={title && <span className="kpv-code__name">{title}</span>}
        />
      ),
    }),
    [language, title],
  )
  return <Markdown markdown={markdown} className="kpv-code select-text" components={parts} />
})

function Heading({ block }: { block: PluginHeadingBlock }) {
  const Tag = `h${block.level + 1}` as 'h2' | 'h3' | 'h4'
  return (
    <div className="kpv-heading" data-level={block.level}>
      <Tag>
        <ViewGlyph icon={block.icon} size={block.level === 1 ? 18 : 16} />
        <span data-selectable="">{block.text}</span>
        <Badges badges={block.badges} />
      </Tag>
      {block.description && <p data-selectable="">{block.description}</p>}
    </div>
  )
}

/** The most tiles beside each other: every one of a few, and even rows of more. */
function tilesInARow(count: number): number {
  if (count <= 5) return count
  return count === 6 || count === 9 ? 3 : count === 10 ? 5 : 4
}

function Stats({ block }: { block: PluginStatsBlock }) {
  return (
    <dl
      className="kpv-stats"
      data-selectable=""
      data-four={block.items.length === 4 || undefined}
      style={{ '--kpv-most': tilesInARow(block.items.length) } as CSSProperties}
    >
      {block.items.map((stat, i) => (
        <div key={i} className="kpv-panel kpv-stat">
          <dt>
            <ViewGlyph icon={stat.icon} size={14} />
            <span title={stat.label}>{stat.label}</span>
          </dt>
          <dd>
            <b className="kpv-num">
              <Value value={stat.value} style={stat} />
            </b>
          </dd>
          {stat.progress && (
            <dd>
              <ProgressBar progress={stat.progress} label={stat.label} />
            </dd>
          )}
          {(stat.change || stat.note) && (
            <dd>
              {stat.change && (
                <Badge variant={TONES[stat.change.tone ?? 'neutral']}>{stat.change.text}</Badge>
              )}
              {stat.note && <small>{stat.note}</small>}
            </dd>
          )}
        </div>
      ))}
    </dl>
  )
}

/** A bar that fills up from one moment to another, or a time that runs on. */
function Running({ block, since }: { block: PluginProgressBlock; since: number }) {
  const now = useSeconds()
  const { label, tone, until } = block
  const spent = Math.max(0, now - since)
  const left = until === undefined ? null : Math.max(0, until - now)
  return (
    <ProgressLine
      block={block}
      figure={duration(left ?? spent)}
      bar={
        until === undefined ? (
          <Bar className="kpv-bar-fill" value={null} style={toneFill(tone)} />
        ) : (
          <ProgressBar
            progress={{ done: Math.min(spent, until - since), total: until - since, tone }}
            label={label}
          />
        )
      }
    />
  )
}

function ProgressLine({
  block,
  figure,
  bar,
}: {
  block: PluginProgressBlock
  figure: string
  bar: ReactNode
}) {
  return (
    <div className="kpv-panel kpv-progress" data-selectable="">
      <div className="kpv-progress__head">
        <span>{block.label}</span>
        <b className="kpv-num">{figure}</b>
      </div>
      {bar}
      {block.note && <small>{block.note}</small>}
    </div>
  )
}

function Progress({ block }: { block: PluginProgressBlock }) {
  if (block.since !== undefined) return <Running block={block} since={block.since} />
  const { done = 0, total = 100, tone, label } = block
  return (
    <ProgressLine
      block={block}
      figure={percent(done / total)}
      bar={<ProgressBar progress={{ done, total, tone }} label={label} />}
    />
  )
}

function Fields({ block }: { block: PluginFieldsBlock }) {
  return (
    <section className="kpv-panel" aria-label={block.title}>
      {block.title && (
        <header className="kpv-panel__head">
          <h3 data-selectable="">{block.title}</h3>
        </header>
      )}
      <dl className="kpv-facts kpv-panel__facts" data-selectable="">
        {block.items.map((item, i) => (
          <Fragment key={i}>
            <dt>{item.label}</dt>
            <dd data-mono={item.mono || undefined}>
              {item.tone ? (
                <Badge variant={TONES[item.tone]}>
                  <Value value={item.value} style={item} />
                </Badge>
              ) : (
                <Value value={item.value} style={item} />
              )}
            </dd>
          </Fragment>
        ))}
      </dl>
    </section>
  )
}

function Picture({ block }: { block: PluginImageBlock }) {
  const { t } = useTranslation('plugin-views')
  const { picture, alt, caption } = block
  return (
    <figure className="kpv-figure">
      {picture?.src ? (
        <img
          src={picture.src}
          width={picture.width}
          height={picture.height}
          alt={alt}
          draggable={false}
        />
      ) : (
        <div className="kpv-figure__none" role="img" aria-label={alt}>
          <Glyph icon={Image01Icon} size={18} />
          <span>{t('image')}</span>
          <small data-selectable="">{alt}</small>
        </div>
      )}
      {caption && <figcaption data-selectable="">{caption}</figcaption>}
    </figure>
  )
}

const NOTICE_ICON: Record<PluginViewTone, typeof Alert02Icon> = {
  neutral: InformationCircleIcon,
  info: InformationCircleIcon,
  success: CheckmarkCircle02Icon,
  warning: Alert02Icon,
  danger: Alert02Icon,
}
const NOTICE_LOOK = {
  neutral: 'default',
  info: 'info',
  success: 'success',
  warning: 'warning',
  danger: 'error',
} as const

interface BlockProps<T> {
  block: T
  handle: ActionHandle
}

function Notice({ block, handle }: BlockProps<PluginNoticeBlock>) {
  const extra = block.id ? { block: block.id } : undefined
  return (
    // Part of the page rather than news, so a screen reader reads it in its turn.
    <Alert variant={NOTICE_LOOK[block.tone]} role="note">
      <HugeiconsIcon icon={NOTICE_ICON[block.tone]} strokeWidth={1.9} aria-hidden />
      {block.title && <AlertTitle data-selectable="">{block.title}</AlertTitle>}
      {block.text && (
        <AlertDescription className="whitespace-pre-line" data-selectable="">
          {block.text}
        </AlertDescription>
      )}
      {block.actions && (
        <div className="kpv-buttons col-start-2 mt-2">
          <ActionButtons actions={block.actions} handle={handle} extra={extra} />
        </div>
      )}
    </Alert>
  )
}

/** Parts of which one shows; one that was opened stays in the page, with what was typed there. */
function PageTabs({ block, handle }: BlockProps<PluginTabsBlock>) {
  const { tabs } = block
  const [picked, setPicked] = useState(tabs[0]!.id)
  const [opened, setOpened] = useState<readonly string[]>([picked])
  const current = tabs.some((tab) => tab.id === picked) ? picked : tabs[0]!.id
  return (
    <Tabs
      className="kpv-tabs"
      value={current}
      onValueChange={(next: string) => {
        setPicked(next)
        setOpened((was) => (was.includes(next) ? was : [...was, next]))
      }}
    >
      <div className="kpv-tabs__scroll">
        <TabsList>
          {tabs.map((tab) => (
            <TabsTrigger key={tab.id} value={tab.id}>
              {tab.icon && <Glyph icon={VIEW_ICONS[tab.icon]} size={14} />}
              {tab.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </div>
      {tabs.map((tab) => (
        <TabsContent
          key={tab.id}
          value={tab.id}
          keepMounted={opened.includes(tab.id)}
          className="kpv-blocks"
        >
          <Blocks blocks={tab.blocks} handle={handle} />
        </TabsContent>
      ))}
    </Tabs>
  )
}

function Columns({ block, handle }: BlockProps<PluginColumnsBlock>) {
  const shares = block.columns.map(({ width }) => `minmax(0, ${width}fr)`).join(' ')
  return (
    <div
      className="kpv-columns"
      data-many={block.columns.length > 2 || undefined}
      style={{ '--kpv-shares': shares } as CSSProperties}
    >
      {block.columns.map((column, i) => (
        <div key={i} className="kpv-blocks">
          <Blocks blocks={column.blocks} handle={handle} />
        </div>
      ))}
    </div>
  )
}

function PageForm({ block, handle }: BlockProps<PluginFormBlock>) {
  // A form starts over once it was sent; until then what was typed stays, however often the page
  // is read.
  const [sent, setSent] = useState(0)
  return (
    <section className="kpv-section" aria-label={block.title}>
      {block.title && (
        <h3 className="kpv-section__title" data-selectable="">
          {block.title}
        </h3>
      )}
      <PluginForm
        key={sent}
        fields={block.fields}
        submit={block.submit}
        actions={block.actions}
        block={block.id}
        handle={handle}
        onSent={() => setSent((n) => n + 1)}
      />
    </section>
  )
}

function Disclosure({ block, handle }: BlockProps<PluginDisclosureBlock>) {
  const [open, setOpen] = useState(block.open === true)
  const [opened, setOpened] = useState(open)
  return (
    <Collapsible
      className="kpv-more"
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next) setOpened(true)
      }}
    >
      <CollapsibleTrigger className="kpv-more__head focus-ring">
        <Glyph icon={ArrowRight01Icon} size={14} />
        <ViewGlyph icon={block.icon} size={15} />
        <span>{block.title}</span>
        {block.note && <small>{block.note}</small>}
      </CollapsibleTrigger>
      <CollapsibleContent keepMounted={opened} className="kpv-blocks kpv-more__body">
        <Blocks blocks={block.blocks} handle={handle} />
      </CollapsibleContent>
    </Collapsible>
  )
}

function Nothing({ block, handle }: BlockProps<PluginEmptyBlock>) {
  const extra = block.id ? { block: block.id } : undefined
  return (
    <Empty className="kpv-panel kpv-panel__empty">
      <EmptyHeader>
        {block.icon && (
          <EmptyMedia variant="icon">
            <Glyph icon={VIEW_ICONS[block.icon]} size={20} />
          </EmptyMedia>
        )}
        <EmptyTitle data-selectable="">{block.title}</EmptyTitle>
        {block.description && (
          <EmptyDescription data-selectable="">{block.description}</EmptyDescription>
        )}
      </EmptyHeader>
      {block.actions && (
        <EmptyContent className="flex-row flex-wrap justify-center">
          <ActionButtons actions={block.actions} handle={handle} extra={extra} />
        </EmptyContent>
      )}
    </Empty>
  )
}

const Block = memo(function Block({ block, handle }: BlockProps<PluginPageBlock>) {
  switch (block.type) {
    case 'heading':
      return <Heading block={block} />
    case 'text':
      return <Words block={block} />
    case 'stats':
      return <Stats block={block} />
    case 'progress':
      return <Progress block={block} />
    case 'chart':
      return <PageChart block={block} />
    case 'table':
      return <PageTable block={block} handle={handle} />
    case 'list':
      return (
        <section className="kpv-panel" aria-label={block.title}>
          {block.title && (
            <header className="kpv-panel__head" data-line="">
              <h3 data-selectable="">{block.title}</h3>
            </header>
          )}
          <ListRows
            rows={block.rows}
            groups={block.groups}
            truncated={block.truncated}
            empty={block.empty}
            block={block.id}
            handle={handle}
          />
        </section>
      )
    case 'fields':
      return <Fields block={block} />
    case 'image':
      return <Picture block={block} />
    case 'code':
      return <Code block={block} />
    case 'notice':
      return <Notice block={block} handle={handle} />
    case 'tabs':
      return <PageTabs block={block} handle={handle} />
    case 'columns':
      return <Columns block={block} handle={handle} />
    case 'form':
      return <PageForm block={block} handle={handle} />
    case 'buttons':
      return (
        <div className="kpv-buttons">
          <ActionButtons
            actions={block.actions}
            handle={handle}
            extra={block.id ? { block: block.id } : undefined}
          />
        </div>
      )
    case 'disclosure':
      return <Disclosure block={block} handle={handle} />
    case 'divider':
      return <hr className="kpv-divider" />
    case 'empty':
      return <Nothing block={block} handle={handle} />
    default:
      // A host newer than this window may send a block it does not draw.
      return null
  }
})

function Blocks({ blocks, handle }: { blocks: PluginPageBlock[]; handle: ActionHandle }) {
  return (
    <>
      {blocks.map((block, i) => (
        <Block key={block.id ?? `${i}:${block.type}`} block={block} handle={handle} />
      ))}
    </>
  )
}

export function PageBody({ view, handle }: { view: PluginPageContent; handle: ActionHandle }) {
  return (
    <div className="kpv-doc">
      <div className="kpv-blocks">
        <Blocks blocks={view.blocks} handle={handle} />
      </div>
      <FootActions actions={view.actions} handle={handle} />
    </div>
  )
}
