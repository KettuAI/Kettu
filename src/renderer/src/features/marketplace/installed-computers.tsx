// Marketplace > Installed when it shows every computer: what needs the person, each tagged with
// its computer, then one table with a row for each thing and a column for each computer.

import { Fragment, useCallback, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import {
  Add01Icon,
  Alert02Icon,
  Cancel01Icon,
  ComputerPhoneSyncIcon,
  InformationCircleIcon,
  MinusSignIcon,
  RefreshIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { create } from 'zustand'
import {
  MATRIX_KINDS,
  buildMatrix,
  collectNeedsYou,
  countMatrix,
  countUpdates,
  pickSetUpGap,
  type AttentionFailure,
  type ComputerFacts,
  type ComputerThing,
  type MatrixCell,
  type MatrixKind,
  type MatrixRow,
  type NeedsYouItem,
} from '@shared/marketplace-computers'
import { platformName } from '@shared/platform'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { mediumAgo } from '@renderer/lib/format'
import { failureId, useInstallFailures, type InstallFailure } from './computer-failures'
import { describeAttention } from './computer-attention'
import {
  kindLabel,
  openThing,
  sourceRead,
  useComputerThings,
  type ThingRead,
} from './computer-things'
import { useRouteText } from './computer-text'
import { HostTile } from './computers'
import { GetPill } from './discover-views'
import { cardKeyDown, subtabToFilter } from './installed-common'
import { runUpdates, useComputerUpdates } from './installed-updates'
import type { InstalledViewProps } from './installed'
import { MarketPageHead } from './market-rail'
import { matchesText } from './model'
import { SetUpLikeSheet } from './setup-like'
import { ThingTile } from './thing-parts'
import { useThingInstaller } from './thing-install'

/** The pairs of computers whose "Set up like" banner the person closed, while the window is open. */
const useDismissedSetUps = create<{ ids: string[]; dismiss: (id: string) => void }>()((set) => ({
  ids: [],
  dismiss: (id) => set((state) => ({ ids: [...state.ids, id] })),
}))

/** What a computer's column says under its name. */
function useColumnText(): (computer: ComputerFacts) => string {
  const { t } = useTranslation('marketplace')
  const route = useRouteText()
  return useCallback(
    (computer) => {
      if (!computer.thisComputer && !computer.online) {
        return computer.lastOnlineAt
          ? t('computers.matrix.offlineAgo', { time: mediumAgo(computer.lastOnlineAt) })
          : t('computers.why.offline')
      }
      if (computer.desktop === false) {
        return t('computers.sub.server', { system: platformName(computer.platform) })
      }
      return route(computer)
    },
    [route, t],
  )
}

function NeedsYouCard({
  item,
  read,
  computer,
  failure,
}: {
  item: NeedsYouItem
  read: ThingRead | null
  computer: ComputerFacts
  failure: InstallFailure | undefined
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const { marker, note, action } = describeAttention(t, item, read, computer, failure)
  const open = read ? () => openThing(read) : undefined
  return (
    <div
      className="mx-ic"
      data-state="warn"
      role={open ? 'link' : undefined}
      tabIndex={open ? 0 : undefined}
      onClick={open}
      onKeyDown={open ? cardKeyDown(open) : undefined}
    >
      <ThingTile read={read} />
      <div className="mx-ic__t">
        <div className="mx-ic__n">{item.name}</div>
        <div className="mx-ic__s mx-ic__s--on">
          <span className="mx-oncomp">
            <HostIcon platform={computer.platform} />
            {computer.name}
          </span>
          <span className="mx-ic__warn">
            <Icon icon={Alert02Icon} size={13} />
            <span>{marker}</span>
          </span>
          <span className="mx-ic__why">{note}</span>
        </div>
      </div>
      {action && (
        <div
          className="mx-ic__e"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          {action}
        </div>
      )}
    </div>
  )
}

/** One cell of the table: how a computer stands with a thing, and what can be done there. */
function Cell({
  cell,
  computer,
  name,
  failure,
  busy,
  onAdd,
  onUpdate,
  onOpen,
}: {
  cell: MatrixCell
  computer: ComputerFacts
  name: string
  failure: InstallFailure | undefined
  busy: boolean
  onAdd: () => void
  onUpdate: () => void
  onOpen: () => void
}) {
  const { t } = useTranslation('marketplace')
  const away = !computer.online
  const label = { name, computer: computer.name }
  let content: ReactNode = null

  const warn = (text: string, aria: string, onClick: () => void) => (
    <button
      type="button"
      className="mx-cell__warn"
      aria-label={aria}
      title={aria}
      onClick={onClick}
    >
      <Icon icon={Alert02Icon} size={13} />
      {text}
    </button>
  )

  if (cell.kind === 'has') {
    if (away || cell.state === 'ok' || cell.state === 'off') {
      content = (
        <span
          className="mx-cell__yes"
          data-off={away || cell.state === 'off' ? '' : undefined}
          role="img"
          aria-label={t(
            cell.state === 'off' ? 'computers.matrix.off' : 'computers.matrix.has',
            label,
          )}
        >
          <Icon icon={Tick02Icon} size={15} />
        </span>
      )
    } else if (cell.state === 'update') {
      content = (
        <GetPill
          state={busy ? 'busy' : 'update'}
          label={t('computers.matrix.update')}
          ariaLabel={t('computers.matrix.updateOn', label)}
          onClick={onUpdate}
        />
      )
    } else if (cell.state === 'sign-in') {
      content = warn(t('computers.matrix.signIn'), t('computers.matrix.needsSignIn', label), onOpen)
    } else if (cell.state === 'setup') {
      content = warn(t('computers.matrix.setUp'), t('computers.matrix.needsSetup', label), onOpen)
    } else if (cell.state === 'review') {
      content = warn(t('computers.matrix.review'), t('computers.matrix.needsReview', label), onOpen)
    } else {
      content = warn(t('computers.matrix.failed'), t('computers.matrix.notWorking', label), onOpen)
    }
  } else if (failure && !away) {
    const aria = t('computers.matrix.failedOn', {
      ...label,
      cause: failure.reason ?? t('computers.needs.noReason'),
    })
    content = warn(t('computers.matrix.failed'), aria, failure.retry)
  } else if (cell.kind === 'add') {
    content = (
      <button
        type="button"
        className="mx-cell__add"
        disabled={busy}
        aria-label={t('computers.matrix.installOn', label)}
        title={t('computers.matrix.installOn', label)}
        onClick={onAdd}
      >
        {busy ? (
          <span className="mx-spin inline-flex">
            <Icon icon={RefreshIcon} size={14} />
          </span>
        ) : (
          <Icon icon={Add01Icon} size={15} />
        )}
      </button>
    )
  } else if (cell.kind === 'cannot') {
    content = (
      <span className="mx-cell__na" role="img" aria-label={t('computers.matrix.cannot', label)}>
        <Icon icon={MinusSignIcon} size={14} />
      </span>
    )
  }
  return (
    <div className="mx-cell" role="cell" data-off={away ? '' : undefined}>
      {content}
    </div>
  )
}

export function InstalledComputersView({
  query,
  subtab,
  onSubtabChange,
  checkingUpdates = false,
  latestCheckedAt = null,
  checkUpdatesDisabled = false,
  onCheckAllUpdates,
}: InstalledViewProps) {
  const { t } = useTranslation(['marketplace', 'common'])
  const { computers, reads, things, refs } = useComputerThings()
  const failures = useInstallFailures((state) => state.failures)
  const installer = useThingInstaller()
  const columnText = useColumnText()
  const dismissed = useDismissedSetUps((state) => state.ids)
  const dismiss = useDismissedSetUps((state) => state.dismiss)
  const filter = subtabToFilter(subtab)
  const q = query.trim()

  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())
  const [updatingAll, setUpdatingAll] = useState(false)
  const [setUp, setSetUp] = useState<{ from: string | null; to: string | null } | null>(null)

  const shown = useMemo(() => {
    const byComputer = new Map<string | null, ComputerThing[]>()
    for (const [id, list] of things) {
      byComputer.set(
        id,
        q ? list.filter((thing) => matchesText([thing.name, thing.meta], q)) : list,
      )
    }
    return byComputer
  }, [things, q])
  const groups = useMemo(() => {
    const kinds: readonly MatrixKind[] =
      filter === 'all' ? MATRIX_KINDS : filter === 'themes' ? [] : [filter]
    return buildMatrix(computers, shown, kinds)
  }, [computers, shown, filter])
  const totals = countMatrix(groups, computers)
  const updates = countUpdates(groups, computers)

  const { candidates, update } = useComputerUpdates(computers, things)
  const runnable = useMemo(
    () =>
      [...candidates.values()]
        .flat()
        .filter((candidate) => filter === 'all' || candidate.kind === filter),
    [candidates, filter],
  )

  const computerById = useMemo(
    () => new Map(computers.map((computer) => [computer.id, computer])),
    [computers],
  )
  const attention = useMemo(() => {
    if (filter === 'themes') return []
    const kept: AttentionFailure[] = Object.values(failures).map((failure) => ({
      hostId: failure.hostId,
      key: failure.key,
      kind: failure.kind,
      name: failure.name,
      meta: failure.meta,
      reason: failure.reason,
    }))
    return collectNeedsYou(computers, things, kept).filter(
      (item) =>
        (filter === 'all' || item.kind === filter) &&
        (!q || matchesText([item.name, item.meta, computerById.get(item.hostId)?.name], q)),
    )
  }, [computers, computerById, failures, filter, q, things])

  const gap = useMemo(() => pickSetUpGap(computers, things), [computers, things])
  const gapId = gap
    ? `${gap.from ?? ''}>${gap.to ?? ''}:${gap.missing.map((m) => m.key).join(',')}`
    : ''
  const showBanner = gap !== null && filter === 'all' && !q && !dismissed.includes(gapId)

  const inFlight = (id: string, on: boolean) =>
    setBusy((current) => {
      const next = new Set(current)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })

  const install = async (row: MatrixRow, computer: ComputerFacts) => {
    const read = sourceRead(computers, reads, row.key)
    if (!read) return
    const id = `add|${computer.id ?? ''}|${row.key}`
    inFlight(id, true)
    try {
      await installer.install(read, computer)
    } finally {
      inFlight(id, false)
    }
  }

  const updateOne = async (row: MatrixRow, computer: ComputerFacts) => {
    const read = reads.get(computer.id)?.find((candidate) => candidate.thing.key === row.key)
    if (!read) return
    const id = `update|${computer.id ?? ''}|${row.key}`
    inFlight(id, true)
    try {
      if (!(await update(read, computer.id))) openThing(read)
    } finally {
      inFlight(id, false)
    }
  }

  const updateAll = async () => {
    setUpdatingAll(true)
    try {
      await runUpdates(runnable, t)
    } finally {
      setUpdatingAll(false)
    }
  }

  const nameOf = (id: string | null) => computerById.get(id)?.name ?? ''

  const summaryText = t('marketplace:computers.matrix.summary', {
    count: totals.things,
    computers: totals.computers,
  })
  const headSubtitle = (() => {
    const parts: string[] = [summaryText]
    if (updates > 0) {
      parts.push(t('marketplace:redesign.installed.updatesCount', { count: updates }))
    }
    if (checkingUpdates) {
      parts.push(t('marketplace:updates.checking'))
    } else if (latestCheckedAt) {
      parts.push(t('marketplace:installedView.checkedAgo', { time: mediumAgo(latestCheckedAt) }))
    }
    return parts.join(' · ')
  })()

  const subtabLabel =
    filter === 'plugins'
      ? t('marketplace:page.tabs.plugins')
      : filter === 'mcp'
        ? t('marketplace:sections.mcp')
        : filter === 'skills'
          ? t('marketplace:page.tabs.skills')
          : filter === 'workflows'
            ? t('marketplace:page.tabs.workflow')
            : filter === 'themes'
              ? t('marketplace:page.tabs.themes')
              : null

  return (
    <div className="mx-installed">
      <MarketPageHead
        title={t('marketplace:v2.spaces.installed')}
        subtitle={headSubtitle}
        showScope
        end={
          <>
            {onCheckAllUpdates && (
              <button
                type="button"
                className="mk4-iconbtn"
                disabled={checkingUpdates || checkUpdatesDisabled}
                title={t('marketplace:installedView.checkNow')}
                aria-label={t('marketplace:installedView.checkNow')}
                onClick={onCheckAllUpdates}
              >
                <span className={checkingUpdates ? 'mx-spin inline-flex' : 'inline-flex'}>
                  <Icon icon={RefreshIcon} size={16} />
                </span>
              </button>
            )}
            {runnable.length > 0 && (
              <Button
                size="md"
                variant="secondary"
                loading={updatingAll}
                disabled={updatingAll}
                onClick={() => void updateAll()}
              >
                {t('marketplace:redesign.installed.updateAll')}
              </Button>
            )}
          </>
        }
      />

      {subtabLabel && (
        <div className="mk4-subtab-bar">
          <button
            type="button"
            className="mx-fchip"
            aria-pressed="true"
            aria-label={t('marketplace:rail.clearKindFilter')}
            onClick={() => onSubtabChange('overview')}
          >
            <span>{subtabLabel}</span>
            <Icon icon={Cancel01Icon} size={12} />
          </button>
        </div>
      )}

      {attention.length > 0 && (
        <section className="mx-igroup">
          <div className="mx-igroup__head">
            <h2>{t('marketplace:installedView.needsYou')}</h2>
            <span className="mx-igroup__n">{attention.length}</span>
          </div>
          <div className="mx-icgrid">
            {attention.map((item) => {
              const computer = computerById.get(item.hostId)
              if (!computer) return null
              const read =
                reads.get(item.hostId)?.find((candidate) => candidate.thing.key === item.key) ??
                refs.get(item.key) ??
                null
              return (
                <NeedsYouCard
                  key={item.id}
                  item={item}
                  read={read}
                  computer={computer}
                  failure={failures[failureId(item.hostId, item.key)]}
                />
              )
            })}
          </div>
        </section>
      )}

      {showBanner && gap && (
        <div className="mx-setup" role="status">
          <Icon icon={ComputerPhoneSyncIcon} size={16} />
          <span>
            {t('marketplace:computers.setup.banner', {
              count: gap.missing.length,
              to: nameOf(gap.to),
              from: nameOf(gap.from),
            })}
          </span>
          <span className="mx-setup__sp" />
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setSetUp({ from: gap.from, to: gap.to })}
          >
            {t('marketplace:computers.setup.action', { from: nameOf(gap.from) })}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('marketplace:computers.setup.dismiss')}
            icon={<Icon icon={Cancel01Icon} size={13} />}
            onClick={() => dismiss(gapId)}
          />
        </div>
      )}

      <section className="mx-igroup mx-igroup--table">
        <div className="mx-igroup__head">
          <h2>{t('marketplace:computers.matrix.sideBySide')}</h2>
        </div>
        <div
          className="mx-mx"
          role="table"
          aria-label={t('marketplace:computers.matrix.sideBySide')}
          style={{ '--mx-cols': computers.length } as CSSProperties}
        >
          {filter !== 'themes' && (
            <div className="mx-mx__row mx-mx__head" role="row">
              <span className="mx-mx__lbl" role="columnheader">
                {t('marketplace:computers.matrix.onEach')}
              </span>
              {computers.map((computer) => (
                <div
                  key={computer.id ?? 'local'}
                  className="mx-mx__col"
                  role="columnheader"
                  data-off={!computer.online ? '' : undefined}
                >
                  <b>
                    <HostTile facts={computer} size="xs" />
                    {computer.name}
                  </b>
                  <small>{columnText(computer)}</small>
                </div>
              ))}
            </div>
          )}

          {filter !== 'themes' && groups.length === 0 && (
            <div className="mx-mx__foot">
              {q
                ? t('marketplace:installedView.noMatchingItems', { query: q })
                : t('marketplace:computers.matrix.empty')}
            </div>
          )}

          {groups.map((group) => (
            <Fragment key={group.kind}>
              <div className="mx-mx__group" role="row">
                <span role="rowheader">{kindLabel(group.kind)}</span>
                <small>{group.rows.length}</small>
              </div>
              {group.rows.map((row) => {
                const rowRead = refs.get(row.key) ?? null
                return (
                  <div key={row.key} className="mx-mx__row" role="row">
                    <button
                      type="button"
                      className="mx-mx__item"
                      role="rowheader"
                      onClick={() => rowRead && openThing(rowRead)}
                    >
                      <ThingTile read={rowRead} />
                      <span className="mx-mx__txt">
                        <span className="mx-mx__name">{row.name}</span>
                        <span className="mx-mx__kind">{row.meta}</span>
                      </span>
                    </button>
                    {computers.map((computer) => {
                      const cell = row.cells.get(computer.id) ?? { kind: 'none' as const }
                      const own = reads
                        .get(computer.id)
                        ?.find((candidate) => candidate.thing.key === row.key)
                      return (
                        <Cell
                          key={computer.id ?? 'local'}
                          cell={cell}
                          computer={computer}
                          name={row.name}
                          failure={failures[failureId(computer.id, row.key)]}
                          busy={
                            busy.has(`add|${computer.id ?? ''}|${row.key}`) ||
                            busy.has(`update|${computer.id ?? ''}|${row.key}`)
                          }
                          onAdd={() => void install(row, computer)}
                          onUpdate={() => void updateOne(row, computer)}
                          onOpen={() => {
                            const target = own ?? rowRead
                            if (target) openThing(target)
                          }}
                        />
                      )
                    })}
                  </div>
                )
              })}
            </Fragment>
          ))}

          <div className="mx-mx__foot">
            <Icon icon={InformationCircleIcon} size={14} />
            {t('marketplace:computers.matrix.themesNote')}
          </div>
        </div>
      </section>

      {installer.dialogs}
      {setUp && (
        <SetUpLikeSheet
          open
          from={setUp.from}
          to={setUp.to}
          installer={installer}
          onOpenChange={(open) => {
            if (!open) setSetUp(null)
          }}
        />
      )}
    </div>
  )
}
