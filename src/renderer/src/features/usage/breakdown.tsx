import { useMemo, useState, type PointerEvent } from 'react'
import { ArrowDown01Icon, ArrowUpRight01Icon, Cancel01Icon } from '@hugeicons/core-free-icons'
import { Trans, useTranslation } from 'react-i18next'
import type { AgentId } from '@shared/thread'
import type { UsageScope } from '@shared/usage'
import { Icon } from '@renderer/components/affect/app-shell'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { basename, exactCount, percent, tokens, usd } from '@renderer/lib/format'
import type { UsagePage as PageData } from '@renderer/stores/usage'
import { ChartTip, TipRow } from './chart'
import { COMPOSITION, PART_COLOR } from './plot'
import {
  agentRows,
  BREAKDOWN_ROWS,
  foldRows,
  fromCache,
  modelRows,
  projectRows,
  seriesColor,
  type AgentFilter,
  type BreakdownRow,
  type Figures,
  type Metric,
  type MetricKind,
} from './model'
import { useAgentColor, usageAgentName } from './series'
import { shareWhole } from './text'

type Grouping = 'model' | 'project' | 'agent' | 'type'

/** Folded "other" slice color, kept neutral so it stays distinct from the top series hues. */
const REST = 'var(--share-rest)'
const REST_KEY = '\nrest'
const DONUT = 92
const DONUT_STROKE = 13
/** The room between two of the donut's parts, along its ring. */
const DONUT_GAP = 1.5

interface Line {
  key: string
  /** Slice key this row highlights on the donut (top rows match themselves, rest rows map to REST_KEY). */
  donutKey: string
  label: string
  /** A project's folder, a model's name in full. */
  title?: string
  mono?: boolean
  color: string
  /** In the metric; null where no price covers it. */
  value: number | null
  /** The third column: the cost, or the tokens while the metric is cost; undefined for none. */
  side?: number | null
  /** What a folded line holds. */
  folded?: string[]
}

/**
 * The range by model, project, agent or kind of token: a donut of the top slices beside the total,
 * then a table of rows that defaults to the top 5 with an expand/collapse toggle for all items.
 * Model, project and agent rows support hover drill-down hints and click-to-filter across the page.
 */
export function BreakdownCard({
  summary,
  facts,
  agent,
  metric,
  scope,
  kind,
  grouping: controlledGrouping,
  onGroupingChange,
  expanded: controlledExpanded,
  onExpandedChange,
  defaultGrouping = 'model',
  defaultExpanded = false,
  selectedModel = null,
  selectedProject = null,
  onDrillModel,
  onDrillProject,
  onDrillAgent,
  className,
}: {
  summary: PageData['summary']
  /** The range's figures in tokens, for the kinds of token and the cost. */
  facts: Figures
  agent: AgentFilter
  metric: Metric
  scope: UsageScope
  kind: MetricKind
  grouping?: Grouping
  onGroupingChange?: (next: Grouping) => void
  expanded?: boolean
  onExpandedChange?: (next: boolean) => void
  defaultGrouping?: Grouping
  defaultExpanded?: boolean
  selectedModel?: string | null
  selectedProject?: string | null
  onDrillModel?: (model: string | null) => void
  onDrillProject?: (project: string | null) => void
  onDrillAgent?: (agent: AgentFilter) => void
  className?: string
}) {
  const { t } = useTranslation('usage')
  const tokenUnit = useTokenUnit()
  const color = useAgentColor()
  const groupings: Grouping[] =
    agent === 'all' ? ['model', 'project', 'agent', 'type'] : ['model', 'project', 'type']
  const [innerGrouping, setInnerGrouping] = useState<Grouping>(defaultGrouping)
  const chosen = controlledGrouping ?? innerGrouping
  const grouping = groupings.includes(chosen) ? chosen : 'model'
  const [innerExpanded, setInnerExpanded] = useState(defaultExpanded)
  const expanded = controlledExpanded ?? innerExpanded
  const setGrouping = (next: Grouping) => {
    if (onGroupingChange) onGroupingChange(next)
    else setInnerGrouping(next)
  }
  const setExpanded = (next: boolean | ((was: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(expanded) : next
    if (onExpandedChange) onExpandedChange(resolved)
    else setInnerExpanded(resolved)
  }
  const [hover, setHover] = useState<{ key: string; at: DOMRect | null } | null>(null)
  const counted = kind === 'requests' || kind === 'turns'
  const formatCount = (value: number) => tokens(value, tokenUnit)
  const format = kind === 'cost' && grouping !== 'type' ? usd : formatCount

  const { donutLines, allLines, canExpand, all } = useMemo((): {
    donutLines: Line[]
    allLines: Line[]
    canExpand: boolean
    all: number
  } => {
    if (grouping === 'type') {
      const kinds: Line[] = COMPOSITION.filter((part) => facts.parts[part] > 0).map((part) => ({
        key: part,
        donutKey: part,
        label: t(`parts.${part}`),
        color: PART_COLOR[part],
        value: facts.parts[part],
      }))
      return { donutLines: kinds, allLines: kinds, canExpand: false, all: kinds.length }
    }
    const rowsOf = (m: Metric) =>
      grouping === 'model'
        ? modelRows(summary, agent, m, scope)
        : grouping === 'project'
          ? projectRows(summary, agent, basename, m, scope)
          : agentRows(summary, agent, m, scope)
    const rows = rowsOf(metric)
    // The third column: the cost beside any other metric, the tokens beside the cost.
    const sides = new Map(
      (metric === 'cost' ? rows : rowsOf('cost')).map((row) => [
        row.key,
        metric === 'cost' ? row.total : row.value,
      ]),
    )
    const nameOf = (row: BreakdownRow) =>
      grouping === 'agent'
        ? usageAgentName(row.key as AgentId)
        : grouping === 'project'
          ? (row.name ?? t('breakdown.noProject'))
          : (row.name ?? t('breakdown.unknownModel'))
    const folded = foldRows(rows)
    const hasRest = folded.rest !== null
    const toLine = (row: BreakdownRow, i: number, inRest: boolean): Line => ({
      key: row.key,
      donutKey: inRest ? REST_KEY : row.key,
      label: nameOf(row),
      title:
        grouping === 'project'
          ? (row.path ?? undefined)
          : grouping === 'model'
            ? (row.name ?? undefined)
            : undefined,
      mono: grouping === 'model' && row.name !== null,
      color: grouping === 'agent' ? color(row.key as AgentId) : inRest ? REST : seriesColor(i),
      value: row.value,
      side: sides.get(row.key) ?? null,
    })

    const top: Line[] = folded.rows.map((row, i) => toLine(row, i, false))
    const full: Line[] = rows.map((row, i) => toLine(row, i, hasRest && i >= BREAKDOWN_ROWS))
    if (folded.rest) {
      const others = rows.slice(BREAKDOWN_ROWS)
      const sideValues = others.map((row) => sides.get(row.key) ?? null)
      const priced = sideValues.filter((value): value is number => value !== null)
      top.push({
        key: REST_KEY,
        donutKey: REST_KEY,
        label: t(`breakdown.others.${grouping}`, { count: folded.rest.count }),
        color: REST,
        value: folded.rest.value,
        side: priced.length > 0 ? priced.reduce((sum, value) => sum + value, 0) : null,
        folded: others.map((row) => nameOf(row)),
      })
    }
    return { donutLines: top, allLines: full, canExpand: hasRest, all: rows.length }
  }, [grouping, summary, agent, metric, scope, facts.parts, color, t])

  const showAll = expanded && canExpand
  const tableLines = showAll ? allLines : donutLines
  const total = donutLines.reduce((sum, line) => sum + (line.value ?? 0), 0)
  const noSplit = grouping === 'type' && counted
  const cache = fromCache(facts.parts)
  const tokensTotal = facts.tokens

  const donutActive =
    hover === null
      ? null
      : (tableLines.find((line) => line.key === hover.key)?.donutKey ?? hover.key)

  const handleGroupingChange = (next: Grouping) => {
    setGrouping(next)
    setExpanded(false)
    setHover(null)
  }

  const drillActionFor = (line: Line): { selected: boolean; run: () => void } | null => {
    if (line.folded) return null
    if (grouping === 'model' && onDrillModel) {
      const selected = selectedModel === line.key
      return { selected, run: () => onDrillModel(selected ? null : line.key) }
    }
    if (grouping === 'project' && onDrillProject) {
      const selected = selectedProject === line.key
      return { selected, run: () => onDrillProject(selected ? null : line.key) }
    }
    if (grouping === 'agent' && onDrillAgent) {
      const selected = agent === line.key
      return { selected, run: () => onDrillAgent(selected ? 'all' : (line.key as AgentId)) }
    }
    return null
  }

  return (
    <section className={`k-u-card k-u-bd ${className ?? ''}`} aria-labelledby="breakdown-title">
      <header className="k-u-card__head">
        <h3 id="breakdown-title">{t('breakdown.title')}</h3>
        <SegmentedControl<Grouping>
          aria-label={t('breakdown.groupBy')}
          variant="tray"
          size="sm"
          className="ml-auto"
          value={grouping}
          onChange={handleGroupingChange}
          options={groupings.map((id) => ({ value: id, label: t(`breakdown.groups.${id}`) }))}
        />
      </header>
      {noSplit ? (
        <p className="k-u-bd__none">{t(`cache.noSplit.${kind as 'requests' | 'turns'}`)}</p>
      ) : total <= 0 ? (
        <p className="k-u-bd__none">
          {kind === 'cost' && tokensTotal > 0 ? t('noCost') : t('noUsage')}
        </p>
      ) : (
        <div className="k-u-bd__body" onPointerLeave={() => setHover(null)}>
          <div className="k-u-bd__top">
            <Donut
              lines={donutLines}
              total={total}
              active={donutActive}
              onPoint={(key, at) => setHover(key === null ? null : { key, at })}
            />
            <div className="k-u-bd__sum">
              <strong
                className="k-num"
                title={grouping === 'type' || kind !== 'cost' ? exactCount(total) : undefined}
              >
                {grouping === 'type' ? formatCount(total) : format(total)}
              </strong>
              <span>
                {grouping === 'type'
                  ? t('breakdown.kinds', { count: all })
                  : t(`breakdown.across.${grouping}`, { count: all })}
              </span>
              <span>
                {grouping === 'type' ? (
                  cache.share !== null && (
                    <Trans
                      t={t}
                      i18nKey="breakdown.fromCache"
                      values={{ share: percent(cache.share) }}
                      components={{ b: <b /> }}
                    />
                  )
                ) : kind === 'cost' ? (
                  <Trans
                    t={t}
                    i18nKey="breakdown.tokens"
                    values={{ tokens: formatCount(tokensTotal) }}
                    components={{ b: <b /> }}
                  />
                ) : facts.parts.cost !== null ? (
                  <Trans
                    t={t}
                    i18nKey="breakdown.atPrices"
                    values={{ cost: usd(facts.parts.cost) }}
                    components={{ b: <b /> }}
                  />
                ) : (
                  t('noPrice')
                )}
              </span>
            </div>
          </div>
          <div className="k-u-bd__scroll" data-expanded={showAll || undefined}>
            <table className="k-u-bd__table" data-cols={grouping === 'type' ? 3 : 4}>
              <thead>
                <tr>
                  <th scope="col">{t(`breakdown.groups.${grouping}`)}</th>
                  <th scope="col">{t(`metrics.${grouping === 'type' ? 'tokens' : kind}`)}</th>
                  {grouping !== 'type' && (
                    <th scope="col">{t(kind === 'cost' ? 'metrics.tokens' : 'metrics.cost')}</th>
                  )}
                  <th scope="col">{t('breakdown.share')}</th>
                </tr>
              </thead>
              <tbody>
                {tableLines.map((line) => {
                  const drill = drillActionFor(line)
                  const clickable = drill !== null || Boolean(line.folded)
                  const selected = drill?.selected ?? false
                  const fromDonut = hover !== null && hover.at !== null
                  const rowActive =
                    hover !== null &&
                    (fromDonut ? line.donutKey === hover.key : line.key === hover.key)
                  const rowDim = hover !== null && !rowActive
                  const onRowClick = drill
                    ? drill.run
                    : line.folded
                      ? () => {
                          setExpanded(true)
                          setHover(null)
                        }
                      : undefined
                  const row = (
                    <tr
                      key={line.key}
                      data-on={rowActive || undefined}
                      data-dim={rowDim || undefined}
                      data-clickable={clickable || undefined}
                      data-selected={selected || undefined}
                      onPointerEnter={() => setHover({ key: line.key, at: null })}
                      onClick={onRowClick}
                    >
                      <th scope="row" title={clickable ? undefined : line.title}>
                        {drill ? (
                          <button
                            type="button"
                            className="k-u-bd__row-btn"
                            title={line.title}
                            aria-pressed={selected}
                            aria-label={
                              selected
                                ? t('breakdown.drillClearAction', { name: line.label })
                                : t('breakdown.drillAction', { name: line.label })
                            }
                            onClick={(event) => {
                              event.stopPropagation()
                              drill.run()
                            }}
                          >
                            <i style={{ background: line.color }} />
                            <span className="k-u-bd__label" data-mono={line.mono || undefined}>
                              {line.label}
                            </span>
                            <span
                              aria-hidden
                              className="k-u-bd__drill"
                              data-selected={selected || undefined}
                            >
                              {selected ? (
                                <>
                                  <span className="k-u-bd__drill-state">
                                    {t('breakdown.filtered')}
                                  </span>
                                  <span className="k-u-bd__drill-hover">
                                    {t('breakdown.drillClear')}
                                  </span>
                                  <Icon icon={Cancel01Icon} size={11} />
                                </>
                              ) : (
                                <>
                                  <span>{t('breakdown.drillDown')}</span>
                                  <Icon icon={ArrowUpRight01Icon} size={11} />
                                </>
                              )}
                            </span>
                          </button>
                        ) : line.folded ? (
                          <button
                            type="button"
                            className="k-u-bd__row-btn k-u-bd__row-btn--rest"
                            aria-label={t('breakdown.expandAll', { count: all })}
                            onClick={(event) => {
                              event.stopPropagation()
                              setExpanded(true)
                              setHover(null)
                            }}
                          >
                            <i style={{ background: line.color }} />
                            <span className="k-u-bd__label" data-rest="">
                              {line.label}
                            </span>
                          </button>
                        ) : (
                          <>
                            <i style={{ background: line.color }} />
                            <span data-mono={line.mono || undefined}>{line.label}</span>
                          </>
                        )}
                      </th>
                      <td
                        className="k-num"
                        title={
                          line.value !== null && (grouping === 'type' || kind !== 'cost')
                            ? exactCount(line.value)
                            : undefined
                        }
                      >
                        {line.value === null ? t('noPrice') : format(line.value)}
                      </td>
                      {grouping !== 'type' && (
                        <td
                          className="k-num"
                          data-faint=""
                          title={
                            line.side != null && kind === 'cost' ? exactCount(line.side) : undefined
                          }
                        >
                          {line.side == null
                            ? t('noPrice')
                            : kind === 'cost'
                              ? formatCount(line.side)
                              : usd(line.side)}
                        </td>
                      )}
                      <td className="k-num" data-faint="">
                        {line.value === null ? '—' : shareWhole(line.value / total)}
                      </td>
                    </tr>
                  )
                  return line.folded ? (
                    <Tooltip key={line.key}>
                      <TooltipTrigger render={row} />
                      <TooltipContent className="max-w-72 flex-col items-start">
                        {line.folded.slice(0, 12).map((name, index) => (
                          <span key={`${index}-${name}`}>{name}</span>
                        ))}
                        {line.folded.length > 12 &&
                          t('breakdown.andMore', { count: line.folded.length - 12 })}
                      </TooltipContent>
                    </Tooltip>
                  ) : (
                    row
                  )
                })}
              </tbody>
            </table>
          </div>
          {canExpand && (
            <button
              type="button"
              className="k-u-bd__toggle"
              aria-expanded={showAll}
              onClick={() => {
                setExpanded((open) => !open)
                setHover(null)
              }}
            >
              <span>
                {showAll
                  ? t('breakdown.collapseTop', { count: BREAKDOWN_ROWS })
                  : t('breakdown.expandAll', { count: all })}
              </span>
              <span className="k-u-bd__toggle-icon" aria-hidden="true">
                <Icon icon={ArrowDown01Icon} size={13} />
              </span>
            </button>
          )}
        </div>
      )}
      <ChartTip at={hover?.at ?? null}>
        {hover?.at &&
          (() => {
            const line = donutLines.find((l) => l.key === hover.key)
            if (!line) return null
            return (
              <TipRow
                color={line.color}
                label={line.label}
                value={
                  line.value === null
                    ? t('noPrice')
                    : kind === 'cost' && grouping !== 'type'
                      ? usd(line.value)
                      : exactCount(line.value)
                }
              />
            )
          })()}
      </ChartTip>
    </section>
  )
}

/** The lines as parts of one ring, from the top clockwise, the hovered one lit. */
function Donut({
  lines,
  total,
  active,
  onPoint,
}: {
  lines: readonly Line[]
  total: number
  active: string | null
  onPoint: (key: string | null, at: DOMRect | null) => void
}) {
  const r = DONUT / 2 - DONUT_STROKE / 2
  const length = 2 * Math.PI * r
  const parts = lines.map((line) => ((line.value ?? 0) / total) * length)
  const starts = parts.map((_, i) => parts.slice(0, i).reduce((sum, part) => sum + part, 0))
  const point = (key: string) => (event: PointerEvent<SVGCircleElement>) =>
    onPoint(key, new DOMRect(event.clientX, event.clientY - 4, 0, 0))
  return (
    <svg
      aria-hidden
      className="k-u-donut"
      width={DONUT}
      height={DONUT}
      viewBox={`0 0 ${DONUT} ${DONUT}`}
      onPointerLeave={() => onPoint(null, null)}
    >
      {lines.map((line, i) => {
        const part = parts[i]!
        const gap = lines.length > 1 && part > 3 ? DONUT_GAP : 0
        if (part <= 0) return null
        return (
          <circle
            key={line.key}
            cx={DONUT / 2}
            cy={DONUT / 2}
            r={r}
            fill="none"
            stroke={line.color}
            strokeWidth={DONUT_STROKE}
            strokeDasharray={`${Math.max(part - gap, 0.6)} ${length}`}
            strokeDashoffset={-starts[i]!}
            transform={`rotate(-90 ${DONUT / 2} ${DONUT / 2})`}
            data-dim={(active !== null && active !== line.key) || undefined}
            onPointerMove={point(line.key)}
          />
        )
      })}
    </svg>
  )
}
