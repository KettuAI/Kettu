import { memo, useCallback, useMemo, useState, type PointerEvent, type UIEvent } from 'react'
import { ArrowDown01Icon, Cancel01Icon, FilterIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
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
/** 展开全量明细时每次增量挂载的行数，避免上千个项目一次性撑爆 DOM 与 subgrid 排版。 */
const EXPAND_BATCH_SIZE = 60
/** 滚动容器距底部小于该像素值时自动追加下一批明细行。 */
const EXPAND_PREFETCH_PX = 120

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
    agent === 'all' || (Array.isArray(agent) && agent.length > 1)
      ? ['model', 'project', 'agent', 'type']
      : ['model', 'project', 'type']
  const [innerGrouping, setInnerGrouping] = useState<Grouping>(defaultGrouping)
  const chosen = controlledGrouping ?? innerGrouping
  const grouping = groupings.includes(chosen) ? chosen : 'model'
  const [innerExpanded, setInnerExpanded] = useState(defaultExpanded)
  const expanded = controlledExpanded ?? innerExpanded
  const setGrouping = (next: Grouping) => {
    if (onGroupingChange) onGroupingChange(next)
    else setInnerGrouping(next)
  }
  const setExpanded = useCallback(
    (next: boolean | ((was: boolean) => boolean)) => {
      const resolved = typeof next === 'function' ? next(expanded) : next
      if (onExpandedChange) onExpandedChange(resolved)
      else setInnerExpanded(resolved)
    },
    [expanded, onExpandedChange],
  )
  const [visibleCount, setVisibleCount] = useState(EXPAND_BATCH_SIZE)
  // 仅保存当前激活的环形图分片键及提示位置：表格内划过多个“其余项”行时 donutKey 恒为 REST_KEY，可跳过整表重渲染。
  const [hover, setHover] = useState<{ donutKey: string; at: DOMRect | null } | null>(null)
  const counted = kind === 'requests' || kind === 'turns'
  const formatCount = useCallback((value: number) => tokens(value, tokenUnit), [tokenUnit])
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
        ? usageAgentName(row.key as AgentId, summary.agents)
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
  const visibleLines = useMemo(
    () => (showAll ? allLines.slice(0, visibleCount) : donutLines),
    [showAll, allLines, visibleCount, donutLines],
  )
  const remaining = showAll ? Math.max(0, allLines.length - visibleLines.length) : 0
  const total = useMemo(
    () => donutLines.reduce((sum, line) => sum + (line.value ?? 0), 0),
    [donutLines],
  )
  const noSplit = grouping === 'type' && counted
  // A turn counts for each of its models, so theirs can add up to more than there were.
  const shared = grouping === 'model' && kind === 'turns' && total > facts.parts.turns
  const cache = fromCache(facts.parts)
  const tokensTotal = facts.tokens

  const donutActive = hover?.donutKey ?? null
  // 表格内悬停由纯 CSS tbody:hover 控制暗淡，仅在鼠标悬停环形图时才向行传递高亮分片键。
  const fromDonutKey = hover?.at ? hover.donutKey : null

  const handleGroupingChange = (next: Grouping) => {
    setGrouping(next)
    setExpanded(false)
    setVisibleCount(EXPAND_BATCH_SIZE)
    setHover(null)
  }

  const handleExpandAll = useCallback(() => {
    setExpanded(true)
    setVisibleCount(EXPAND_BATCH_SIZE)
    setHover(null)
  }, [setExpanded])

  const handleLoadMore = useCallback(() => {
    setVisibleCount((count) => Math.min(allLines.length, count + EXPAND_BATCH_SIZE))
  }, [allLines.length])

  const handleScroll = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      if (!showAll || remaining <= 0) return
      const el = event.currentTarget
      if (el.scrollHeight - el.scrollTop - el.clientHeight <= EXPAND_PREFETCH_PX) {
        setVisibleCount((count) => Math.min(allLines.length, count + EXPAND_BATCH_SIZE))
      }
    },
    [showAll, remaining, allLines.length],
  )

  const handleRowHover = useCallback((donutKey: string) => {
    setHover((prev) =>
      prev && prev.at === null && prev.donutKey === donutKey ? prev : { donutKey, at: null },
    )
  }, [])

  const handleDonutPoint = useCallback((key: string | null, at: DOMRect | null) => {
    setHover(key === null ? null : { donutKey: key, at })
  }, [])

  const handleDrill = useCallback(
    (key: string, selected: boolean) => {
      if (grouping === 'model') onDrillModel?.(selected ? null : key)
      else if (grouping === 'project') onDrillProject?.(selected ? null : key)
      else if (grouping === 'agent') onDrillAgent?.(selected ? 'all' : (key as AgentId))
    },
    [grouping, onDrillModel, onDrillProject, onDrillAgent],
  )

  const canDrill =
    (grouping === 'model' && Boolean(onDrillModel)) ||
    (grouping === 'project' && Boolean(onDrillProject)) ||
    (grouping === 'agent' && Boolean(onDrillAgent))

  const selectedKey =
    grouping === 'model'
      ? selectedModel
      : grouping === 'project'
        ? selectedProject
        : grouping === 'agent'
          ? agent
          : null

  return (
    <section
      data-kettu-slot="usage-chart"
      className={`k-u-card k-u-bd ${className ?? ''}`}
      aria-labelledby="breakdown-title"
    >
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
              onPoint={handleDonutPoint}
            />
            <div className="k-u-bd__sum">
              <strong
                className="k-num"
                title={
                  grouping === 'type' || kind !== 'cost'
                    ? exactCount(shared ? facts.parts.turns : total)
                    : undefined
                }
              >
                {grouping === 'type'
                  ? formatCount(total)
                  : format(shared ? facts.parts.turns : total)}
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
          <div
            className="k-u-bd__scroll"
            data-expanded={showAll || undefined}
            onScroll={showAll ? handleScroll : undefined}
          >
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
                {visibleLines.map((line) => {
                  const selected = canDrill && !line.folded && selectedKey === line.key
                  const rowActive = fromDonutKey !== null && line.donutKey === fromDonutKey
                  const rowDim = fromDonutKey !== null && !rowActive
                  return (
                    <BreakdownTableRow
                      key={line.key}
                      line={line}
                      grouping={grouping}
                      kind={kind}
                      total={total}
                      all={all}
                      canDrill={canDrill && !line.folded}
                      selected={selected}
                      rowActive={rowActive}
                      rowDim={rowDim}
                      format={format}
                      formatCount={formatCount}
                      onHover={handleRowHover}
                      onDrill={handleDrill}
                      onExpand={handleExpandAll}
                    />
                  )
                })}
              </tbody>
            </table>
            {remaining > 0 && (
              <button type="button" className="k-u-bd__more" onClick={handleLoadMore}>
                {t('breakdown.andMore', { count: remaining })}
              </button>
            )}
          </div>
          {shared && <p className="k-u-bd__note">{t('breakdown.sharedTurns')}</p>}
          {canExpand && (
            <button
              type="button"
              className="k-u-bd__toggle"
              aria-expanded={showAll}
              onClick={() => {
                setExpanded((open) => !open)
                setVisibleCount(EXPAND_BATCH_SIZE)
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
            const line = donutLines.find((l) => l.key === hover.donutKey)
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

/** 经 memo 隔离的单行明细，环形图悬停切换时仅重渲染受影响行。 */
const BreakdownTableRow = memo(function BreakdownTableRow({
  line,
  grouping,
  kind,
  total,
  all,
  canDrill,
  selected,
  rowActive,
  rowDim,
  format,
  formatCount,
  onHover,
  onDrill,
  onExpand,
}: {
  line: Line
  grouping: Grouping
  kind: MetricKind
  total: number
  all: number
  canDrill: boolean
  selected: boolean
  rowActive: boolean
  rowDim: boolean
  format: (value: number) => string
  formatCount: (value: number) => string
  onHover: (donutKey: string) => void
  onDrill: (key: string, selected: boolean) => void
  onExpand: () => void
}) {
  const { t } = useTranslation('usage')
  const clickable = canDrill || Boolean(line.folded)
  const onRowClick = canDrill
    ? () => onDrill(line.key, selected)
    : line.folded
      ? onExpand
      : undefined
  const row = (
    <tr
      data-on={rowActive || undefined}
      data-dim={rowDim || undefined}
      data-clickable={clickable || undefined}
      data-selected={selected || undefined}
      onPointerEnter={() => onHover(line.donutKey)}
      onClick={onRowClick}
    >
      <th scope="row" title={clickable ? undefined : line.title}>
        {canDrill ? (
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
              onDrill(line.key, selected)
            }}
          >
            <i style={{ background: line.color }} />
            <span className="k-u-bd__label" data-mono={line.mono || undefined}>
              {line.label}
            </span>
            <span aria-hidden className="k-u-bd__drill" data-selected={selected || undefined}>
              {selected ? (
                <>
                  <span className="k-u-bd__drill-state">{t('breakdown.filtered')}</span>
                  <span className="k-u-bd__drill-hover">{t('breakdown.drillClear')}</span>
                  <Icon icon={Cancel01Icon} size={11} />
                </>
              ) : (
                <>
                  <span>{t('breakdown.drillDown')}</span>
                  <Icon icon={FilterIcon} size={11} />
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
              onExpand()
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
          title={line.side != null && kind === 'cost' ? exactCount(line.side) : undefined}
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
    <Tooltip>
      <TooltipTrigger render={row} />
      <TooltipContent className="max-w-72 flex-col items-start">
        {line.folded.slice(0, 12).map((name, index) => (
          <span key={`${index}-${name}`}>{name}</span>
        ))}
        {line.folded.length > 12 && t('breakdown.andMore', { count: line.folded.length - 12 })}
      </TooltipContent>
    </Tooltip>
  ) : (
    row
  )
})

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
