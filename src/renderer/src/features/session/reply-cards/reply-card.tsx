import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  ArrowDown01Icon,
  ArrowExpand01Icon,
  BarChartIcon,
  LayoutTable01Icon,
  LinkSquare02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { ARTIFACT_TITLE_CHARS } from '@shared/artifacts'
import type { SavedCardTable } from '@shared/market-card-calls'
import { findCard } from '@shared/market-cards'
import {
  fallsBackToTable,
  isBuiltInReplyCardKind,
  listOf,
  parseReplyCard,
  replyCardMarkdown,
  toNumber,
  unitOf,
  type ReplyCard,
} from '@shared/reply-cards'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { ErrorBoundary } from '@renderer/components/ui/error-boundary'
import { toast } from '@renderer/components/ui/toast'
import { resolveSessionSidePanel } from '@renderer/features/shell/session-side-panel'
import { errorMessage, host } from '@renderer/lib/host'
import { artifactListShown, artifactStanding, useArtifactsStore } from '@renderer/stores/artifacts'
import {
  rememberCard,
  rememberKeptCard,
  useReplyCardsStore,
  type CardMemory,
  type CardValue,
} from '@renderer/stores/reply-cards'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openArtifact, openArtifactTab } from '@renderer/stores/view'
import { BlockAction, BlockCopy } from '../markdown/block-frame'
import { EntryIdContext } from '../media/grants'
import { answerOf, useSaidAfter, WAITS } from './answers'
import { AppCard } from './app'
import { Ask } from './ask'
import { CardContext, useCard, type CardPlace } from './card-context'
import { Chart } from './chart'
import { Checks, ChecksSum } from './checks'
import { Choice } from './choice'
import { Code, PlainCode } from './code'
import { Compare } from './compare'
import { Draft } from './draft'
import { useDraftName } from './draft-names'
import { Facts } from './facts'
import { Files, FilesTotal } from './files'
import { Form } from './form'
import { Gallery } from './gallery'
import { Links } from './links'
import { MarketCard } from './market'
import { useInstalledCard, useReplyCards } from './market-hooks'
import { useCardSize, useMeasure } from './measure'
import { CardText, Icon, StateIcon, Wait } from './parts'
import { CardOrigin, SaveAsCard } from './own-card'
import { Points } from './points'
import { columnKinds, draftBody, readFiles, stepStates } from './readers'
import { sendFromCard } from './send'
import { showNumber } from './series'
import { Stats } from './stats'
import { Steps } from './steps'
import { DataTable, type RichTableCells } from './table'
import { Timeline, TimelineTotal } from './timeline'
import { Todo } from './todo'
import { Usage } from './usage'
import { useTicked } from './use-ticked'

export interface ReplyCardProps {
  /** The card the fence names, as `replyCardName` reads it. */
  name: string
  source: string
  done: boolean
  /** The session of the reply it stands in; null elsewhere, where it only shows. */
  sessionId: string | null
  /** Shown as its title over a table, as while the user has cards off. */
  plain?: boolean
  /** The page that draws it, to show a card that is not installed. */
  page?: string
}

const NO_MEMORY: CardMemory = {}

/** A short name for a card's text, which with its reply tells it from every other card. */
function textKey(text: string): string {
  let hash = 5381
  for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 33) ^ text.charCodeAt(i)) | 0
  return `${text.length.toString(36)}-${(hash >>> 0).toString(36)}`
}

/**
 * A card of an agent's reply. It is drawn while its block is written, row by row; its buttons and
 * tools come once it is whole. A card that cannot be drawn is its table, and what holds no table
 * is its text, so nothing the agent wrote is ever lost.
 */
export default function ReplyCardView({
  name,
  source,
  done,
  sessionId,
  plain = false,
  page,
}: ReplyCardProps) {
  const cards = useReplyCards(sessionId, !plain && !isBuiltInReplyCardKind(name))
  const card = useMemo(
    () => parseReplyCard(name, source, done, (said) => findCard(cards ?? [], said)?.ref ?? null),
    [name, source, done, cards],
  )
  const entryId = useContext(EntryIdContext)
  const ownId = useId()
  // Rows and marks move in only on a card seen being written, not each time it scrolls into view.
  const [live] = useState(!done)
  const key = done
    ? `${sessionId ?? ownId}\0${entryId ?? ''}\0${name}\0${textKey(source)}`
    : `${ownId}\0writing`
  return (
    <ErrorBoundary
      label="reply-card"
      resetKey={source}
      fallback={() => <PlainText lines={source.split('\n')} />}
    >
      {card.type === 'draft' && !plain ? (
        <DraftCardSection
          card={card}
          name={name}
          source={source}
          memoryKey={key}
          sessionId={sessionId}
          entryId={entryId}
          live={live}
          plain={plain}
          page={page}
        />
      ) : (
        <CardSection
          card={card}
          artifactSource={{
            name,
            source,
            ...(card.type === 'table' && card.head
              ? { table: { head: card.head, rows: card.rows } }
              : {}),
          }}
          memoryKey={key}
          sessionId={sessionId}
          entryId={entryId}
          live={live}
          plain={plain}
          page={page}
        />
      )}
    </ErrorBoundary>
  )
}

export interface ReplyTableCardProps {
  head: string[]
  rows: string[][]
  rich: RichTableCells
  done: boolean
  sessionId: string
}

/** An ordinary Markdown table of a reply drawn in the look of a `table` card. */
export function ReplyTableCard({ head, rows, rich, done, sessionId }: ReplyTableCardProps) {
  const card = useMemo<ReplyCard>(
    () => ({ type: 'table', set: {}, outs: [], head, rows, text: null, raw: null, done }),
    [head, rows, done],
  )
  const entryId = useContext(EntryIdContext)
  const ownId = useId()
  const [live] = useState(!done)
  const source = useMemo(
    () => `${head.join('\t')}\n${rows.map((row) => row.join('\t')).join('\n')}`,
    [head, rows],
  )
  const key = done
    ? `${sessionId}\0${entryId ?? ''}\0md-table\0${textKey(source)}`
    : `${ownId}\0writing`
  const artifactSource = useMemo<CardArtifactSource>(
    () => ({ name: 'table', table: { head, rows } }),
    [head, rows],
  )
  return (
    <ErrorBoundary
      label="reply-card"
      resetKey={source}
      fallback={() => <PlainText lines={rows.map((row) => row.join(' · '))} />}
    >
      <CardSection
        card={card}
        rich={rich}
        artifactSource={artifactSource}
        memoryKey={key}
        sessionId={sessionId}
        entryId={entryId}
        live={live}
        plain={false}
      />
    </ErrorBoundary>
  )
}

function PlainText({ lines }: { lines: readonly string[] }) {
  return (
    <div data-block-frame="" data-error-boundary="" className="rc rc-text" data-card="text">
      {lines.map((line, i) => (line.trim() === '' ? null : <p key={i}>{line}</p>))}
    </div>
  )
}

function usePlace(
  memoryKey: string,
  sessionId: string | null,
  entryId: string | null,
  box: RefObject<HTMLElement | null>,
  large: boolean,
  page: string | null,
): CardPlace {
  const { width, narrow, scale, family } = useCardSize(box)
  const measure = useMeasure(family)
  const memory = useReplyCardsStore((s) => s.byKey[memoryKey]) ?? NO_MEMORY
  const remember = useCallback(
    (change: Partial<CardMemory>) => rememberCard(memoryKey, change),
    [memoryKey],
  )
  const keep = useCallback(
    (options: { value: unknown; title: string; done: boolean; userInitiated: boolean }) =>
      rememberKeptCard(memoryKey, { sessionId, ...options }),
    [memoryKey, sessionId],
  )
  const send = useCallback(
    (text: string, shown: string | null, deliveredValues?: Readonly<Record<string, CardValue>>) => {
      if (sessionId !== null) sendFromCard(sessionId, memoryKey, text, shown, deliveredValues)
    },
    [sessionId, memoryKey],
  )
  return useMemo(
    () => ({
      sessionId,
      entryId,
      width,
      narrow,
      large,
      scale,
      measure,
      memory,
      remember,
      keep,
      send,
      page,
    }),
    [sessionId, entryId, width, narrow, large, scale, measure, memory, remember, keep, send, page],
  )
}

function DraftCardSection({
  card,
  name,
  source,
  memoryKey,
  sessionId,
  entryId,
  live,
  plain,
  page,
}: {
  card: ReplyCard
  name: string
  source: string
  memoryKey: string
  sessionId: string | null
  entryId: string | null
  live: boolean
  plain: boolean
  page?: string
}) {
  const { t } = useTranslation('session')
  const draftName = useDraftName(source, sessionId, entryId, t)
  return (
    <CardSection
      card={card}
      artifactSource={{ name, source }}
      memoryKey={memoryKey}
      sessionId={sessionId}
      entryId={entryId}
      live={live}
      plain={plain}
      page={page}
      draftName={draftName}
    />
  )
}

interface CardArtifactSource {
  name: string
  source?: string
  table?: SavedCardTable
}

function CardSection({
  card,
  rich,
  artifactSource,
  memoryKey,
  sessionId,
  entryId,
  live,
  plain,
  large = false,
  page = null,
  draftName = null,
}: {
  card: ReplyCard
  rich?: RichTableCells
  artifactSource?: CardArtifactSource
  memoryKey: string
  sessionId: string | null
  entryId: string | null
  live: boolean
  plain: boolean
  page?: string | null
  /** In the dialog, where it has the room of the window and no tools of its own. */
  large?: boolean
  draftName?: string | null
}) {
  const { t } = useTranslation('session')
  const box = useRef<HTMLElement>(null)
  const place = usePlace(memoryKey, sessionId, entryId, box, large, page)
  const { memory, remember } = place
  const said = useSaidAfter(!plain && WAITS.has(card.type) ? sessionId : null, entryId)
  const answer = plain ? null : (memory.sent ?? answerOf(card, said, t, draftName))
  const folded = answer !== null && !memory.open && !large && !plain && card.done
  const [enlarged, setEnlarged] = useState(false)
  if (card.text) {
    if (card.text.length === 0 && !card.set.title) return null
    return (
      <section
        ref={box}
        data-block-frame=""
        className="rc"
        data-card="text"
        data-framed={!plain || undefined}
      >
        <CardContext value={place}>
          {card.set.title && (
            <header className="rc-head">
              <h4>
                <CardText>{card.set.title}</CardText>
              </h4>
            </header>
          )}
          <div className="rc-text">
            {card.text.map((line, i) => (
              <p key={i}>
                <CardText>{line.replace(/^#+\s+/, '')}</CardText>
              </p>
            ))}
          </div>
        </CardContext>
      </section>
    )
  }
  const type = plain ? 'plain' : card.type
  return (
    <section
      ref={box}
      data-block-frame={large ? undefined : ''}
      className="rc"
      data-card={type.includes('/') ? 'market' : type}
      data-framed={(type !== 'stats' && !plain && !large) || undefined}
      data-narrow={place.narrow || undefined}
      data-live={live || undefined}
      data-folded={folded || undefined}
      data-waits={WAITS.has(type) || undefined}
      aria-label={card.set.title}
    >
      <CardContext value={place}>
        {folded ? (
          <Settled card={card} answer={answer} onOpen={() => remember({ open: true })} />
        ) : (
          <>
            {!large && (plain || card.type !== 'ask') && (
              <Head
                card={card}
                plain={plain}
                onFold={answer !== null ? () => remember({ open: false }) : undefined}
                onEnlarge={() => setEnlarged(true)}
              />
            )}
            <Body
              card={card}
              rich={rich}
              plain={plain}
              draftName={draftName}
              onFold={answer !== null ? () => remember({ open: false }) : undefined}
            />
            {card.set.note && !WAITS.has(type) && (
              <p className="rc-note">
                <CardText>{card.set.note}</CardText>
              </p>
            )}
          </>
        )}
      </CardContext>
      {enlarged && (
        <Dialog open onOpenChange={setEnlarged}>
          <DialogContent
            showCloseButton
            className="rc-large sm:max-w-[min(1080px,calc(100vw-64px))]"
          >
            <DialogHeader>
              <DialogTitle>
                {card.set.title ? <CardText>{card.set.title}</CardText> : t('cards.enlarged')}
              </DialogTitle>
              <DialogDescription className="sr-only">{t('cards.enlarged')}</DialogDescription>
            </DialogHeader>
            <CardSection
              card={card}
              rich={rich}
              memoryKey={memoryKey}
              sessionId={sessionId}
              entryId={entryId}
              live={false}
              plain={plain}
              page={page}
              draftName={draftName}
              large
            />
            {sessionId !== null && card.done && artifactSource && (
              <SaveCardArtifactFooter
                sessionId={sessionId}
                source={artifactSource}
                title={titleOf(card, t)}
                artifactId={memory.artifactId}
                onSaved={(id) => remember({ artifactId: id })}
                onDone={() => setEnlarged(false)}
              />
            )}
          </DialogContent>
        </Dialog>
      )}
    </section>
  )
}

function clampTitleUtf16(raw: string | undefined): string {
  if (!raw) return ''
  const clean = raw.replace(/[\r\n\t]+/g, ' ').trim()
  if (clean.length <= ARTIFACT_TITLE_CHARS) return clean
  let cut = clean.slice(0, ARTIFACT_TITLE_CHARS)
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return cut.trim()
}

function SaveCardArtifactFooter({
  sessionId,
  source,
  title,
  artifactId,
  onSaved,
  onDone,
}: {
  sessionId: string
  source: CardArtifactSource
  title: string | undefined
  artifactId: string | undefined
  onSaved: (id: string) => void
  onDone: () => void
}) {
  const { t } = useTranslation('session')
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const hasProject = useSessionsStore((s) => {
    const summary = s.byId[sessionId]
    return summary ? !summary.scratch && Boolean(summary.projectPath) : true
  })
  const liveArtifactId = useArtifactsStore((s) => {
    if (!artifactId) return undefined
    const standing = artifactStanding(s, artifactId)
    return standing === 'deleted' || standing === 'erased' || standing === 'hidden'
      ? undefined
      : artifactId
  })

  useEffect(() => {
    if (!artifactId) return
    artifactListShown(true)
    return () => artifactListShown(false)
  }, [artifactId])

  if (!hasProject) return null

  const openSaved = (id: string) => {
    const panel = resolveSessionSidePanel(sessionId)
    if (panel) openArtifactTab(panel, id)
    else openArtifact(id)
    onDone()
  }

  const handleClick = async () => {
    if (liveArtifactId) {
      openSaved(liveArtifactId)
      return
    }
    if (savingRef.current) return
    savingRef.current = true
    setSaving(true)
    try {
      const cleanTitle = clampTitleUtf16(title)
      const result = await host('cards.saveArtifact', {
        sessionId,
        name: source.name,
        ...(source.source !== undefined ? { source: source.source } : {}),
        ...(source.table !== undefined ? { table: source.table } : {}),
        ...(cleanTitle ? { title: cleanTitle } : {}),
      })
      onSaved(result.id)
      openSaved(result.id)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  return (
    <DialogFooter>
      <Button variant="outline" size="md" disabled={saving} onClick={() => void handleClick()}>
        <HugeiconsIcon icon={LinkSquare02Icon} strokeWidth={1.9} data-icon="inline-start" />
        {liveArtifactId
          ? t('cards.openArtifact')
          : saving
            ? t('cards.savingArtifact')
            : t('cards.saveArtifact')}
      </Button>
    </DialogFooter>
  )
}

/** A card the user answered, in one line. */
function Settled({
  card,
  answer,
  onOpen,
}: {
  card: ReplyCard
  answer: string
  onOpen: () => void
}) {
  const { t } = useTranslation('session')
  return (
    <div className="rc-settled">
      <StateIcon state={answer === '' ? 'wait' : 'ok'} size={16} />
      <span>{titleOf(card, t) ?? ''}</span>
      <b title={answer || undefined}>{answer || t('cards.passed')}</b>
      <button type="button" className="rc-more" aria-expanded={false} onClick={onOpen}>
        {t('cards.expand')}
        <Icon icon={ArrowDown01Icon} size={13} />
      </button>
    </div>
  )
}

function titleOf(
  card: ReplyCard,
  t: ReturnType<typeof useTranslation<'session'>>['t'],
): string | undefined {
  if (card.set.title) return card.set.title
  if (!card.done) return undefined
  if (card.type === 'files') return t('cards.files.title', { count: readFiles(card).length })
  if (card.type === 'todo') return t('cards.todo.title', { count: card.rows.length })
  if (card.type === 'draft') return card.set.subject
  return undefined
}

/** What stands at the right of the title, where the tools come on hover. */
function Aside({ card }: { card: ReplyCard }): ReactNode {
  const { t } = useTranslation('session')
  if (card.type === 'code') return card.set.file ? <code>{card.set.file}</code> : null
  if (!card.done) return null
  switch (card.type) {
    case 'steps': {
      const states = stepStates(card)
      return `${states.filter((state) => state === 'ok').length} / ${states.length}`
    }
    case 'checks':
      return <ChecksSum card={card} beside />
    case 'files':
      return <FilesTotal card={card} />
    case 'timeline':
      return <TimelineTotal card={card} />
    case 'gallery':
      return card.rows.length > 1 ? t('cards.gallery.count', { count: card.rows.length }) : null
    case 'todo':
      return <TodoCount card={card} />
    default:
      return null
  }
}

function TodoCount({ card }: { card: ReplyCard }) {
  const [ticked] = useTicked(card)
  return `${ticked.length} / ${card.rows.length}`
}

/** The table of a chart as a chart, or null when it holds no column of numbers. */
function chartOf(card: ReplyCard): ReplyCard | null {
  if (!card.head || card.rows.length < 2) return null
  const column = columnKinds(card).findIndex(
    (kind, i) => i > 0 && (kind === 'number' || kind === 'bar'),
  )
  if (column < 0) return null
  return {
    ...card,
    type: 'chart',
    head: [card.head[0]!, card.head[column]!],
    rows: card.rows.map((row) => [row[0] ?? '', row[column] ?? '']),
    set: { unit: unitOf(card.rows[0]![column]) },
  }
}

/** The card with its bare numbers as its chart writes them. */
function withUnits(card: ReplyCard): ReplyCard {
  const show = showNumber(card)
  return {
    ...card,
    rows: card.rows.map((row) =>
      row.map((cell, i) =>
        i > 0 && /^[-−]?[\d,]*\.?\d+$/.test(cell) ? show(toNumber(cell)) : cell,
      ),
    ),
  }
}

const NO_TOOLS: ReadonlySet<string> = new Set(['choice', 'ask', 'form', 'todo', 'draft'])

function Head({
  card,
  plain,
  onFold,
  onEnlarge,
}: {
  card: ReplyCard
  plain: boolean
  onFold: (() => void) | undefined
  onEnlarge: () => void
}) {
  const { t } = useTranslation('session')
  const { memory, remember, sessionId, entryId, page } = useCard()
  const from = useInstalledCard(sessionId, entryId, plain ? '' : card.type)
  const drawn = from?.enabled === true || page !== null
  const title = titleOf(card, t)
  const awaitsTitle = !title && !card.done && !(card.type === 'table' && card.head !== null)
  const tools = card.done && (plain || !NO_TOOLS.has(card.type))
  const asChart = !plain && card.type === 'table' ? chartOf(card) : null
  const views =
    drawn ||
    (!plain &&
      !fallsBackToTable(card) &&
      ((['chart', 'stats'].includes(card.type) && card.head !== null) || Boolean(asChart)))
  const shows = memory.view ?? (card.type === 'table' ? 'table' : 'chart')
  const other = drawn ? t('cards.market.show') : t('cards.showChart')
  const aside = plain ? (
    card.type === 'code' && card.set.file ? (
      <code>{card.set.file}</code>
    ) : null
  ) : (
    <Aside card={card} />
  )
  return (
    <header className="rc-head" data-bare={(!title && !awaitsTitle) || undefined}>
      <h4>{title ? <CardText>{title}</CardText> : awaitsTitle ? <Wait width="180px" /> : null}</h4>
      <span className="rc-head-aside">{aside}</span>
      {onFold && (
        <button type="button" className="rc-more" aria-expanded onClick={onFold}>
          {t('cards.less')}
          <Icon icon={ArrowDown01Icon} size={13} />
        </button>
      )}
      {tools && (
        <div className="rc-tools">
          {from && sessionId !== null && <CardOrigin card={from} sessionId={sessionId} />}
          {!plain && card.type === 'app' && sessionId !== null && <SaveAsCard card={card} />}
          {views && (
            <BlockAction
              label={shows === 'chart' ? t('cards.showTable') : other}
              onClick={() => remember({ view: shows === 'chart' ? 'table' : 'chart' })}
            >
              <HugeiconsIcon
                icon={shows === 'chart' ? LayoutTable01Icon : BarChartIcon}
                strokeWidth={1.9}
                aria-hidden
              />
            </BlockAction>
          )}
          {(card.type !== 'app' || plain) && (
            <BlockCopy
              label={t('cards.copy')}
              text={() =>
                (card.type === 'code' || card.type === 'app') && card.raw
                  ? card.raw.trim()
                  : card.type === 'draft'
                    ? draftBody(card)
                    : replyCardMarkdown(card)
              }
            />
          )}
          <BlockAction label={t('cards.enlarge')} onClick={onEnlarge}>
            <HugeiconsIcon icon={ArrowExpand01Icon} strokeWidth={1.9} aria-hidden />
          </BlockAction>
        </div>
      )}
    </header>
  )
}

function PlainBody({ card }: { card: ReplyCard }) {
  if (card.type === 'draft') return <Draft card={card} plain />
  if (card.type === 'code' || card.type === 'app') return <PlainCode card={card} />
  if (!card.head && card.set.images) {
    const images = listOf(card.set.images)
    if (images.length === 0) return null
    return (
      <div className="rc-text">
        {images.map((src, i) => (
          <p key={i}>
            <CardText>{src}</CardText>
          </p>
        ))}
      </div>
    )
  }
  return <DataTable card={card} plain />
}

function Body({
  card,
  rich,
  plain,
  draftName,
  onFold,
}: {
  card: ReplyCard
  rich?: RichTableCells
  plain: boolean
  draftName: string | null
  onFold?: () => void
}) {
  const { memory } = useCard()
  if (plain) return <PlainBody card={card} />
  if (card.type.includes('/')) {
    return memory.view === 'table' ? <DataTable card={card} plain /> : <MarketCard card={card} />
  }
  if (fallsBackToTable(card)) return <DataTable card={card} plain />
  switch (card.type) {
    case 'chart':
      return memory.view === 'table' ? (
        <DataTable card={withUnits(card)} plain />
      ) : (
        <Chart card={card} />
      )
    case 'stats':
      return memory.view === 'table' ? <DataTable card={card} plain /> : <Stats card={card} />
    case 'table': {
      const chart = memory.view === 'chart' ? chartOf(card) : null
      return chart ? <Chart card={chart} /> : <DataTable card={card} rich={rich} />
    }
    case 'checks':
      return <Checks card={card} />
    case 'steps':
      return <Steps card={card} />
    case 'compare':
      return <Compare card={card} />
    case 'points':
      return <Points card={card} />
    case 'facts':
      return <Facts card={card} />
    case 'usage':
      return <Usage card={card} />
    case 'links':
      return <Links card={card} />
    case 'files':
      return <Files card={card} />
    case 'timeline':
      return <Timeline card={card} />
    case 'gallery':
      return <Gallery card={card} />
    case 'code':
      return <Code card={card} />
    case 'choice':
      return <Choice card={card} />
    case 'ask':
      return <Ask card={card} onFold={onFold} />
    case 'form':
      return <Form card={card} />
    case 'todo':
      return <Todo card={card} />
    case 'draft':
      return <Draft card={card} draftName={draftName} />
    case 'app':
      return <AppCard card={card} />
    default:
      return <DataTable card={card} plain />
  }
}
