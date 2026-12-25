import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { cardName, OWN_CARDS, type InstalledCard } from '@shared/market-cards'
import type { CardData } from '@shared/market-card-page'
import type { ReplyCard } from '@shared/reply-cards'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage, hostAt, sessionHost } from '@renderer/lib/host'
import { cardPage, installCard, type CardPage } from '@renderer/stores/market-cards'
import { useCard } from './card-context'
import { CardFrame } from './market-frame'
import { useInstalledCard } from './market-hooks'
import { WaitRows } from './parts'
import { DataTable } from './table'

/** A card from the Marketplace: drawn by its own page, or its table where that cannot be. */
export function MarketCard({ card }: { card: ReplyCard }) {
  const { sessionId, page } = useCard()
  const installed = useInstalledCard(sessionId, card.type)
  if (page !== null) return <Drawn card={card} page={page} name={card.type} />
  if (installed === undefined) return <WaitRows count={3} />
  if (installed?.enabled && sessionId !== null) {
    return <Installed key={installed.installedAt} card={card} by={installed} on={sessionId} />
  }
  return (
    <>
      <DataTable card={card} plain />
      {!installed && card.done && sessionId !== null && (
        <Missing name={card.type} sessionId={sessionId} />
      )}
    </>
  )
}

function Installed({ card, by, on }: { card: ReplyCard; by: InstalledCard; on: string }) {
  const { i18n } = useTranslation('session')
  // Null once the host turned out not to have it.
  const [read, setRead] = useState<CardPage | null | undefined>()
  useEffect(() => {
    let live = true
    const settle = (page: CardPage | null) => {
      if (live) setRead(page)
    }
    cardPage(sessionHost(on), by).then(settle, () => settle(null))
    return () => {
      live = false
    }
  }, [on, by])
  if (read === undefined) return <WaitRows count={3} />
  if (read === null) return <DataTable card={card} plain />
  return <Drawn card={card} page={read.page} name={cardName(by, i18n.language)} />
}

function Drawn({ card, page, name }: { card: ReplyCard; page: string; name: string }) {
  const { t, i18n } = useTranslation('session')
  const { narrow, scale, memory, remember, send } = useCard()
  const [failed, setFailed] = useState(false)
  // What it kept is for when it is drawn again; it knows of a change it makes now.
  const [kept] = useState(memory.kept ?? null)
  const data = useMemo<CardData>(
    () => ({
      title: card.set.title ?? '',
      set: card.set,
      columns: card.head ?? [],
      rows: card.rows,
      done: card.done,
      value: kept,
      narrow,
      language: i18n.language,
    }),
    [card, kept, narrow, i18n.language],
  )
  if (failed) return <DataTable card={card} plain />
  return (
    <CardFrame
      page={page}
      title={card.set.title ?? name}
      data={data}
      scale={scale}
      height={memory.height}
      onHeight={(height) => remember({ height })}
      onFail={() => setFailed(true)}
      onSend={(text) => send(t('cards.market.said', { card: card.type, text }), null)}
      onKeep={(value) => remember({ kept: value })}
    />
  )
}

/** Under the table of a card this computer does not have. */
function Missing({ name, sessionId }: { name: string; sessionId: string }) {
  const { t } = useTranslation('session')
  const [busy, setBusy] = useState(false)
  const hostId = sessionHost(sessionId)
  const install = async () => {
    setBusy(true)
    try {
      const shared = await hostAt(hostId, 'market.sharedListing', { address: `@${name}` })
      if (shared.state !== 'found') {
        toast(t('cards.market.gone', { card: name }), undefined, { tone: 'warning' })
        return
      }
      await installCard(hostId, shared.id)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }
  return (
    <p className="rc-note rc-missing">
      {t('cards.market.missing', { card: name })}
      {!name.startsWith(`${OWN_CARDS}/`) && (
        <button type="button" disabled={busy} onClick={() => void install()}>
          {busy ? t('cards.market.installing') : t('cards.market.install')}
        </button>
      )}
    </p>
  )
}
