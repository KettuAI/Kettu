// The Marketplace's one card, for everything: what it is and does with the way to get it, and at
// its foot who made it and how often it was installed. Something known by its looks has its picture
// on top instead of its words. A theme may draw either.

import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { summarizeListDescription } from '@shared/marketplace-discover'
import { monthDay } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import type { MarketplaceTab } from '@renderer/stores/view'
import { HighlightedText } from './highlighted-text'
import { MarketCardPart, type MarketCardKind } from './item-parts'
import { MadeBy } from './market-person'
import type { Maker } from './makers'
import { useInstallsText } from './market-numbers'
import { MarketCount } from './market-ui'
import { opens } from './market-rows'

/** One thing to know about the copy that is here, in place of the kind under its name. */
export interface CardNote {
  tone: 'warn' | 'new' | 'dim'
  text: string
}

export interface MarketCardProps {
  kind: MarketCardKind
  /** Said under the name where kinds are mixed. */
  kindLabel?: string | null
  note?: CardNote | null
  tile: ReactNode
  /** Drawn on top in place of the words; its line says what the picture shows. */
  picture?: ReactNode
  pictureLine?: string | null
  name: string
  description: string | null
  maker: Maker | null
  /** On the maker's own page the foot says when it changed, or what it is where nothing tells. */
  changedAt?: string | null
  count?: number | null
  /** Whether getting it is a connection, which downloads nothing. */
  linked?: boolean
  /** Another figure in place of the count, such as the points it was given. */
  figure?: ReactNode
  /** Other computers that have it. */
  also?: string | null
  /** Whether it is the theme in use. */
  used?: boolean
  query?: string
  tab?: MarketplaceTab
  action: ReactNode
  onOpen: () => void
}

export function MarketCard(props: MarketCardProps) {
  const { kind, name, maker, picture, tile, action, onOpen, note, count, linked } = props
  const installs = useInstallsText()
  const description = summarizeListDescription(props.description)
  return (
    <MarketCardPart
      kind={kind}
      kindName={note?.text ?? props.kindLabel ?? null}
      name={name}
      publisher={maker?.name ?? null}
      verified={maker?.verified === true}
      description={description}
      fact={installs(count, linked)}
      also={props.also ?? null}
      used={props.used}
      icon={tile}
      picture={picture}
      action={action}
      onOpen={onOpen}
    >
      {picture ? <PictureCard {...props} /> : <WordCard {...props} description={description} />}
    </MarketCardPart>
  )
}

function Note({ note }: { note: CardNote }) {
  return <span {...{ [`data-${note.tone}`]: '' }}>{note.text}</span>
}

function useFoot({ kind, maker, changedAt, tab }: MarketCardProps): ReactNode {
  const { t } = useTranslation('marketplace')
  if (changedAt === undefined) return <MadeBy maker={maker} tab={tab} />
  const at = changedAt ? Date.parse(changedAt) : NaN
  return Number.isNaN(at) ? (
    <span>{t(`market.one.${kind}`)}</span>
  ) : (
    <span>{t('market.person.updated', { date: monthDay(at) })}</span>
  )
}

function figureOf({ figure, count, linked }: MarketCardProps): ReactNode {
  return figure ?? <MarketCount value={count ?? null} linked={linked} />
}

function WordCard(props: MarketCardProps) {
  const { tile, name, note, kindLabel, also, description, query, action, onOpen } = props
  const foot = useFoot(props)
  const under = note ? <Note note={note} /> : (kindLabel ?? also ?? null)
  return (
    <article data-kettu-slot="marketplace-card" className="mkt-card" {...opens(onOpen)}>
      <header>
        {tile}
        <div>
          <b title={name}>
            <HighlightedText text={name} query={query} />
          </b>
          {under && <small>{under}</small>}
        </div>
        {action}
      </header>
      <p title={description ?? undefined}>
        {description && <HighlightedText text={description} query={query} />}
      </p>
      <div className="mkt-foot">
        {foot}
        {figureOf(props)}
      </div>
    </article>
  )
}

function PictureCard(props: MarketCardProps) {
  const { picture, pictureLine, name, note, query, action, onOpen } = props
  const foot = useFoot(props)
  return (
    <article
      data-kettu-slot="marketplace-card"
      className="mkt-card mkt-card--v"
      title={pictureLine ?? undefined}
      {...opens(onOpen)}
    >
      {picture}
      <footer>
        <div>
          <b title={name}>
            <HighlightedText text={name} query={query} />
          </b>
          <small>
            {note ? (
              <Note note={note} />
            ) : (
              <>
                {foot}
                {figureOf(props)}
              </>
            )}
          </small>
        </div>
        {action}
      </footer>
    </article>
  )
}

/** The cards of a list, three beside each other and two where there is less room. */
export function CardGrid({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('mkt-grid', className)}>{children}</div>
}

/** Cards that are still being read, of the same size as what will stand there. */
export function CardBones({ count, picture = false }: { count: number; picture?: boolean }) {
  return (
    <>
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className={cn('mkt-card mkt-bones', picture && 'mkt-card--v')} aria-hidden>
          {picture ? (
            <>
              <div className="mkt-pic__v" />
              <footer>
                <div>
                  <i style={{ width: `${BONES[index % 4]![0]}%` }} />
                  <i style={{ width: `${BONES[index % 4]![1]}%` }} />
                </div>
              </footer>
            </>
          ) : (
            <>
              <header>
                <i />
                <div>
                  <i style={{ width: `${BONES[index % 4]![0]}%` }} />
                  <i style={{ width: `${BONES[index % 4]![1]}%` }} />
                </div>
              </header>
              <i style={{ width: `${BONES[index % 4]![2]}%` }} />
              <i style={{ width: `${BONES[index % 4]![3]}%` }} />
            </>
          )}
        </div>
      ))}
    </>
  )
}

const BONES = [
  [54, 34, 92, 38],
  [68, 42, 78, 46],
  [48, 30, 86, 32],
  [62, 38, 70, 42],
] as const
