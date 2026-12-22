// Marketplace › Installed › Compare: compares 2 to 4 computers side by side.
// Defaults to the chosen computer, this computer, and the online computer with the most
// differences, with "Only differences" turned on. Offline computers show their last known list.

import {
  Fragment,
  useCallback,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'
import {
  Add01Icon,
  Alert02Icon,
  ArrowLeft01Icon,
  Cancel01Icon,
  InformationCircleIcon,
  MinusSignIcon,
  RefreshIcon,
  Search01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  MATRIX_KINDS,
  MAX_COMPARE_COMPUTERS,
  MIN_COMPARE_COMPUTERS,
  RAIL_PICKER_FILTER_THRESHOLD,
  buildMatrix,
  filterCompareGroups,
  filterRailComputers,
  orderRailComputers,
  pickDefaultCompareIds,
  type ComputerFacts,
  type MatrixCell,
  type MatrixRow,
} from '@shared/marketplace-computers'
import { platformName } from '@shared/platform'
import { Icon } from '@renderer/components/affect/app-shell'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { mediumAgo } from '@renderer/lib/format'
import { attachGlideFill, supportsFineHover, type GlideFillOptions } from '@renderer/lib/glide-fill'
import {
  failureId,
  retryInstallFailure,
  useInstallFailures,
  type InstallFailure,
} from './computer-failures'
import {
  kindLabel,
  openThing,
  sourceRead,
  useComputerThings,
  type ThingRead,
} from './computer-things'
import { useComputerStateLine, useRouteText } from './computer-text'
import { GetPill } from './discover-views'
import { HostTile } from './host-tile'
import { useComputerUpdates } from './installed-updates'
import { MarketPageHead, MarketRailToggleButton } from './market-rail'
import { useChosenComputerFacts } from './multi-host'
import { useThingInstaller } from './thing-install'
import { ThingTile } from './thing-parts'

const EMPTY_NEEDS = new Map<string | null, number>()

const HOST_MENU_GLIDE: GlideFillOptions = {
  // Only gaps lie between the computers, so the fill waits there.
  resolve: (target) => target.closest('.mk4-hostmenu__item') ?? undefined,
  followFocus: true,
}

function attachHostMenuGlide(el: HTMLDivElement | null): (() => void) | undefined {
  return el && supportsFineHover() ? attachGlideFill(el, HOST_MENU_GLIDE) : undefined
}

function useCompareColumnText(): (computer: ComputerFacts) => string {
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

function CompareCell({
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
  const away = !computer.thisComputer && !computer.online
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
    content = warn(t('computers.matrix.failed'), aria, () => {
      void retryInstallFailure(failure)
    })
  } else if (cell.kind === 'add' && !away) {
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
  } else if (cell.kind === 'cannot' || (cell.kind === 'none' && !away)) {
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

export function CompareComputersView({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation(['marketplace', 'common'])
  const chosen = useChosenComputerFacts()
  const { computers, reads, things, refs } = useComputerThings(true)
  const failures = useInstallFailures((state) => state.failures)
  const installer = useThingInstaller()
  const columnText = useCompareColumnText()
  const stateLine = useComputerStateLine()

  const defaultIds = useMemo(
    () => pickDefaultCompareIds(computers, things, chosen.id),
    [computers, things, chosen.id],
  )
  const [customIds, setCustomIds] = useState<(string | null)[] | null>(null)
  const [onlyDifferences, setOnlyDifferences] = useState(true)
  const [addOpen, setAddOpen] = useState(false)
  const [addFilter, setAddFilter] = useState('')
  const filterRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())

  const selectedIds = useMemo(() => {
    const known = new Set(computers.map((c) => c.id))
    const base = (customIds ?? defaultIds).filter((id) => known.has(id))
    if (base.length >= MIN_COMPARE_COMPUTERS) return base.slice(0, MAX_COMPARE_COMPUTERS)
    const filled = [...base]
    for (const id of defaultIds) {
      if (filled.length >= MIN_COMPARE_COMPUTERS) break
      if (!filled.includes(id)) filled.push(id)
    }
    return filled.slice(0, MAX_COMPARE_COMPUTERS)
  }, [computers, customIds, defaultIds])

  const selectedComputers = useMemo(
    () =>
      selectedIds
        .map((id) => computers.find((c) => c.id === id))
        .filter((c): c is ComputerFacts => c !== undefined),
    [computers, selectedIds],
  )

  const remainingComputers = useMemo(() => {
    const picked = new Set(selectedIds)
    const ordered = orderRailComputers(
      computers.filter((c) => !picked.has(c.id)),
      EMPTY_NEEDS,
    )
    return computers.length >= RAIL_PICKER_FILTER_THRESHOLD
      ? filterRailComputers(ordered, addFilter)
      : ordered
  }, [computers, selectedIds, addFilter])

  const rawGroups = useMemo(
    () => buildMatrix(selectedComputers, things, MATRIX_KINDS),
    [selectedComputers, things],
  )
  const { groups, shownCount, hiddenCount } = useMemo(
    () => filterCompareGroups(rawGroups, selectedIds, onlyDifferences),
    [rawGroups, selectedIds, onlyDifferences],
  )

  const { update } = useComputerUpdates(selectedComputers, things)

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

  const removeComputer = (id: string | null) => {
    if (selectedIds.length <= MIN_COMPARE_COMPUTERS) return
    setCustomIds(selectedIds.filter((candidate) => candidate !== id))
  }

  const addComputer = (id: string | null) => {
    if (selectedIds.length >= MAX_COMPARE_COMPUTERS || selectedIds.includes(id)) return
    setCustomIds([...selectedIds, id])
    setAddOpen(false)
    setAddFilter('')
  }

  const canAddMore =
    selectedIds.length < MAX_COMPARE_COMPUTERS && selectedIds.length < computers.length

  const subtitle = chosen.thisComputer
    ? t('marketplace:computers.compare.subtitleLocal', { name: chosen.name })
    : t('marketplace:computers.compare.subtitle', { name: chosen.name })

  return (
    <div className="mx-installed">
      <div className="mx-crumb-row">
        <MarketRailToggleButton />
        <nav className="mx-crumb" aria-label={t('marketplace:listing.breadcrumb')}>
          <button type="button" className="mx-crumb__btn mx-crumb__btn--back" onClick={onClose}>
            <Icon icon={ArrowLeft01Icon} size={14} />
            <span>{t('marketplace:v2.spaces.installed')}</span>
          </button>
          <span className="mx-crumb__sep" aria-hidden="true">
            /
          </span>
          <span className="mx-crumb__label">{t('marketplace:computers.compare.button')}</span>
        </nav>
      </div>

      <div style={{ marginTop: 12 }}>
        <MarketPageHead title={t('marketplace:computers.compare.title')} subtitle={subtitle} />
      </div>

      <div className="mk4-cmp-pick">
        <span className="mk4-cmp-pick__l">{t('marketplace:computers.compare.label')}</span>
        {selectedComputers.map((computer) => (
          <span key={computer.id ?? 'local'} className="mk4-cmp-chip">
            <HostTile facts={computer} size="xs" showDot />
            <span>{computer.name}</span>
            {selectedComputers.length > MIN_COMPARE_COMPUTERS && (
              <button
                type="button"
                className="mk4-cmp-chip__x"
                aria-label={t('marketplace:computers.compare.remove', { name: computer.name })}
                onClick={() => removeComputer(computer.id)}
              >
                <Icon icon={Cancel01Icon} size={11} />
              </button>
            )}
          </span>
        ))}
        {canAddMore && (
          <Popover
            open={addOpen}
            onOpenChange={(next) => {
              setAddOpen(next)
              if (!next) setAddFilter('')
              else if (computers.length >= RAIL_PICKER_FILTER_THRESHOLD) {
                requestAnimationFrame(() => filterRef.current?.focus())
              }
            }}
          >
            <PopoverTrigger
              render={
                <button
                  type="button"
                  className="mk4-cmp-add"
                  aria-haspopup="menu"
                  aria-expanded={addOpen}
                />
              }
            >
              <Icon icon={Add01Icon} size={13} />
              <span>{t('marketplace:computers.compare.addComputer')}</span>
            </PopoverTrigger>
            <PopoverContent align="start" sideOffset={6} className="mk4-hostmenu">
              {computers.length >= RAIL_PICKER_FILTER_THRESHOLD && (
                <label
                  className="mk4-hostmenu__search"
                  data-filled={addFilter.trim().length > 0 || undefined}
                >
                  <Icon icon={Search01Icon} size={14} />
                  <input
                    ref={filterRef}
                    type="search"
                    value={addFilter}
                    placeholder={t('marketplace:computers.picker.findByName')}
                    aria-label={t('marketplace:computers.picker.findByName')}
                    onChange={(event) => setAddFilter(event.target.value)}
                  />
                  {addFilter && (
                    <button
                      type="button"
                      className="mk4-hostmenu__clear"
                      aria-label={t('common:actions.clear')}
                      onClick={() => {
                        setAddFilter('')
                        filterRef.current?.focus()
                      }}
                    >
                      <Icon icon={Cancel01Icon} size={10} />
                    </button>
                  )}
                </label>
              )}
              <div
                ref={attachHostMenuGlide}
                role="menu"
                className="mk4-hostmenu__list"
                aria-label={t('marketplace:computers.compare.addComputer')}
              >
                {remainingComputers.length === 0 ? (
                  <span className="mk4-hostmenu__empty">
                    {t('marketplace:computers.picker.noMatch', { query: addFilter.trim() })}
                  </span>
                ) : (
                  remainingComputers.map((computer) => (
                    <button
                      key={computer.id ?? 'local'}
                      type="button"
                      role="menuitem"
                      className="mk4-hostmenu__item"
                      data-rich=""
                      onClick={() => addComputer(computer.id)}
                    >
                      <span className="mk4-hostmenu__logo" aria-hidden="true">
                        <HostIcon platform={computer.platform} className="size-4" />
                      </span>
                      <span className="mk4-hostmenu__label">
                        <span className="mk4-hostmenu__name">{computer.name}</span>
                        <small className="mk4-hostmenu__sub">{stateLine(computer)}</small>
                      </span>
                    </button>
                  ))
                )}
              </div>
            </PopoverContent>
          </Popover>
        )}
        <span className="mk4-cmp-pick__sp" />
        <label className="mk4-cmp-toggle">
          <span>{t('marketplace:computers.compare.onlyDifferences')}</span>
          <SettingSwitch
            label={t('marketplace:computers.compare.onlyDifferences')}
            checked={onlyDifferences}
            onChange={setOnlyDifferences}
          />
        </label>
      </div>

      <section className="mk4-cmp-table">
        <div
          className="mx-mx"
          role="table"
          aria-label={t('marketplace:computers.compare.title')}
          style={{ '--mx-cols': selectedComputers.length } as CSSProperties}
        >
          <div className="mx-mx__row mx-mx__head" role="row">
            <span className="mx-mx__lbl" role="columnheader">
              {onlyDifferences && hiddenCount > 0
                ? t('marketplace:computers.compare.diffSummary', {
                    shown: shownCount,
                    hidden: hiddenCount,
                  })
                : t('marketplace:computers.matrix.onEach')}
            </span>
            {selectedComputers.map((computer) => (
              <div
                key={computer.id ?? 'local'}
                className="mx-mx__col"
                role="columnheader"
                data-off={!computer.thisComputer && !computer.online ? '' : undefined}
              >
                <b>
                  <HostTile facts={computer} size="xs" showDot />
                  {computer.name}
                </b>
                <small>{columnText(computer)}</small>
              </div>
            ))}
          </div>

          {groups.length === 0 && (
            <div className="mx-mx__foot">
              {onlyDifferences && hiddenCount > 0
                ? t('marketplace:computers.compare.allSame', { count: hiddenCount })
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
                    {selectedComputers.map((computer) => {
                      const cell = row.cells.get(computer.id) ?? { kind: 'none' as const }
                      const own = reads
                        .get(computer.id)
                        ?.find((candidate) => candidate.thing.key === row.key)
                      return (
                        <CompareCell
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
                            const target: ThingRead | null = own ?? rowRead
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
        </div>

        <p className="mk4-note">
          <Icon icon={InformationCircleIcon} size={14} />
          <span>{t('marketplace:computers.compare.footerNote')}</span>
        </p>
      </section>

      {installer.dialogs}
    </div>
  )
}
