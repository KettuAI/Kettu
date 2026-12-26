// The user's computers side by side: what each of them has, and what is missing put there at once.

import { useMemo, useState, type CSSProperties } from 'react'
import { ComputerIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  buildMatrix,
  filterCompareGroups,
  MATRIX_KINDS,
  pickDefaultCompareIds,
  type ComputerFacts,
  type MatrixCell,
  type MatrixRow,
} from '@shared/marketplace-computers'
import { Icon } from '@renderer/components/affect/app-shell'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { isMac } from '@renderer/lib/platform'
import { useHostsStore } from '@renderer/stores/hosts'
import {
  failureId,
  retryInstallFailure,
  useInstallFailures,
  type InstallFailure,
} from './computer-failures'
import { useComputerStateLine } from './computer-text'
import { openThing, sourceRead, useComputerThings, type ThingRead } from './computer-things'
import { deedOf } from './installed-parts'
import { RowList } from './installed-rows'
import { useComputerUpdates } from './installed-updates'
import {
  BackLink,
  FilterBar,
  MarketButton,
  MarketChoice,
  MarketEmpty,
  MarketPick,
  PageHeading,
  Shelf,
  type MarketDeed,
} from './market-ui'
import { opens } from './market-rows'
import { useChosenComputerFacts } from './multi-host'
import { useThingInstaller } from './thing-install'
import { ThingTile } from './thing-parts'

/** Computers that fit beside each other; a column can be given to another one. */
const COLUMNS = 3

const isAway = (computer: ComputerFacts): boolean => !computer.thisComputer && !computer.online

export function ComparePage({ back }: { back: () => void }) {
  const { t } = useTranslation('marketplace')
  const chosen = useChosenComputerFacts()
  const { computers, reads, things, refs } = useComputerThings(true)
  const failures = useInstallFailures((state) => state.failures)
  const installer = useThingInstaller()
  const stateLine = useComputerStateLine()
  const selfName = useHostsStore((s) => s.status?.self.name?.trim())
  const [picked, setPicked] = useState<readonly (string | null)[] | null>(null)
  const [onlyDifferences, setOnlyDifferences] = useState(true)
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())

  const shown = useMemo(() => {
    const wanted = [
      chosen.id,
      ...(picked ?? pickDefaultCompareIds(computers, things, chosen.id)),
      ...computers.map((computer) => computer.id),
    ]
    return [...new Set(wanted)]
      .flatMap((id) => computers.find((computer) => computer.id === id) ?? [])
      .slice(0, COLUMNS)
  }, [chosen.id, picked, computers, things])
  const rest = computers.filter((computer) => !shown.includes(computer))
  const { groups, hiddenCount } = useMemo(
    () =>
      filterCompareGroups(
        buildMatrix(shown, things, MATRIX_KINDS),
        shown.map((computer) => computer.id),
        onlyDifferences,
      ),
    [shown, things, onlyDifferences],
  )
  const { update } = useComputerUpdates(shown, things)

  const during = async (id: string, work: () => Promise<unknown>) => {
    setBusy((now) => new Set(now).add(id))
    try {
      await work()
    } finally {
      setBusy((now) => {
        const next = new Set(now)
        next.delete(id)
        return next
      })
    }
  }
  const cellId = (row: MatrixRow, computer: ComputerFacts) => failureId(computer.id, row.key)
  const install = (row: MatrixRow, computer: ComputerFacts) => {
    const read = sourceRead(computers, reads, row.key)
    if (read) void during(cellId(row, computer), () => installer.install(read, computer))
  }
  const updateOn = (row: MatrixRow, computer: ComputerFacts, own: ThingRead) =>
    void during(cellId(row, computer), async () => {
      // One that cannot simply be updated, such as a new flow, is looked at on its page.
      if (!(await update(own, computer.id))) openThing(own)
    })

  const columns = { '--cols': shown.length } as CSSProperties
  return (
    <div className="mkt-compare" style={columns}>
      <BackLink label={t('market.nav.installed')} onBack={back} />
      <PageHeading title={t('market.computers.compare')} line={t('market.computers.compareLine')} />
      <FilterBar className="mkt-cmp-head">
        <label className="mkt-only">
          <SettingSwitch
            label={t('market.computers.onlyDifferences')}
            checked={onlyDifferences}
            onChange={setOnlyDifferences}
          />
          {t('market.computers.onlyDifferences')}
        </label>
        {shown.map((computer, column) => {
          const under = computer.thisComputer
            ? t(isMac ? 'market.computers.thisMac' : 'market.computers.thisComputer')
            : isAway(computer)
              ? stateLine(computer)
              : null
          const name = (computer.thisComputer && selfName) || computer.name
          return (
            <span key={computer.id ?? 'local'}>
              {column > 0 && rest.length > 0 ? (
                <MarketPick label={name} menuLabel={t('market.computers.change')}>
                  {(close) =>
                    [computer, ...rest].map((other) => (
                      <MarketChoice
                        key={other.id ?? 'local'}
                        on={other === computer}
                        label={other.name}
                        line={stateLine(other)}
                        onSelect={() => {
                          setPicked(shown.map((item) => (item === computer ? other.id : item.id)))
                          close()
                        }}
                      />
                    ))
                  }
                </MarketPick>
              ) : (
                <b title={name}>{name}</b>
              )}
              {under && <small>{under}</small>}
            </span>
          )
        })}
      </FilterBar>
      <div className="mkt-list">
        {groups.length === 0 ? (
          <MarketEmpty
            icon={ComputerIcon}
            title={
              onlyDifferences && hiddenCount > 0
                ? t('computers.compare.allSame', { count: hiddenCount })
                : t('computers.matrix.empty')
            }
          />
        ) : (
          groups.map((group) => (
            <Shelf key={group.kind} title={t(`computers.matrix.kind.${group.kind}`)}>
              <RowList>
                {group.rows.map((row) => {
                  const read = refs.get(row.key) ?? null
                  return (
                    <div
                      key={row.key}
                      className="mkt-cmp"
                      {...opens(() => read && openThing(read))}
                    >
                      <ThingTile read={read} />
                      <b title={`${row.name} · ${row.meta}`}>{row.name}</b>
                      {shown.map((computer, column) => {
                        const own =
                          reads.get(computer.id)?.find((item) => item.thing.key === row.key) ?? null
                        return (
                          <span key={computer.id ?? 'local'}>
                            <Cell
                              cell={row.cells.get(computer.id) ?? { kind: 'none' }}
                              computer={computer}
                              name={row.name}
                              deed={deedOf(read)}
                              main={column === 0}
                              failure={failures[cellId(row, computer)]}
                              busy={busy.has(cellId(row, computer))}
                              onInstall={() => install(row, computer)}
                              onUpdate={() => own && updateOn(row, computer, own)}
                              onOpen={() => {
                                const page = own ?? read
                                if (page) openThing(page)
                              }}
                            />
                          </span>
                        )
                      })}
                    </div>
                  )
                })}
              </RowList>
            </Shelf>
          ))
        )}
      </div>
      {installer.dialogs}
    </div>
  )
}

/** What a computer has of one thing: a tick, what it needs there, or the button that puts it there. */
function Cell({
  cell,
  computer,
  name,
  deed,
  main,
  failure,
  busy,
  onInstall,
  onUpdate,
  onOpen,
}: {
  cell: MatrixCell
  computer: ComputerFacts
  name: string
  deed: Extract<MarketDeed, 'get' | 'link'>
  /** The computer the page is about; the buttons of the others are quiet beside its own. */
  main: boolean
  failure: InstallFailure | undefined
  busy: boolean
  onInstall: () => void
  onUpdate: () => void
  onOpen: () => void
}) {
  const { t } = useTranslation('marketplace')
  const away = isAway(computer)
  const said = { name, computer: computer.name }
  const button = (word: string, hint: string, how: MarketDeed | undefined, run: () => void) => (
    <MarketButton deed={how} busy={busy} aria-label={hint} title={hint} onClick={run}>
      {!busy && word}
    </MarketButton>
  )
  const none = (hint: string) => (
    <span className="mkt-cmp__no" role="img" aria-label={hint} title={hint}>
      —
    </span>
  )

  if (cell.kind === 'has') {
    const off = cell.state === 'off'
    const tick = (
      <span
        className="mkt-cmp__ok"
        data-off={away || off ? '' : undefined}
        role="img"
        aria-label={t(off ? 'computers.matrix.off' : 'computers.matrix.has', said)}
        title={off ? t('computers.matrix.off', said) : undefined}
      >
        <Icon icon={Tick02Icon} size={15} />
      </span>
    )
    if (away) return tick
    switch (cell.state) {
      case 'ok':
      case 'off':
        return tick
      case 'update':
        return button(
          t('market.do.update'),
          t('computers.matrix.updateOn', said),
          main ? 'new' : undefined,
          onUpdate,
        )
      case 'sign-in':
        return button(
          t('market.do.reconnect'),
          t('computers.matrix.needsSignIn', said),
          'warn',
          onOpen,
        )
      case 'setup':
        return button(t('market.do.setUp'), t('computers.matrix.needsSetup', said), 'warn', onOpen)
      case 'review':
        return button(
          t('market.do.review'),
          t('computers.matrix.needsReview', said),
          'warn',
          onOpen,
        )
      case 'recalled':
        return button(t('market.do.view'), t('recall.markOn', said), 'warn', onOpen)
      default:
        return button(t('market.do.view'), t('computers.matrix.notWorking', said), 'warn', onOpen)
    }
  }
  if (away) return cell.kind === 'cannot' ? none(t('market.computers.cannotRun')) : null
  if (failure) {
    const cause = failure.reason ?? t('computers.needs.noReason')
    return button(
      t('market.failed.retry'),
      t('computers.matrix.failedOn', { ...said, cause }),
      'warn',
      () => void retryInstallFailure(failure),
    )
  }
  if (cell.kind === 'add') {
    return button(
      t(deed === 'link' ? 'market.do.connect' : 'market.do.install'),
      t('computers.matrix.installOn', said),
      main ? deed : undefined,
      onInstall,
    )
  }
  return none(t('market.computers.cannotRun'))
}
