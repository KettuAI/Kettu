// What the user's other computers have and the one shown does not, under the filter of its kind:
// one press puts it here too.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  computeOnOtherComputers,
  type ComputerFacts,
  type MatrixKind,
  type OtherComputerItem,
} from '@shared/marketplace-computers'
import {
  openThing,
  sourceRead,
  useComputerThings,
  type ThingRead,
  type ThingSource,
} from './computer-things'
import { RowList } from './installed-rows'
import { nameList, deedOf } from './installed-parts'
import { useMakers } from './installed-things'
import { MadeBy } from './market-person'
import type { Maker } from './makers'
import { MarketButton, Shelf } from './market-ui'
import { useHereWord } from './market-numbers'
import { opens } from './market-rows'
import { useChosenComputerFacts } from './multi-host'
import { useThingInstaller } from './thing-install'
import { ThingTile } from './thing-parts'

export function AwayShelf({ kind }: { kind: MatrixKind }) {
  const { t } = useTranslation('marketplace')
  const here = useHereWord()
  const chosen = useChosenComputerFacts()
  const { computers, reads, things, refs } = useComputerThings(true)
  const installer = useThingInstaller()
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())
  const items = computeOnOtherComputers(computers, things, chosen.id, kind)
  const offline = !chosen.thisComputer && !chosen.online

  const readOf = (key: string) => sourceRead(computers, reads, key) ?? refs.get(key) ?? null
  const install = async (list: readonly OtherComputerItem[]) => {
    const mark = (key: string, on: boolean) =>
      setBusy((now) => {
        const next = new Set(now)
        if (on) next.add(key)
        else next.delete(key)
        return next
      })
    for (const { key } of list) mark(key, true)
    await installer.runBatch(async () => {
      for (const { key } of list) {
        const read = readOf(key)
        try {
          if (read) await installer.install(read, chosen)
        } finally {
          mark(key, false)
        }
      }
    })
  }

  // A server is connected to one at a time, since most of them ask to sign in.
  const all = kind === 'mcp' ? [] : items.filter((item) => item.installable && !busy.has(item.key))
  return (
    <>
      {items.length > 0 && (
        <Shelf
          title={t('market.computers.away', { computer: here })}
          end={
            all.length > 1 && (
              <MarketButton deed="get" disabled={offline} onClick={() => void install(all)}>
                {t('market.computers.installAll')}
              </MarketButton>
            )
          }
        >
          <RowList>
            {items.map((item) => (
              <AwayRow
                key={item.key}
                item={item}
                read={readOf(item.key)}
                computers={computers}
                busy={busy.has(item.key)}
                offline={offline}
                onInstall={() => void install([item])}
              />
            ))}
          </RowList>
        </Shelf>
      )}
      {installer.dialogs}
    </>
  )
}

/** Who made a thing of another computer; `meta` is what that computer says of it. */
function useMakerOf(source: ThingSource | undefined, meta: string): Maker | null {
  const makers = useMakers()
  switch (source?.kind) {
    case 'mcp':
      return makers.mcp(source.server)
    case 'skill':
      return makers.skill(source.skill)
    case 'workflow': {
      const handle = meta === 'Kettu' ? 'kettu' : meta.startsWith('@') ? meta.slice(1) : null
      return source.listingId && handle ? makers.listed(source.listingId, handle) : null
    }
    case 'plugin':
      return makers.plugin(source.plugin)
    default:
      return null
  }
}

function AwayRow({
  item,
  read,
  computers,
  busy,
  offline,
  onInstall,
}: {
  item: OtherComputerItem
  read: ThingRead | null
  computers: readonly ComputerFacts[]
  busy: boolean
  offline: boolean
  onInstall: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { name, meta } = item.thing
  const maker = useMakerOf(read?.source, meta)
  const deed = deedOf(read)
  const verb = t(deed === 'link' ? 'market.do.connect' : 'market.do.install')
  const places = nameList(
    item.hostIds.map((id) => computers.find((computer) => computer.id === id)?.name ?? ''),
  )
  return (
    <div className="mkt-row mkt-row--found" {...opens(() => read && openThing(read))}>
      <ThingTile read={read} />
      <div>
        <b title={name}>{name}</b>
        <small>{maker ? <MadeBy maker={maker} tab="installed" /> : meta}</small>
      </div>
      <span className="mkt-who">
        <span>{t('market.computers.on', { name: places })}</span>
      </span>
      <span className="mkt-row__a">
        {item.installable ? (
          <MarketButton
            deed={deed}
            busy={busy}
            disabled={offline}
            aria-label={t('row.action', { action: verb, name })}
            onClick={onInstall}
          >
            {!busy && verb}
          </MarketButton>
        ) : (
          // It is kept in a file of the other computer alone, which only that one can read.
          <small>{t('computers.why.fromThere')}</small>
        )}
      </span>
    </div>
  )
}
