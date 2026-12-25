import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Copy01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  computeGenUiBarChartLayout,
  computeGenUiLineChartLayout,
  GENUI_CHART_DEFAULT_HEIGHT,
} from '@shared/genui-chart'
import {
  evalGenUiCondition,
  evalGenUiExpr,
  interpolateGenUiText,
  type GenUiButtonNode,
  type GenUiChartNode,
  type GenUiNode,
  type GenUiNumberInputNode,
  type GenUiSectionNode,
  type GenUiState,
  type GenUiTableNode,
  type GenUiTabsNode,
  type GenUiTone,
  type GenUiValue,
} from '@shared/genui'
import {
  commitNumberInput,
  parseFiniteNumber,
  parseLiveNumber,
  stepNumberInput,
} from '@shared/numeric-input'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Bar } from '@renderer/components/ui/bar'
import { cn } from '@renderer/lib/utils'
import { rowGlide } from '@renderer/lib/row-glide'

const glideChecks = rowGlide('.ks-genui-check:not(:has(:disabled))')

export interface GenUiDraftControls {
  commit: () => void
  reset: () => void
}

export interface GenUiRenderContext {
  state: GenUiState
  readOnly: boolean
  busy: boolean
  onChange: (key: string, value: GenUiValue) => void
  onButton: (button: GenUiButtonNode) => void
  registerDraft?: (controls: GenUiDraftControls) => () => void
}

const CHART_PALETTE = [
  'var(--focus)',
  'var(--success)',
  'var(--attention-dot)',
  'var(--merged)',
  'var(--agent-teal)',
  'var(--warning)',
  'var(--danger)',
  'var(--text-tertiary)',
]

function toneColor(tone: GenUiTone | undefined, index: number): string {
  switch (tone) {
    case 'accent':
      return 'var(--focus)'
    case 'ok':
      return 'var(--success)'
    case 'warn':
      return 'var(--warning)'
    case 'danger':
      return 'var(--danger)'
    case 'fox':
      return 'var(--attention-dot)'
    case 'neutral':
      return 'var(--text-tertiary)'
    default:
      return CHART_PALETTE[index % CHART_PALETTE.length]!
  }
}

function formatMetricNumber(val: unknown, precision?: number): string {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val.toLocaleString(undefined, {
      minimumFractionDigits: precision ?? 0,
      maximumFractionDigits: precision ?? (Number.isInteger(val) ? 0 : 2),
    })
  }
  if (val === null || val === undefined) return '—'
  return String(val)
}

export function GenUiNodeList({
  nodes,
  ctx,
}: {
  nodes: readonly GenUiNode[]
  ctx: GenUiRenderContext
}) {
  return (
    <>
      {nodes.map((node, index) => (
        <GenUiNodeView key={node.id ?? `${node.type}-${index}`} node={node} ctx={ctx} />
      ))}
    </>
  )
}

export function GenUiNodeView({ node, ctx }: { node: GenUiNode; ctx: GenUiRenderContext }) {
  if (!evalGenUiCondition(node.visibleWhen, ctx.state)) return null

  switch (node.type) {
    case 'stack':
      return (
        <div
          className={cn(
            'ks-genui-stack',
            node.direction === 'horizontal' && 'ks-genui-stack--horizontal',
            node.gap === 'sm' && 'ks-genui-stack--sm',
            node.gap === 'lg' && 'ks-genui-stack--lg',
          )}
        >
          <GenUiNodeList nodes={node.children} ctx={ctx} />
        </div>
      )

    case 'grid': {
      const cols = node.columns ?? 2
      return (
        <div className={cn('ks-genui-grid', `ks-genui-grid--${cols}`)}>
          <GenUiNodeList nodes={node.children} ctx={ctx} />
        </div>
      )
    }

    case 'tabs':
      return <TabsView node={node} ctx={ctx} />

    case 'section':
      return <SectionView node={node} ctx={ctx} />

    case 'divider':
      return <hr className="ks-genui-divider" />

    case 'text':
      return (
        <p
          className={cn(
            'ks-genui-text',
            node.size === 'sm' && 'ks-genui-text--sm',
            node.size === 'lg' && 'ks-genui-text--lg',
            node.mono && 'ks-genui-text--mono',
            node.tone && `ks-genui-tone--${node.tone}`,
          )}
        >
          {interpolateGenUiText(node.content, ctx.state)}
        </p>
      )

    case 'metric': {
      const evaluated = node.expr !== undefined ? evalGenUiExpr(node.expr, ctx.state) : node.value
      const formatted = formatMetricNumber(evaluated, node.precision)
      const deltaText =
        node.deltaExpr !== undefined
          ? String(evalGenUiExpr(node.deltaExpr, ctx.state) ?? '')
          : node.delta !== undefined
            ? interpolateGenUiText(node.delta, ctx.state)
            : null
      return (
        <div className="ks-genui-metric">
          <span className="ks-genui-metric__label">
            {interpolateGenUiText(node.label, ctx.state)}
          </span>
          <span className="ks-genui-metric__value">
            {node.prefix ?? ''}
            {formatted}
            {node.suffix ?? ''}
          </span>
          {deltaText && (
            <span
              className={cn(
                'ks-genui-metric__delta',
                node.deltaTone && `ks-genui-tone--${node.deltaTone}`,
              )}
            >
              {deltaText}
            </span>
          )}
        </div>
      )
    }

    case 'badge':
      return (
        <span className={cn('ks-genui-badge', node.tone && `ks-genui-badge--${node.tone}`)}>
          {interpolateGenUiText(node.text, ctx.state)}
        </span>
      )

    case 'progress': {
      const rawVal =
        node.expr !== undefined
          ? Number(evalGenUiExpr(node.expr, ctx.state) ?? 0)
          : (node.value ?? 0)
      const max = node.max && node.max > 0 ? node.max : 100
      const pct = Math.max(0, Math.min(100, Number.isFinite(rawVal) ? (rawVal / max) * 100 : 0))
      return (
        <div className="ks-genui-progress">
          {node.label && (
            <div className="ks-genui-progress__top">
              <span>{interpolateGenUiText(node.label, ctx.state)}</span>
              <span>{Math.round(pct)}%</span>
            </div>
          )}
          <Bar
            className="ks-genui-progress__track"
            data-tone={node.tone}
            value={pct}
            label={node.label ? interpolateGenUiText(node.label, ctx.state) : `${Math.round(pct)}%`}
          />
        </div>
      )
    }

    case 'kv':
      return (
        <div className="ks-genui-kv">
          {node.items.map((item, idx) => {
            const val =
              item.expr !== undefined
                ? evalGenUiExpr(item.expr, ctx.state)
                : typeof item.value === 'string'
                  ? interpolateGenUiText(item.value, ctx.state)
                  : item.value
            return (
              <div key={`${item.label}-${idx}`} className="ks-genui-kv__row">
                <span className="ks-genui-kv__label">{item.label}</span>
                <span className={cn('ks-genui-kv__value', item.mono && 'ks-genui-text--mono')}>
                  {val === null || val === undefined ? '—' : String(val)}
                </span>
              </div>
            )
          })}
        </div>
      )

    case 'callout':
      return (
        <div
          data-kettu-slot="callout"
          data-tone={node.tone}
          className={cn('ks-genui-callout', node.tone && `ks-genui-callout--${node.tone}`)}
        >
          {node.title && (
            <div className="ks-genui-callout__title">
              {interpolateGenUiText(node.title, ctx.state)}
            </div>
          )}
          <div>{interpolateGenUiText(node.content, ctx.state)}</div>
        </div>
      )

    case 'table':
      return <TableView node={node} ctx={ctx} />

    case 'chart':
      return <ChartView node={node} ctx={ctx} />

    case 'slider': {
      const current =
        typeof ctx.state[node.bind] === 'number' ? (ctx.state[node.bind] as number) : node.min
      const step = node.step ?? 1
      return (
        <div className="ks-genui-field">
          <div className="ks-genui-field__head">
            <label className="ks-genui-field__label" htmlFor={`genui-slider-${node.bind}`}>
              {node.label}
            </label>
            <span className="ks-genui-field__value">
              {current}
              {node.unit ? ` ${node.unit}` : ''}
            </span>
          </div>
          <input
            id={`genui-slider-${node.bind}`}
            type="range"
            className="ks-genui-slider"
            min={node.min}
            max={node.max}
            step={step}
            value={current}
            disabled={ctx.readOnly || ctx.busy}
            onChange={(e) => ctx.onChange(node.bind, Number(e.target.value))}
          />
          {node.marks && node.marks.length > 0 && (
            <div className="ks-genui-slider__marks">
              {node.marks.map((mark) => (
                <span key={`${mark.value}-${mark.label}`}>{mark.label}</span>
              ))}
            </div>
          )}
        </div>
      )
    }

    case 'number_input':
      return <NumberInputView node={node} ctx={ctx} />

    case 'text_input': {
      const current =
        typeof ctx.state[node.bind] === 'string' ? (ctx.state[node.bind] as string) : ''
      return (
        <div className="ks-genui-field">
          <label className="ks-genui-field__label" htmlFor={`genui-text-${node.bind}`}>
            {node.label}
          </label>
          {node.multiline ? (
            <textarea
              id={`genui-text-${node.bind}`}
              className="ks-genui-textarea"
              value={current}
              placeholder={node.placeholder}
              maxLength={node.maxLength}
              disabled={ctx.readOnly || ctx.busy}
              onChange={(e) => ctx.onChange(node.bind, e.target.value)}
            />
          ) : (
            <input
              id={`genui-text-${node.bind}`}
              type="text"
              className="ks-genui-input"
              value={current}
              placeholder={node.placeholder}
              maxLength={node.maxLength}
              disabled={ctx.readOnly || ctx.busy}
              onChange={(e) => ctx.onChange(node.bind, e.target.value)}
            />
          )}
        </div>
      )
    }

    case 'switch': {
      const checked = Boolean(ctx.state[node.bind])
      return (
        <div className="ks-genui-switch">
          <div className="ks-genui-switch__text">
            <span className="ks-genui-field__label">{node.label}</span>
            {node.description && <span className="ks-genui-switch__desc">{node.description}</span>}
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={checked}
            aria-label={node.label}
            className="ks-genui-switch__track"
            disabled={ctx.readOnly || ctx.busy}
            onClick={() => ctx.onChange(node.bind, !checked)}
          >
            <span className="ks-genui-switch__thumb" />
          </button>
        </div>
      )
    }

    case 'segmented': {
      const current = String(ctx.state[node.bind] ?? node.options[0]?.value ?? '')
      return (
        <div className="ks-genui-field">
          {node.label && <span className="ks-genui-field__label">{node.label}</span>}
          <SegmentedControl
            variant="tray"
            size="lg"
            fullWidth
            aria-label={node.label ?? node.bind}
            disabled={ctx.readOnly || ctx.busy}
            value={current}
            onChange={(next) => ctx.onChange(node.bind, next)}
            options={node.options.map((opt) => ({ value: opt.value, label: opt.label }))}
          />
        </div>
      )
    }

    case 'select': {
      const current = String(ctx.state[node.bind] ?? node.options[0]?.value ?? '')
      return (
        <div className="ks-genui-field">
          <label className="ks-genui-field__label" htmlFor={`genui-sel-${node.bind}`}>
            {node.label}
          </label>
          <select
            id={`genui-sel-${node.bind}`}
            className="ks-genui-select"
            value={current}
            disabled={ctx.readOnly || ctx.busy}
            onChange={(e) => ctx.onChange(node.bind, e.target.value)}
          >
            {node.options.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      )
    }

    case 'radio_group': {
      const current = String(ctx.state[node.bind] ?? '')
      const cols = node.columns ?? (node.options.length <= 3 ? node.options.length : 2)
      const colClass =
        cols === 1
          ? 'ks-genui-radio-grid--1'
          : cols === 3
            ? 'ks-genui-radio-grid--3'
            : 'ks-genui-radio-grid--2'
      return (
        <div className="ks-genui-field">
          {node.label && <span className="ks-genui-field__label">{node.label}</span>}
          <div
            className={cn('ks-genui-radio-grid', colClass)}
            role="radiogroup"
            aria-label={node.label ?? node.bind}
          >
            {node.options.map((opt) => (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={current === opt.value}
                className="ks-genui-radio-card"
                disabled={ctx.readOnly || ctx.busy}
                onClick={() => ctx.onChange(node.bind, opt.value)}
              >
                <span className="ks-genui-radio-card__label">{opt.label}</span>
                {opt.description && (
                  <span className="ks-genui-radio-card__desc">{opt.description}</span>
                )}
              </button>
            ))}
          </div>
        </div>
      )
    }

    case 'checkbox_group': {
      const raw = ctx.state[node.bind]
      const selected = new Set(Array.isArray(raw) ? raw : [])
      const toggle = (val: string) => {
        const next = new Set(selected)
        if (next.has(val)) next.delete(val)
        else next.add(val)
        ctx.onChange(node.bind, [...next])
      }
      return (
        <div className="ks-genui-field">
          {node.label && <span className="ks-genui-field__label">{node.label}</span>}
          <div ref={glideChecks} className="ks-genui-checks">
            {node.options.map((opt) => (
              <label key={opt.value} className="ks-genui-check">
                <input
                  type="checkbox"
                  checked={selected.has(opt.value)}
                  disabled={ctx.readOnly || ctx.busy}
                  onChange={() => toggle(opt.value)}
                />
                <span>
                  {opt.label}
                  {opt.description && (
                    <span className="ks-genui-check__desc">{opt.description}</span>
                  )}
                </span>
              </label>
            ))}
          </div>
        </div>
      )
    }

    case 'date_picker': {
      const current =
        typeof ctx.state[node.bind] === 'string' ? (ctx.state[node.bind] as string) : ''
      return (
        <div className="ks-genui-field">
          <label className="ks-genui-field__label" htmlFor={`genui-date-${node.bind}`}>
            {node.label}
          </label>
          <input
            id={`genui-date-${node.bind}`}
            type="date"
            className="ks-genui-input"
            value={current}
            min={node.min}
            max={node.max}
            disabled={ctx.readOnly || ctx.busy}
            onChange={(e) => ctx.onChange(node.bind, e.target.value)}
          />
        </div>
      )
    }

    case 'button':
      return <GenUiButtonView button={node} ctx={ctx} />
  }
}

export function GenUiButtonView({
  button,
  ctx,
  isPrimaryEnter,
}: {
  button: GenUiButtonNode
  ctx: GenUiRenderContext
  isPrimaryEnter?: boolean
}) {
  if (!evalGenUiCondition(button.visibleWhen, ctx.state)) return null
  const behavior = button.behavior ?? 'submit'
  const condDisabled = button.disabledWhen
    ? evalGenUiCondition(button.disabledWhen, ctx.state)
    : false
  const disabled = ctx.busy || condDisabled || (ctx.readOnly && behavior !== 'copy')
  const variant = button.variant ?? (behavior === 'submit' ? 'primary' : 'subtle')

  return (
    <button
      type="button"
      className={cn(
        'ks-genui-btn',
        variant === 'primary' && 'ks-genui-btn--primary',
        variant === 'ghost' && 'ks-genui-btn--ghost',
        variant === 'danger' && 'ks-genui-btn--danger',
      )}
      disabled={disabled}
      data-answer-enter={isPrimaryEnter && behavior === 'submit' ? '' : undefined}
      onClick={() => ctx.onButton(button)}
    >
      {behavior === 'copy' && (
        <HugeiconsIcon icon={Copy01Icon} size={13} strokeWidth={1.9} aria-hidden />
      )}
      {behavior === 'submit' && variant === 'primary' && (
        <HugeiconsIcon icon={Tick02Icon} size={13} strokeWidth={2.1} aria-hidden />
      )}
      <span>{interpolateGenUiText(button.label, ctx.state)}</span>
    </button>
  )
}

function NumberInputView({ node, ctx }: { node: GenUiNumberInputNode; ctx: GenUiRenderContext }) {
  const rawStateValue = ctx.state[node.bind]
  const current = typeof rawStateValue === 'number' ? rawStateValue : (node.min ?? 0)
  const step = node.step ?? 1
  const bounds = useMemo(() => ({ min: node.min, max: node.max }), [node.min, node.max])

  // Null means the field is not actively holding an edited draft, so it mirrors `current`.
  const [draft, setDraft] = useState<string | null>(null)
  // Value at the start of an edit session (when draft moves from null to text), restored when the
  // user leaves the field empty or non-numeric even after intermediate live updates.
  const [editStart, setEditStart] = useState<number | null>(null)
  const [focused, setFocused] = useState(false)
  const [shownCurrent, setShownCurrent] = useState(current)
  const [lastEmitted, setLastEmitted] = useState<number | null>(null)

  if (shownCurrent !== current) {
    setShownCurrent(current)
    if (!focused && draft !== null && current !== lastEmitted) {
      setDraft(null)
      setEditStart(null)
    }
  }
  if (ctx.readOnly && (draft !== null || editStart !== null)) {
    setDraft(null)
    setEditStart(null)
  }

  const latestRef = useRef({
    draft,
    editStart,
    current,
    rawStateValue,
    step,
    bounds,
    bind: node.bind,
    onChange: ctx.onChange,
  })
  useEffect(() => {
    latestRef.current = {
      draft,
      editStart,
      current,
      rawStateValue,
      step,
      bounds,
      bind: node.bind,
      onChange: ctx.onChange,
    }
  })

  const commitNow = useCallback(() => {
    const s = latestRef.current
    if (s.draft === null) return
    const fallback = s.editStart ?? s.current
    const result = commitNumberInput(s.draft, fallback, s.bounds)
    s.draft = null
    s.editStart = null
    setDraft(null)
    setEditStart(null)
    const shouldWrite = result.valid
      ? result.value !== s.rawStateValue
      : s.rawStateValue !== undefined && result.value !== s.rawStateValue
    if (shouldWrite) {
      s.current = result.value
      s.rawStateValue = result.value
      setLastEmitted(result.value)
      s.onChange(s.bind, result.value)
    }
  }, [])

  const resetDraft = useCallback(() => {
    latestRef.current.draft = null
    latestRef.current.editStart = null
    setDraft(null)
    setEditStart(null)
    setLastEmitted(null)
  }, [])

  const registerDraft = ctx.registerDraft
  useEffect(() => {
    if (!registerDraft) return
    return registerDraft({ commit: commitNow, reset: resetDraft })
  }, [registerDraft, commitNow, resetDraft])

  const stepBy = (direction: 1 | -1) => {
    const s = latestRef.current
    const prevRaw = s.rawStateValue
    const fallback = s.editStart ?? s.current
    const source = s.draft ?? String(s.current)
    const next = stepNumberInput(source, direction, s.step, fallback, s.bounds)
    s.draft = null
    s.editStart = null
    s.current = next
    s.rawStateValue = next
    setDraft(null)
    setEditStart(null)
    setLastEmitted(next)
    if (next !== prevRaw) s.onChange(s.bind, next)
  }

  const displayed = ctx.readOnly ? String(current) : (draft ?? String(current))
  const stepBase = draft === null ? current : (parseFiniteNumber(draft) ?? editStart ?? current)

  return (
    <div className="ks-genui-field">
      <label className="ks-genui-field__label" htmlFor={`genui-num-${node.bind}`}>
        {node.label}
      </label>
      <div className="ks-genui-number">
        <button
          type="button"
          className="ks-genui-number__step"
          disabled={ctx.readOnly || ctx.busy || (node.min !== undefined && stepBase <= node.min)}
          onClick={() => stepBy(-1)}
          aria-label={`Decrease ${node.label}`}
        >
          −
        </button>
        <input
          id={`genui-num-${node.bind}`}
          type="text"
          inputMode="decimal"
          role="spinbutton"
          aria-valuemin={node.min}
          aria-valuemax={node.max}
          aria-valuenow={current}
          className="ks-genui-input ks-genui-number__input"
          value={displayed}
          placeholder={node.placeholder}
          disabled={ctx.readOnly || ctx.busy}
          onFocus={() => setFocused(true)}
          onChange={(e) => {
            const nextRaw = e.target.value
            if (latestRef.current.draft === null) {
              latestRef.current.editStart = latestRef.current.current
              setEditStart(latestRef.current.current)
            }
            latestRef.current.draft = nextRaw
            setDraft(nextRaw)
            const live = parseLiveNumber(nextRaw, bounds)
            if (live !== null && live !== latestRef.current.rawStateValue) {
              latestRef.current.current = live
              latestRef.current.rawStateValue = live
              setLastEmitted(live)
              ctx.onChange(node.bind, live)
            }
          }}
          onBlur={() => {
            setFocused(false)
            commitNow()
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey) {
              commitNow()
              e.currentTarget.blur()
              return
            }
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault()
              stepBy(e.key === 'ArrowUp' ? 1 : -1)
            }
          }}
        />
        <button
          type="button"
          className="ks-genui-number__step"
          disabled={ctx.readOnly || ctx.busy || (node.max !== undefined && stepBase >= node.max)}
          onClick={() => stepBy(1)}
          aria-label={`Increase ${node.label}`}
        >
          +
        </button>
        {node.unit && <span className="ks-genui-number__unit">{node.unit}</span>}
      </div>
    </div>
  )
}

function TabsView({ node, ctx }: { node: GenUiTabsNode; ctx: GenUiRenderContext }) {
  const [activeId, setActiveId] = useState(node.defaultTab ?? node.tabs[0]?.id ?? '')
  const active = node.tabs.find((tab) => tab.id === activeId) ?? node.tabs[0]
  return (
    <div>
      <div className="ks-genui-tabs__bar" role="tablist">
        {node.tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={active?.id === tab.id}
            className="ks-genui-tabs__tab"
            onClick={() => setActiveId(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {active && (
        <div className="ks-genui-stack">
          <GenUiNodeList nodes={active.children} ctx={ctx} />
        </div>
      )}
    </div>
  )
}

function SectionView({ node, ctx }: { node: GenUiSectionNode; ctx: GenUiRenderContext }) {
  const [open, setOpen] = useState(node.defaultOpen ?? true)
  return (
    <div className="ks-genui-section">
      {node.collapsible ? (
        <button
          type="button"
          className="ks-genui-section__head ks-genui-section__head--btn"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <div>
            <div className="ks-genui-section__title">{node.title}</div>
            {node.subtitle && <div className="ks-genui-section__subtitle">{node.subtitle}</div>}
          </div>
          <HugeiconsIcon
            icon={open ? ArrowDown01Icon : ArrowRight01Icon}
            size={14}
            strokeWidth={1.9}
            aria-hidden
          />
        </button>
      ) : (
        <div className="ks-genui-section__head">
          <div>
            <div className="ks-genui-section__title">{node.title}</div>
            {node.subtitle && <div className="ks-genui-section__subtitle">{node.subtitle}</div>}
          </div>
        </div>
      )}
      {open && (
        <div className="ks-genui-stack">
          <GenUiNodeList nodes={node.children} ctx={ctx} />
        </div>
      )}
    </div>
  )
}

function TableView({ node, ctx }: { node: GenUiTableNode; ctx: GenUiRenderContext }) {
  const { t } = useTranslation('session')
  const [query, setQuery] = useState('')
  const [activeFilterIdx, setActiveFilterIdx] = useState<number | null>(null)
  const [sortKey, setSortKey] = useState<string | null>(node.defaultSort?.key ?? null)
  const [sortDesc, setSortDesc] = useState<boolean>(node.defaultSort?.desc ?? false)

  const selectable = node.selectable ?? 'none'
  const bindKey = node.bindSelection
  const selectedIds = useMemo(() => {
    if (!bindKey) return new Set<string>()
    const raw = ctx.state[bindKey]
    if (Array.isArray(raw)) return new Set(raw)
    if (typeof raw === 'string' && raw !== '') return new Set([raw])
    return new Set<string>()
  }, [bindKey, ctx.state])

  const filteredRows = useMemo(() => {
    let rows = node.rows
    if (activeFilterIdx !== null && node.filters?.[activeFilterIdx]) {
      const f = node.filters[activeFilterIdx]!
      rows = rows.filter((row) => row[f.key] === f.value)
    }
    const q = query.trim().toLowerCase()
    if (q) {
      rows = rows.filter((row) =>
        node.columns.some((col) =>
          String(row[col.key] ?? '')
            .toLowerCase()
            .includes(q),
        ),
      )
    }
    if (sortKey) {
      const copy = [...rows]
      copy.sort((a, b) => {
        const va = a[sortKey]
        const vb = b[sortKey]
        if (typeof va === 'number' && typeof vb === 'number') {
          return sortDesc ? vb - va : va - vb
        }
        const cmp = String(va ?? '').localeCompare(String(vb ?? ''), undefined, { numeric: true })
        return sortDesc ? -cmp : cmp
      })
      return copy
    }
    return rows
  }, [activeFilterIdx, node.columns, node.filters, node.rows, query, sortDesc, sortKey])

  const toggleSort = (key: string) => {
    if (sortKey === key) setSortDesc((d) => !d)
    else {
      setSortKey(key)
      setSortDesc(false)
    }
  }

  const toggleRow = (rowId: string) => {
    if (ctx.readOnly || ctx.busy || selectable === 'none' || !bindKey) return
    if (selectable === 'single') {
      ctx.onChange(bindKey, selectedIds.has(rowId) ? '' : rowId)
      return
    }
    const next = new Set(selectedIds)
    if (next.has(rowId)) next.delete(rowId)
    else next.add(rowId)
    ctx.onChange(bindKey, [...next])
  }

  const toggleAllVisible = () => {
    if (ctx.readOnly || ctx.busy || selectable !== 'multi' || !bindKey) return
    const allSelected =
      filteredRows.length > 0 && filteredRows.every((row) => selectedIds.has(row.id))
    const next = new Set(selectedIds)
    for (const row of filteredRows) {
      if (allSelected) next.delete(row.id)
      else next.add(row.id)
    }
    ctx.onChange(bindKey, [...next])
  }

  const showToolbar = Boolean(node.searchable || (node.filters && node.filters.length > 0))

  return (
    <div className="ks-genui-table-wrap">
      {showToolbar && (
        <div className="ks-genui-table__toolbar">
          {node.searchable && (
            <input
              type="search"
              className="ks-genui-table__search"
              value={query}
              placeholder={node.searchPlaceholder ?? t('genui.searchTable')}
              onChange={(e) => setQuery(e.target.value)}
            />
          )}
          {node.filters && node.filters.length > 0 && (
            <div className="ks-genui-table__filters">
              <button
                type="button"
                className="ks-genui-table__chip"
                aria-pressed={activeFilterIdx === null}
                onClick={() => setActiveFilterIdx(null)}
              >
                {t('genui.filterAll')}
              </button>
              {node.filters.map((f, idx) => (
                <button
                  key={`${f.key}-${idx}`}
                  type="button"
                  className="ks-genui-table__chip"
                  aria-pressed={activeFilterIdx === idx}
                  onClick={() => setActiveFilterIdx(activeFilterIdx === idx ? null : idx)}
                >
                  {f.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      <div className="ks-genui-table__scroll">
        <table className="ks-genui-table">
          <thead>
            <tr>
              {selectable !== 'none' && (
                <th style={{ width: 32 }}>
                  {selectable === 'multi' && (
                    <input
                      type="checkbox"
                      aria-label={t('genui.selectAll')}
                      checked={
                        filteredRows.length > 0 &&
                        filteredRows.every((row) => selectedIds.has(row.id))
                      }
                      disabled={ctx.readOnly || ctx.busy}
                      onChange={toggleAllVisible}
                    />
                  )}
                </th>
              )}
              {node.columns.map((col) => (
                <th
                  key={col.key}
                  data-numeric={col.numeric ? 'true' : undefined}
                  data-sortable={col.sortable ? 'true' : undefined}
                  onClick={col.sortable ? () => toggleSort(col.key) : undefined}
                >
                  {col.label}
                  {col.sortable && sortKey === col.key ? (sortDesc ? ' ↓' : ' ↑') : ''}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filteredRows.length === 0 ? (
              <tr>
                <td
                  colSpan={node.columns.length + (selectable !== 'none' ? 1 : 0)}
                  className="ks-genui-table__empty"
                >
                  {t('genui.emptyTable')}
                </td>
              </tr>
            ) : (
              filteredRows.map((row) => {
                const isSelected = selectedIds.has(row.id)
                return (
                  <tr
                    key={row.id}
                    data-selected={isSelected ? 'true' : undefined}
                    data-clickable={selectable !== 'none' && !ctx.readOnly ? 'true' : undefined}
                    onClick={selectable !== 'none' ? () => toggleRow(row.id) : undefined}
                  >
                    {selectable !== 'none' && (
                      <td>
                        <input
                          type={selectable === 'single' ? 'radio' : 'checkbox'}
                          checked={isSelected}
                          disabled={ctx.readOnly || ctx.busy}
                          onChange={() => toggleRow(row.id)}
                          onClick={(e) => e.stopPropagation()}
                        />
                      </td>
                    )}
                    {node.columns.map((col) => {
                      const cell = row[col.key]
                      return (
                        <td
                          key={col.key}
                          data-numeric={col.numeric ? 'true' : undefined}
                          className={col.mono ? 'ks-genui-text--mono' : undefined}
                        >
                          {cell === null || cell === undefined ? '—' : String(cell)}
                        </td>
                      )
                    })}
                  </tr>
                )
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function ChartView({ node, ctx }: { node: GenUiChartNode; ctx: GenUiRenderContext }) {
  const { t } = useTranslation('session')
  const [localSelected, setLocalSelected] = useState<string | null>(null)
  const selectedLabel =
    node.bindSelected && typeof ctx.state[node.bindSelected] === 'string'
      ? (ctx.state[node.bindSelected] as string)
      : localSelected

  const pick = (label: string) => {
    const next = selectedLabel === label ? '' : label
    setLocalSelected(next || null)
    if (node.bindSelected && !ctx.readOnly && !ctx.busy) {
      ctx.onChange(node.bindSelected, next)
    }
  }

  const height = node.height ?? GENUI_CHART_DEFAULT_HEIGHT
  const activePoint = node.data.find((d) => d.label === selectedLabel)

  if (node.chartType === 'donut') {
    const total = node.data.reduce((sum, d) => sum + Math.max(0, d.value), 0)
    const size = Math.min(height, 168)
    const r = size * 0.36
    const cx = size / 2
    const cy = size / 2
    const circumference = 2 * Math.PI * r
    const slices = node.data.reduce<
      { d: (typeof node.data)[number]; idx: number; dash: number; offset: number }[]
    >((list, d, idx) => {
      const prevFrac =
        idx === 0
          ? 0
          : list.reduce((sum, item) => sum + (total > 0 ? Math.max(0, item.d.value) / total : 0), 0)
      const frac = total > 0 ? Math.max(0, d.value) / total : 0
      list.push({ d, idx, dash: frac * circumference, offset: -prevFrac * circumference })
      return list
    }, [])
    return (
      <div className="ks-genui-chart">
        <div className="ks-genui-chart__donut-wrap">
          <svg
            width={size}
            height={size}
            viewBox={`0 0 ${size} ${size}`}
            className="ks-genui-chart__svg"
            style={{ width: size, flexShrink: 0 }}
          >
            {slices.map(({ d, idx, dash, offset }) => {
              const isSelected = selectedLabel === d.label
              return (
                <circle
                  key={`${d.label}-${idx}`}
                  cx={cx}
                  cy={cy}
                  r={r}
                  fill="none"
                  stroke={toneColor(d.tone, idx)}
                  strokeWidth={isSelected ? 22 : 17}
                  strokeDasharray={`${dash} ${circumference}`}
                  strokeDashoffset={offset}
                  transform={`rotate(-90 ${cx} ${cy})`}
                  opacity={selectedLabel && !isSelected ? 0.42 : 1}
                  className="ks-genui-chart__bar"
                  onClick={() => pick(d.label)}
                />
              )
            })}
            <text
              x={cx}
              y={cy - 2}
              textAnchor="middle"
              fill="var(--text-primary)"
              fontSize="15"
              fontWeight="600"
            >
              {activePoint ? activePoint.value : total}
              {node.unit ?? ''}
            </text>
            <text
              x={cx}
              y={cy + 14}
              textAnchor="middle"
              fill="var(--text-tertiary)"
              fontSize="10.5"
            >
              {activePoint ? activePoint.label : t('genui.chartTotal')}
            </text>
          </svg>
          <div className="ks-genui-chart__legend">
            {node.data.map((d, idx) => {
              const pct = total > 0 ? Math.round((Math.max(0, d.value) / total) * 100) : 0
              return (
                <button
                  key={`${d.label}-${idx}`}
                  type="button"
                  className="ks-genui-chart__legend-row"
                  data-selected={selectedLabel === d.label ? 'true' : undefined}
                  onClick={() => pick(d.label)}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                    <span
                      className="ks-genui-chart__swatch"
                      style={{ background: toneColor(d.tone, idx) }}
                    />
                    <span>{d.label}</span>
                  </span>
                  <span style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {d.value}
                    {node.unit ?? ''} ({pct}%)
                  </span>
                </button>
              )
            })}
          </div>
        </div>
        {activePoint?.note && <div className="ks-genui-chart__note">{activePoint.note}</div>}
      </div>
    )
  }

  const values = node.data.map((d) => d.value)

  if (node.chartType === 'line') {
    const layout = computeGenUiLineChartLayout(values, { height })
    return (
      <div className="ks-genui-chart">
        <svg
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          className="ks-genui-chart__svg"
          style={{ height: layout.height }}
        >
          {layout.areaPath && (
            <path d={layout.areaPath} fill="color-mix(in srgb, var(--focus) 12%, transparent)" />
          )}
          <line
            x1={layout.plotLeft}
            y1={layout.zeroY}
            x2={layout.plotRight}
            y2={layout.zeroY}
            stroke={layout.scale.hasNegative ? 'var(--border-strong)' : 'var(--border-subtle)'}
            strokeWidth={1}
          />
          {layout.scale.hasNegative && (
            <text
              x={layout.plotLeft - 6}
              y={layout.zeroY}
              textAnchor="end"
              dominantBaseline="central"
              fill="var(--text-tertiary)"
              fontSize="10"
            >
              0
            </text>
          )}
          <polyline
            fill="none"
            stroke="var(--focus)"
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
            points={layout.polylinePoints}
          />
          {node.data.map((d, idx) => {
            const pt = layout.points[idx]!
            const isSelected = selectedLabel === d.label
            return (
              <Fragment key={`${d.label}-${idx}`}>
                <circle
                  cx={pt.x}
                  cy={pt.y}
                  r={isSelected ? 5.5 : 4}
                  fill={toneColor(d.tone, 0)}
                  stroke="var(--bg-surface)"
                  strokeWidth={1.5}
                  className="ks-genui-chart__bar"
                  onClick={() => pick(d.label)}
                />
                <text
                  x={pt.x}
                  y={pt.valueLabelY}
                  textAnchor="middle"
                  fill="var(--text-secondary)"
                  fontSize="10.5"
                >
                  {d.value}
                  {node.unit ?? ''}
                </text>
                <text
                  x={pt.x}
                  y={layout.categoryLabelY}
                  textAnchor="middle"
                  fill={isSelected ? 'var(--link)' : 'var(--text-tertiary)'}
                  fontSize="10.5"
                  fontWeight={isSelected ? 600 : 400}
                >
                  {d.label}
                </text>
              </Fragment>
            )
          })}
        </svg>
        {activePoint?.note && <div className="ks-genui-chart__note">{activePoint.note}</div>}
      </div>
    )
  }

  // Bar chart
  const layout = computeGenUiBarChartLayout(values, { height })
  return (
    <div className="ks-genui-chart">
      <svg
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        className="ks-genui-chart__svg"
        style={{ height: layout.height }}
      >
        <line
          x1={layout.plotLeft}
          y1={layout.zeroY}
          x2={layout.plotRight}
          y2={layout.zeroY}
          stroke={layout.scale.hasNegative ? 'var(--border-strong)' : 'var(--border-subtle)'}
          strokeWidth={1}
        />
        {layout.scale.hasNegative && (
          <text
            x={layout.plotLeft - 6}
            y={layout.zeroY}
            textAnchor="end"
            dominantBaseline="central"
            fill="var(--text-tertiary)"
            fontSize="10"
          >
            0
          </text>
        )}
        {node.data.map((d, idx) => {
          const bar = layout.bars[idx]!
          const isSelected = selectedLabel === d.label
          return (
            <g
              key={`${d.label}-${idx}`}
              className="ks-genui-chart__bar"
              onClick={() => pick(d.label)}
            >
              <path
                d={bar.path}
                fill={toneColor(d.tone, idx)}
                opacity={selectedLabel && !isSelected ? 0.42 : 1}
              />
              <text
                x={bar.centerX}
                y={bar.valueLabelY}
                textAnchor="middle"
                fill="var(--text-secondary)"
                fontSize="10.5"
              >
                {d.value}
                {node.unit ?? ''}
              </text>
              <text
                x={bar.centerX}
                y={layout.categoryLabelY}
                textAnchor="middle"
                fill={isSelected ? 'var(--link)' : 'var(--text-tertiary)'}
                fontSize="10.5"
                fontWeight={isSelected ? 600 : 400}
              >
                {d.label}
              </text>
            </g>
          )
        })}
      </svg>
      {activePoint?.note && <div className="ks-genui-chart__note">{activePoint.note}</div>}
    </div>
  )
}
