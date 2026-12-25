// Giving points to the maker of something: how many, a word if one likes, and with one's name or
// without. As many coins fall into the mug beside it as are being given. And who gave before.

import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from 'react'
import {
  Flag01Icon,
  GlobeIcon,
  Message01Icon,
  PencilEdit02Icon,
  TestTube01Icon,
  Upload01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  MARKET_PEOPLE_LIMITS,
  type MarketGiver,
  type MarketListingTips,
  type MarketPerson,
} from '@shared/market-people'
import { randomId } from '@shared/random-id'
import { Icon } from '@renderer/components/affect/app-shell'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { DialogClose, DialogDescription, DialogTitle } from '@renderer/components/ui/dialog'
import { toast, undoToast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { useHostScope, type HostScope } from '@renderer/stores/host-scope'
import { openReport } from '@renderer/stores/report'
import { openSettings } from '@renderer/stores/view'
import type { TalkAbout } from './item-social'
import { SignInButton } from './market-account'
import { useMyMaker, useSignedOut } from './use-my-account'
import {
  DialogPart,
  MarketDialog,
  MarketDialogBody,
  MarketDialogClose,
  MarketDialogError,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import type { MarketDialogWidth } from './market-dialog-width'
import { MakerAvatar, NobodyAvatar } from './market-person'
import { personMaker } from './makers'
import { MarketButton, MarketIconButton, Tray, TrayLine } from './market-ui'
import {
  askPeople,
  keepPeople,
  keptPeople,
  PeopleError,
  refreshPeople,
  usePeople,
} from './people-data'
import { openPublishOn } from './publish-view'
import { ReportSomeone } from './report-someone'
import { TipCoin } from './tip-coin'
import { saidAt, usePersonWord, usePointsWord } from './tip-words'
import { useTipMug } from './use-tip-mug'

/** One, two and five coins as they lie in the hand: how far each is from the middle, in px. */
const PILES = {
  1: [[0, 0]],
  2: [
    [-8, 2],
    [8, -2],
  ],
  5: [
    [-9, -9],
    [9, -9],
    [-17, 6],
    [17, 6],
    [0, 8],
  ],
} as const
const AMOUNTS = [1, 2, 5] as const
type Amount = (typeof AMOUNTS)[number] | 'own'

const UNDO_MS = 8000
const SPONSOR_URL = 'https://www.kettu.sh/sponsor/'

export function TipDialog({
  open,
  onOpenChange,
  about,
  listing,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  about: TalkAbout
  listing: string
}) {
  const [width, setWidth] = useState<MarketDialogWidth>('tiny')
  return (
    <MarketDialog open={open} onOpenChange={onOpenChange} width={width}>
      <TipSteps
        about={about}
        listing={listing}
        onWidth={setWidth}
        onDone={() => onOpenChange(false)}
      />
    </MarketDialog>
  )
}

function TipSteps({
  about,
  listing,
  onWidth,
  onDone,
}: {
  about: TalkAbout
  listing: string
  onWidth: (width: MarketDialogWidth) => void
  onDone: () => void
}) {
  const signedOut = useSignedOut()
  const { data, error } = usePeople(signedOut ? null : { do: 'points' })
  const [how, setHow] = useState(false)
  const can = data ? (data.available ?? data.balance) : null
  const asks = !signedOut && !how && (can === null || can > 0)
  // Wider while it has the mug beside the form.
  const width = asks ? 'broad' : signedOut ? 'tiny' : 'small'
  useLayoutEffect(() => onWidth(width), [width, onWidth])
  if (signedOut) return <TipSignedOut about={about} onDone={onDone} />
  if (!asks)
    return <TipWays about={about} empty={can === 0} onBack={how ? () => setHow(false) : null} />
  return (
    <TipForm
      about={about}
      listing={listing}
      can={can}
      unread={error}
      onHow={() => setHow(true)}
      onDone={onDone}
    />
  )
}

/** The head: whom it goes to and for what, with their picture where no mug stands beside it. */
function TipHead({ about, plain = false }: { about: TalkAbout; plain?: boolean }) {
  const { t } = useTranslation('marketplace')
  const { maker, name, tile } = about
  return (
    <div className={cn('mkt-tip-top', !plain && 'mkt-tip-top--s')}>
      <MarketDialogClose />
      {plain && (
        <span className="mkt-tip-face">
          {maker && <MakerAvatar maker={maker} size={56} />}
          {tile}
        </span>
      )}
      <DialogTitle>{t('market.tips.to', { who: maker?.name ?? '' })}</DialogTitle>
      <DialogDescription>{t('market.tips.for', { name })}</DialogDescription>
    </div>
  )
}

function TipSignedOut({ about, onDone }: { about: TalkAbout; onDone: () => void }) {
  const { t } = useTranslation(['marketplace', 'common'])
  return (
    <>
      <TipHead about={about} plain />
      <MarketDialogBody>
        <p className="mkt-tip-line">{t('market.tips.account')}</p>
      </MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton onClick={onDone}>{t('common:actions.cancel')}</MarketButton>
        <SignInButton />
      </MarketDialogFoot>
    </>
  )
}

/** How points are earned; every one of them can be given on. */
function TipWays({
  about,
  empty,
  onBack,
}: {
  about: TalkAbout
  empty: boolean
  onBack: (() => void) | null
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  return (
    <>
      <TipHead about={about} plain />
      <MarketDialogBody>
        {empty && <p className="mkt-tip-line">{t('market.tips.zero')}</p>}
        <DialogPart label={t('market.tips.how')}>
          <Tray>
            <TrayLine
              icon={Message01Icon}
              title={t('market.tips.wayReport')}
              line={t('market.tips.wayReportLine')}
            >
              <WayOut label={t('market.tips.wayReportGo')} onGo={() => void openReport({})} />
            </TrayLine>
            <TrayLine
              icon={TestTube01Icon}
              title={t('market.tips.wayBeta')}
              line={t('market.tips.wayBetaLine')}
            >
              <WayOut label={t('market.tips.wayBetaGo')} onGo={() => openSettings('about')} />
            </TrayLine>
            <TrayLine
              icon={GlobeIcon}
              title={t('market.tips.wayRelay')}
              line={t('market.tips.wayRelayLine')}
            >
              <WayOut
                label={t('market.tips.wayRelayGo')}
                onGo={() => void window.open(SPONSOR_URL, '_blank', 'noopener')}
              />
            </TrayLine>
            <TrayLine
              icon={Upload01Icon}
              title={t('market.tips.wayPublish')}
              line={t('market.tips.wayPublishLine')}
            >
              <WayOut label={t('market.tips.wayPublishGo')} onGo={() => openPublishOn('works')} />
            </TrayLine>
          </Tray>
        </DialogPart>
      </MarketDialogBody>
      <MarketDialogFoot>
        {onBack ? (
          <MarketButton onClick={onBack}>{t('market.tips.back')}</MarketButton>
        ) : (
          <DialogClose render={<MarketButton />}>{t('common:actions.close')}</DialogClose>
        )}
      </MarketDialogFoot>
    </>
  )
}

/** A button that closes the dialog and goes somewhere else. */
function WayOut({ label, onGo }: { label: string; onGo: () => void }) {
  return <DialogClose render={<MarketButton onClick={onGo} />}>{label}</DialogClose>
}

function TipForm({
  about,
  listing,
  can,
  unread,
  onHow,
  onDone,
}: {
  about: TalkAbout
  listing: string
  /** The points there are to give; null until they are read. */
  can: number | null
  unread: string | null
  onHow: () => void
  onDone: () => void
}) {
  const { t } = useTranslation('marketplace')
  const points = usePointsWord()
  const scope = useHostScope()
  const me = useMyMaker()
  const [choice, setChoice] = useState<Amount>(1)
  const [own, setOwn] = useState('8')
  const [words, setWords] = useState('')
  const [named, setNamed] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [key] = useState(randomId)
  const who = about.maker?.name ?? ''
  const most = Math.min(can ?? 0, MARKET_PEOPLE_LIMITS.tip)
  const amount = choice === 'own' ? Number(own || 0) : choice
  const over = can !== null && amount > most
  const ready = can !== null && amount > 0 && !over

  const send = async () => {
    if (!ready || busy) return
    setBusy(true)
    setError(null)
    const message = words.trim()
    try {
      const sent = await askPeople(scope, {
        do: 'tip',
        listing,
        amount,
        anonymous: !named,
        key,
        ...(message ? { message } : {}),
      })
      keepPeople(scope, { do: 'points' }, { balance: sent.balance })
      onDone()
      tipped({ id: sent.id, amount, message, named, undoUntil: sent.undoUntil })
    } catch (e) {
      setBusy(false)
      setError(errorMessage(e))
      if (e instanceof PeopleError) refreshPeople(scope, ['points'])
    }
  }

  const tipped = (gift: {
    id: string
    amount: number
    message: string
    named: boolean
    undoUntil: string
  }) => {
    keepTip(
      scope,
      listing,
      gift,
      gift.named ? { handle: me.key ?? null, name: me.name, avatar: me.avatar ?? null } : null,
    )
    let undone = false
    const left = Date.parse(gift.undoUntil) - Date.now()
    undoToast(
      { title: t('market.tips.done', { who, amount: points(gift.amount) }) },
      {
        label: t('market.tips.takeBack'),
        onClick: () => {
          undone = true
          askPeople(scope, { do: 'untip', tip: gift.id }).then(
            ({ balance }) => {
              keepPeople(scope, { do: 'points' }, { balance })
              refreshPeople(scope, ['tips'])
              toast(t('market.tips.takenBack'), undefined, { tone: 'success' })
            },
            (e: unknown) => {
              refreshPeople(scope, ['tips', 'points'])
              toast(errorMessage(e), undefined, { tone: 'warning' })
            },
          )
        },
      },
      {
        // The clocks of two computers differ; the service has the last word.
        duration: Number.isNaN(left) ? UNDO_MS : Math.min(UNDO_MS, Math.max(2000, left)),
        tone: 'success',
        onDismiss: () => {
          if (!undone) refreshPeople(scope, ['tips', 'points'])
        },
      },
    )
  }

  return (
    <>
      <PouringMug value={can === null ? amount : Math.min(amount, most)} />
      <TipHead about={about} />
      <MarketDialogBody>
        <Amounts
          choice={choice}
          own={own}
          most={can === null ? null : most}
          onChoose={setChoice}
          onOwn={setOwn}
        />
        <label className="mkt-in">
          <input
            placeholder={t('market.tips.words', { who })}
            aria-label={t('market.tips.words', { who })}
            maxLength={MARKET_PEOPLE_LIMITS.tipMessage}
            value={words}
            onChange={(event) => setWords(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229)
                void send()
            }}
          />
        </label>
        <div className="mkt-tip-as">
          {named ? <MakerAvatar maker={me} size={22} /> : <NobodyAvatar size={22} />}
          <span>
            <b>{named ? me.name : t('market.person.anonymous')}</b>
            <small>{t(named ? 'market.tips.namedLine' : 'market.tips.anonymousLine')}</small>
          </span>
          <SegmentedControl
            variant="tray"
            aria-label={t('market.tips.named')}
            value={named ? 'named' : 'anonymous'}
            onChange={(next) => setNamed(next === 'named')}
            options={[
              { value: 'named', label: t('market.tips.named') },
              { value: 'anonymous', label: t('market.person.anonymous') },
            ]}
          />
        </div>
        <MarketDialogError>{error ?? unread}</MarketDialogError>
      </MarketDialogBody>
      <footer>
        <div className="mkt-tip-send">
          <MarketButton
            look="main"
            deed="tip"
            busy={busy}
            disabled={!ready}
            onClick={() => void send()}
          >
            {ready ? t('market.tips.go', { amount: points(amount) }) : t('market.tips.tip')}
          </MarketButton>
          <p>
            {over ? (
              <span data-warn="">{t('market.tips.over', { amount: points(most) })}</span>
            ) : (
              <span>
                {can === null
                  ? '\u00a0'
                  : t('market.tips.left', { balance: can, left: Math.max(0, can - amount) })}
              </span>
            )}
            <button type="button" className="mkt-textlink" onClick={onHow}>
              {t('market.tips.howLink')}
            </button>
          </p>
        </div>
      </footer>
    </>
  )
}

/** Shows a tip at once on the page it was given on, before the service lists it. */
function keepTip(
  scope: HostScope,
  listing: string,
  gift: { id: string; amount: number; message: string },
  by: MarketPerson | null,
): void {
  const call = { do: 'tips', listing } as const
  const kept = keptPeople(scope, call)
  if (!kept) return
  const mine = by ? kept.items.find((giver) => giver.yours && giver.by) : undefined
  const said = gift.message ? [gift.message] : []
  const entry: MarketGiver = {
    id: mine?.id ?? gift.id,
    by,
    amount: (mine?.amount ?? 0) + gift.amount,
    said: [...said, ...(mine?.said ?? [])],
    at: new Date().toISOString(),
    yours: true,
  }
  keepPeople(scope, call, {
    ...kept,
    sum: kept.sum + gift.amount,
    people: kept.people + (mine ? 0 : 1),
    yours: { sum: (kept.yours?.sum ?? 0) + gift.amount, thanked: false },
    items: [entry, ...kept.items.filter((giver) => giver !== mine)],
  })
}

/** Beside the form: the mug at night, with as many coins in it as are being given. */
function PouringMug({ value }: { value: number }) {
  const { host, canvas, count } = useTipMug('tall', value, true)
  return (
    <div ref={host} className="mkt-tip-side" aria-hidden>
      <div className="mkt-tip-mug">
        <canvas ref={canvas} />
      </div>
      <div className="mkt-tip-sky">
        <p className="mkt-tip-sum">
          <span>
            <TipCoin />
            <b ref={count} />
          </span>
        </p>
      </div>
    </div>
  )
}

function Amounts({
  choice,
  own,
  most,
  onChoose,
  onOwn,
}: {
  choice: Amount
  own: string
  most: number | null
  onChoose: (choice: Amount) => void
  onOwn: (own: string) => void
}) {
  const { t } = useTranslation('marketplace')
  const points = usePointsWord()
  const id = useId()
  const group = useRef<HTMLDivElement>(null)
  const move = (event: KeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key]
    // Inside the field the arrows move the caret.
    if (!step || event.target instanceof HTMLInputElement) return
    event.preventDefault()
    const all: Amount[] = [...AMOUNTS.filter((n) => most === null || n <= most), 'own']
    const next = all[(all.indexOf(choice) + step + all.length) % all.length]!
    onChoose(next)
    requestAnimationFrame(() =>
      group.current?.querySelector<HTMLElement>(`[data-amount="${next}"]`)?.focus(),
    )
  }
  return (
    <div
      ref={group}
      className="mkt-tip-amts"
      role="radiogroup"
      aria-label={t('market.tips.howMany')}
      onKeyDown={move}
    >
      {AMOUNTS.map((amount) => (
        <button
          key={amount}
          type="button"
          role="radio"
          className="mkt-tip-amt"
          data-amount={amount}
          aria-checked={choice === amount}
          tabIndex={choice === amount ? 0 : -1}
          disabled={most !== null && amount > most}
          onClick={() => onChoose(amount)}
        >
          <CoinPile count={amount} />
          <span>{points(amount)}</span>
        </button>
      ))}
      {choice === 'own' ? (
        <label className="mkt-tip-amt mkt-tip-amt--in" htmlFor={id}>
          <span className="mkt-tip-pile">
            <TipCoin />
          </span>
          <span>
            <input
              id={id}
              data-amount="own"
              type="text"
              inputMode="numeric"
              maxLength={5}
              autoFocus
              aria-label={t('market.tips.other')}
              value={own}
              onFocus={(event) => event.target.select()}
              onChange={(event) => onOwn(event.target.value.replace(/\D/g, ''))}
            />
            <small>{t('market.tips.unit')}</small>
          </span>
        </label>
      ) : (
        <button
          type="button"
          role="radio"
          className="mkt-tip-amt"
          data-amount="own"
          aria-checked={false}
          tabIndex={-1}
          onClick={() => onChoose('own')}
        >
          <span className="mkt-tip-pile">
            <Icon icon={PencilEdit02Icon} size={19} />
          </span>
          <span>{t('market.tips.other')}</span>
        </button>
      )}
    </div>
  )
}

function CoinPile({ count }: { count: (typeof AMOUNTS)[number] }) {
  return (
    <span className="mkt-tip-pile" aria-hidden>
      {PILES[count].map(([x, y]) => (
        <i key={`${x},${y}`} style={{ '--x': `${x}px`, '--y': `${y}px` } as CSSProperties}>
          <TipCoin />
        </i>
      ))}
    </span>
  )
}

/**
 * Everyone who gave, one line for a person however often they did, with what they said. The newest
 * first; nobody is ranked by how much.
 */
export function TippersDialog({
  open,
  onOpenChange,
  onTip,
  about,
  tips,
  sum,
  people,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onTip: (() => void) | null
  about: TalkAbout
  tips: MarketListingTips | null
  sum: number
  people: number
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const points = usePointsWord()
  const person = usePersonWord()
  const [reported, setReported] = useState<MarketGiver | null>(null)
  return (
    <>
      <MarketDialog open={open} onOpenChange={onOpenChange} width="small">
        <MarketDialogHead
          tile={about.tile}
          title={t('market.tips.who')}
          line={`${points(sum)} · ${t('market.tips.people', { count: people, value: people })}`}
        />
        <MarketDialogBody>
          <div className="mkt-tip-list">
            {tips?.items.map((giver) => (
              <div key={giver.id}>
                <GiverAvatar by={giver.by} />
                <div>
                  <header>
                    <b>{person(giver.by)}</b>
                    <time dateTime={giver.at}>{saidAt(giver.at)}</time>
                  </header>
                  {giver.said.map((words, index) => (
                    <p key={index} data-selectable="">
                      {words}
                    </p>
                  ))}
                </div>
                {giver.yours || (!giver.by && giver.said.length === 0) ? (
                  <span />
                ) : (
                  <MarketIconButton
                    icon={Flag01Icon}
                    size={14}
                    label={t('market.report.send')}
                    onClick={() => setReported(giver)}
                  />
                )}
                <span className="mkt-tip-gives">
                  <TipCoin />
                  {points(giver.amount)}
                </span>
              </div>
            ))}
          </div>
        </MarketDialogBody>
        <MarketDialogFoot>
          {onTip ? (
            <MarketButton deed="tip" onClick={onTip}>
              <TipCoin />
              {t('market.tips.tip')}
            </MarketButton>
          ) : (
            <DialogClose render={<MarketButton />}>{t('common:actions.close')}</DialogClose>
          )}
        </MarketDialogFoot>
      </MarketDialog>
      <ReportSomeone
        open={reported !== null}
        onOpenChange={(next) => !next && setReported(null)}
        about="tip"
        id={reported?.id ?? ''}
        name={person(reported?.by ?? null)}
        face={<GiverAvatar by={reported?.by ?? null} size={40} />}
      />
    </>
  )
}

/** The picture of someone who gave, or of nobody in particular. */
export function GiverAvatar({ by, size = 32 }: { by: MarketGiver['by']; size?: number }) {
  const { t } = useTranslation('marketplace')
  return by ? (
    <MakerAvatar maker={personMaker(by, t('market.person.someone'))} size={size} />
  ) : (
    <NobodyAvatar size={size} />
  )
}
