import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  commitNumberParam,
  parseLiveNumberParam,
  stepNumberParam,
  type PageParam,
  type ParamValue,
} from '@shared/artifact-params'
import { createArtifactTweakCoordinator, TWEAK_PARAMS_SAVE_MS } from '@shared/artifact-tweak-saver'
import { PAGE_MAX, PAGE_MIN, type CanvasPage } from '@shared/canvas-doc'
import { Button } from '@renderer/components/affect/button'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Switch } from '@renderer/components/ui/switch'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { dropUnsaved, keepUnsaved, unsavedAt, unsavedSlot } from '@renderer/stores/artifact-unsaved'
import type { FramePropPatch } from './canvas-arrange'
import { ColorInput } from './edit-panel'
import type { EditorFrame } from './editor'
import { CardHead, KeptNote, Notice, SaveChip, UndoButton, type SaveState } from './tool-parts'
import { useUnsaved } from './unsaved'
import { CLIENT, trackEdits, useViewerEdits } from './viewer-edits'
import { useEditRun } from './use-edit-run'

const tweakCoordinator = createArtifactTweakCoordinator()

type Values = Record<string, ParamValue>

const valuesOf = (params: readonly PageParam[]): Values =>
  Object.fromEntries(params.map((p) => [p.name, p.value]))

/**
 * The Tweak / Properties card for a canvas: in Edit mode it edits the selected frame's name,
 * position and size (plus any tweaks the frame declares); in View mode it shows tweaks alone.
 */
export function TweakCard({
  artifactId,
  version,
  page,
  params,
  frameOf,
  readOnly,
  editMode = false,
  selectionCount = 0,
  canvasSave = null,
  onRetrySave,
  onUndo,
  onUpdateFrame,
}: {
  artifactId: string
  version: number
  /** The frame's link, read when a change is shown on it. */
  page: CanvasPage | null
  params: readonly PageParam[] | null
  frameOf: () => EditorFrame | null
  readOnly: boolean
  editMode?: boolean
  selectionCount?: number
  canvasSave?: SaveState | null
  onRetrySave?: () => void
  onUndo?: (() => void) | null
  onUpdateFrame?: (page: CanvasPage, patch: FramePropPatch) => void
}) {
  const { t } = useTranslation('artifacts')
  if (editMode && !readOnly) {
    return (
      <aside aria-label={t('canvas.props.title')} className="k-av-side k-vt-card">
        {page ? (
          <FramePropertiesBody
            artifactId={artifactId}
            version={version}
            page={page}
            params={params}
            frameOf={frameOf}
            save={canvasSave}
            onRetrySave={onRetrySave}
            onUndo={onUndo ?? null}
            onUpdateFrame={onUpdateFrame}
          />
        ) : (
          <>
            <CardHead
              title={t('canvas.props.title')}
              status={
                canvasSave ? (
                  <SaveChip save={canvasSave} onRetry={() => onRetrySave?.()} />
                ) : undefined
              }
            >
              <UndoButton onUndo={onUndo ?? null} />
            </CardHead>
            <div className="k-vt-body">
              <Notice>
                {selectionCount > 1
                  ? t('canvas.props.multi', { count: selectionCount })
                  : t('canvas.props.none')}
              </Notice>
            </div>
          </>
        )}
      </aside>
    )
  }
  return (
    <aside aria-label={t('tweak.title')} className="k-av-side k-vt-card">
      {page && params ? (
        <TweakBody
          key={`${artifactId}:${page.id}`}
          artifactId={artifactId}
          version={version}
          page={page}
          params={params}
          frameOf={frameOf}
          readOnly={readOnly}
        />
      ) : (
        <>
          <CardHead title={t('tweak.title')} />
          <div className="k-vt-body">
            <Notice>{t('tweak.none')}</Notice>
          </div>
        </>
      )}
    </aside>
  )
}

/** Frame geometry + name editor shown in Edit mode, with declared tweaks below if present. */
function FramePropertiesBody({
  artifactId,
  version,
  page,
  params,
  frameOf,
  save,
  onRetrySave,
  onUndo,
  onUpdateFrame,
}: {
  artifactId: string
  version: number
  page: CanvasPage
  params: readonly PageParam[] | null
  frameOf: () => EditorFrame | null
  save: SaveState | null
  onRetrySave?: () => void
  onUndo: (() => void) | null
  onUpdateFrame?: (page: CanvasPage, patch: FramePropPatch) => void
}) {
  const { t } = useTranslation('artifacts')
  const [name, setName] = useState(page.name)
  const [x, setX] = useState(String(Math.round(page.x)))
  const [y, setY] = useState(String(Math.round(page.y)))
  const [w, setW] = useState(String(Math.round(page.width)))
  const [h, setH] = useState(String(Math.round(page.height)))
  const syncKey = `${page.id}:${page.name}:${Math.round(page.x)}:${Math.round(page.y)}:${Math.round(page.width)}:${Math.round(page.height)}`
  const [shownKey, setShownKey] = useState(syncKey)
  if (shownKey !== syncKey) {
    setShownKey(syncKey)
    setName(page.name)
    setX(String(Math.round(page.x)))
    setY(String(Math.round(page.y)))
    setW(String(Math.round(page.width)))
    setH(String(Math.round(page.height)))
  }

  const commitName = () => {
    const trimmed = name.trim()
    if (!trimmed) {
      setName(page.name)
      return
    }
    if (trimmed !== page.name) onUpdateFrame?.(page, { name: trimmed })
  }
  const commitNum = (field: 'x' | 'y' | 'width' | 'height', raw: string, fallback: number) => {
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) {
      const reset = String(Math.round(fallback))
      if (field === 'x') setX(reset)
      else if (field === 'y') setY(reset)
      else if (field === 'width') setW(reset)
      else setH(reset)
      return
    }
    const clamped =
      field === 'width' || field === 'height'
        ? Math.max(PAGE_MIN, Math.min(PAGE_MAX, Math.round(parsed)))
        : Math.round(parsed)
    const nextStr = String(clamped)
    if (field === 'x') setX(nextStr)
    else if (field === 'y') setY(nextStr)
    else if (field === 'width') setW(nextStr)
    else setH(nextStr)
    if (clamped !== Math.round(fallback)) onUpdateFrame?.(page, { [field]: clamped })
  }
  const onEnterBlur = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') event.currentTarget.blur()
  }

  return (
    <>
      <CardHead
        title={t('canvas.props.title')}
        line={page.name}
        status={save ? <SaveChip save={save} onRetry={() => onRetrySave?.()} /> : undefined}
      >
        <UndoButton onUndo={onUndo} />
      </CardHead>
      <div className="k-vt-body">
        <KeptNote save={save} />
        <div className="k-ce-props">
          <div className="k-ce-props__row">
            <label className="k-ce-props__label" htmlFor="k-ce-prop-name">
              {t('canvas.props.name')}
            </label>
            <input
              id="k-ce-prop-name"
              type="text"
              className="k-vt-input k-ce-props__name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              onBlur={commitName}
              onKeyDown={onEnterBlur}
            />
          </div>
          <div className="k-ce-props__grid">
            <label className="k-ce-field">
              <span>X</span>
              <input
                type="number"
                aria-label="X"
                value={x}
                onChange={(event) => setX(event.target.value)}
                onBlur={() => commitNum('x', x, page.x)}
                onKeyDown={onEnterBlur}
              />
            </label>
            <label className="k-ce-field">
              <span>Y</span>
              <input
                type="number"
                aria-label="Y"
                value={y}
                onChange={(event) => setY(event.target.value)}
                onBlur={() => commitNum('y', y, page.y)}
                onKeyDown={onEnterBlur}
              />
            </label>
            <label className="k-ce-field">
              <span>{t('canvas.props.widthShort')}</span>
              <input
                type="number"
                aria-label={t('canvas.props.width')}
                min={PAGE_MIN}
                max={PAGE_MAX}
                value={w}
                onChange={(event) => setW(event.target.value)}
                onBlur={() => commitNum('width', w, page.width)}
                onKeyDown={onEnterBlur}
              />
            </label>
            <label className="k-ce-field">
              <span>{t('canvas.props.heightShort')}</span>
              <input
                type="number"
                aria-label={t('canvas.props.height')}
                min={PAGE_MIN}
                max={PAGE_MAX}
                value={h}
                onChange={(event) => setH(event.target.value)}
                onBlur={() => commitNum('height', h, page.height)}
                onKeyDown={onEnterBlur}
              />
            </label>
          </div>
        </div>
        {params && params.length > 0 && (
          <div className="k-ce-props__tweaks">
            <h3 className="k-ce-props__sec">{t('tweak.title')}</h3>
            <TweakBody
              key={`${artifactId}:${page.id}`}
              artifactId={artifactId}
              version={version}
              page={page}
              params={params}
              frameOf={frameOf}
              readOnly={false}
              embedded
            />
          </div>
        )}
      </div>
    </>
  )
}

function TweakBody({
  artifactId,
  version,
  page,
  params,
  frameOf,
  readOnly,
  embedded = false,
}: {
  artifactId: string
  version: number
  page: CanvasPage
  params: readonly PageParam[]
  frameOf: () => EditorFrame | null
  readOnly: boolean
  embedded?: boolean
}) {
  const { t } = useTranslation('artifacts')
  // Tweaks of this frame that did not save before the viewer was left, shown again.
  const slot = unsavedSlot({ kind: 'params', frame: page.id })
  const [kept] = useState(() => {
    const change = unsavedAt(artifactId, slot)
    return change?.kind === 'params' ? change : null
  })
  const [initialOverlay] = useState(() =>
    readOnly
      ? { committed: {} as Values, inFlight: null as Values | null }
      : {
          committed: tweakCoordinator.committedValues(artifactId, slot, version),
          inFlight: tweakCoordinator.inFlightValues(artifactId, slot),
        },
  )
  // What the frame held when the card opened, which a row's dot and Reset all put back.
  const [baseline] = useState<Values>(() => ({ ...valuesOf(params), ...initialOverlay.committed }))
  const [values, setValues] = useState<Values>(() => ({
    ...baseline,
    ...initialOverlay.inFlight,
    ...kept?.values,
  }))
  const run = useEditRun(
    artifactId,
    kept
      ? { state: 'failed', error: kept.error }
      : initialOverlay.inFlight
        ? { state: 'pending' }
        : null,
  )
  const mountedRef = useRef(true)
  const valuesRef = useRef(values)
  const frameOfRef = useRef(frameOf)
  const undoingRef = useRef(false)
  const failedUndoRef = useRef(false)
  useEffect(() => {
    valuesRef.current = values
    frameOfRef.current = frameOf
  })
  const [saver] = useState(() =>
    tweakCoordinator.open({
      artifactId,
      frameKey: slot,
      path: page.file,
      version,
      keptValues: kept?.values ?? null,
      keptBaseVersion: kept?.version ?? null,
      delayMs: TWEAK_PARAMS_SAVE_MS,
      save: (input) => host('artifacts.setParams', { ...input, client: CLIENT }),
      isConflict: (reason) => errorCode(reason) === 'conflict',
      onPending: run.pending,
      onWrote: run.wrote,
      onFailed: run.failed,
      onKeepUnsaved: (failedValues, base, reason) => {
        keepUnsaved(artifactId, {
          kind: 'params',
          frame: page.id,
          values: failedValues,
          version: base,
          error: errorMessage(reason),
        })
      },
      onDropUnsaved: () => dropUnsaved(artifactId, slot),
    }),
  )
  const markUndone = run.undone
  useEffect(() => {
    saver.setOnUndone((made, restored) => {
      failedUndoRef.current = false
      markUndone(made)
      if (!mountedRef.current) return
      valuesRef.current = restored
      setValues(restored)
      frameOfRef.current()?.params(restored)
    })
    return () => saver.setOnUndone(null)
  }, [saver, markUndone])
  // The frame shows kept, in-flight, or just-committed tweaks again until they change or save.
  useEffect(() => {
    const restore: Values = {
      ...initialOverlay.committed,
      ...initialOverlay.inFlight,
      ...kept?.values,
    }
    if (Object.keys(restore).length === 0) return
    let tries = 0
    const show = (): boolean => {
      const frame = frameOf()
      frame?.params(restore, true)
      return !!frame
    }
    if (show()) return
    const poll = setInterval(() => {
      if (show() || ++tries > 40) clearInterval(poll)
    }, 100)
    return () => clearInterval(poll)
    // Once, for the frame the card opened on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    saver.setVersion(version)
  }, [saver, version])
  // Flush pending tweaks before switching page, collapsing the Tweak panel, closing, or unloading.
  useEffect(() => {
    mountedRef.current = true
    saver.attach()
    const onPageHide = () => {
      void saver.flushIfScheduled()
    }
    window.addEventListener('pagehide', onPageHide)
    return () => {
      mountedRef.current = false
      window.removeEventListener('pagehide', onPageHide)
      if (saver.hasPending()) trackEdits(artifactId, saver.flushIfScheduled())
      saver.dispose()
    }
  }, [saver, artifactId])

  const runUndo = async (): Promise<boolean> => {
    if (readOnly || !run.undo) return false
    saver.setVersion(version)
    undoingRef.current = true
    failedUndoRef.current = false
    try {
      const made = await run.undo(() => saver.undo(baseline))
      undoingRef.current = false
      if (made === null) return false
      if (mountedRef.current) {
        valuesRef.current = baseline
        setValues(baseline)
        frameOfRef.current()?.params(baseline)
      }
      return true
    } catch (reason: unknown) {
      undoingRef.current = false
      failedUndoRef.current = true
      run.failed(reason)
      return false
    }
  }

  const undo = !readOnly && run.undo ? () => void runUndo() : null

  const saveNow = async (): Promise<boolean> => {
    if (failedUndoRef.current && run.undo) {
      return runUndo()
    }
    return saver.retry()
  }

  const discard = () => {
    failedUndoRef.current = false
    saver.cancel()
    run.dismiss()
  }

  useUnsaved(artifactId, run.save?.state === 'failed', {
    slot,
    isDirty: run.isFailed,
    save: saveNow,
    discard,
  })

  useViewerEdits(artifactId, {
    pending: () => saver.hasPending() || run.isFailed(),
    save: async () => (await saveNow()) && !run.isFailed(),
  })

  const write = () => {
    void saveNow()
  }

  const change = (next: Values) => {
    if (readOnly) return
    const resyncAll = undoingRef.current || failedUndoRef.current
    failedUndoRef.current = false
    const merged = { ...valuesRef.current, ...next }
    valuesRef.current = merged
    setValues(merged)
    frameOf()?.params(next)
    saver.change(resyncAll ? merged : next)
  }

  const changed = params.filter((p) => values[p.name] !== baseline[p.name])
  const reset = (names: readonly string[]) =>
    change(Object.fromEntries(names.map((name) => [name, baseline[name]!])))

  const fields = (
    <>
      <KeptNote save={run.save} />
      <div className="k-vt-fields">
        {params.map((p) => {
          const value = values[p.name]
          const dirty = value !== baseline[p.name]
          return (
            <div key={p.name} className="k-vt-field-row" data-changed={dirty || undefined}>
              <span className="k-vt-field-row__label">
                {dirty && (
                  <button
                    type="button"
                    className="k-vt-dot"
                    aria-label={t('tweak.resetOne', { name: p.label })}
                    title={t('tweak.resetOne', { name: p.label })}
                    onClick={() => reset([p.name])}
                  />
                )}
                <span aria-hidden>{p.label}</span>
              </span>
              <span className="k-vt-field-row__ctl">
                <Control param={p} value={value} onChange={(v) => change({ [p.name]: v })} />
              </span>
            </div>
          )
        })}
      </div>
    </>
  )

  if (embedded) {
    return (
      <>
        {fields}
        {changed.length > 0 && (
          <div className="k-ce-props__reset">
            <Button
              variant="ghost"
              size="sm"
              disabled={readOnly}
              onClick={() => reset(changed.map((p) => p.name))}
            >
              {t('tweak.resetAll')}
            </Button>
          </div>
        )}
      </>
    )
  }

  return (
    <>
      <CardHead
        title={t('tweak.title')}
        line={page.name}
        status={<SaveChip save={run.save} onRetry={write} />}
      >
        <UndoButton onUndo={undo} />
      </CardHead>
      <div className="k-vt-body">{fields}</div>
      <div className="k-vt-foot">
        <span>
          <Button
            variant="ghost"
            size="sm"
            disabled={changed.length === 0 || readOnly}
            onClick={() => reset(changed.map((p) => p.name))}
          >
            {t('tweak.resetAll')}
          </Button>
        </span>
        <p className="k-vt-foot__note">{t('tweak.note')}</p>
      </div>
    </>
  )
}

function Control({
  param,
  value,
  onChange,
}: {
  param: PageParam
  value: ParamValue | undefined
  onChange: (value: ParamValue) => void
}) {
  switch (param.type) {
    case 'color':
      return <ParamColor label={param.label} value={String(value ?? '')} onChange={onChange} />
    case 'boolean':
      return (
        <Switch
          checked={Boolean(value)}
          onCheckedChange={(on) => onChange(on)}
          aria-label={param.label}
        />
      )
    case 'choice':
      return param.options.length <= 3 ? (
        <SegmentedControl<string>
          aria-label={param.label}
          variant="tray"
          size="sm"
          fullWidth
          value={String(value)}
          onChange={onChange}
          options={param.options.map((o) => ({ value: o, label: o }))}
        />
      ) : (
        <select
          aria-label={param.label}
          value={String(value)}
          onChange={(event) => onChange(event.target.value)}
          className="k-vt-select"
        >
          {param.options.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
      )
    case 'number':
      return <ParamNumber param={param} value={Number(value)} onChange={onChange} />
    case 'text':
      return (
        <input
          aria-label={param.label}
          value={String(value ?? '')}
          onChange={(event) => onChange(event.target.value)}
          className="k-vt-input"
        />
      )
  }
}

/** A number setting: what is typed stays while editing, applies live in range, and clamps on commit. */
function ParamNumber({
  param,
  value,
  onChange,
}: {
  param: Extract<PageParam, { type: 'number' }>
  value: number
  onChange: (value: number) => void
}) {
  const [typed, setTyped] = useState(String(value))
  const [shown, setShown] = useState(value)
  if (shown !== value) {
    setShown(value)
    const trimmed = typed.trim()
    if (trimmed === '' || Number(trimmed) !== value) {
      setTyped(String(value))
    }
  }
  const commit = () => {
    const next = commitNumberParam(typed, param.min, param.max, value)
    setTyped(String(next))
    if (next !== value) onChange(next)
  }
  return (
    <span className="k-vt-num">
      <input
        type="text"
        inputMode="decimal"
        role="spinbutton"
        aria-label={param.label}
        aria-valuemin={param.min}
        aria-valuemax={param.max}
        aria-valuenow={value}
        value={typed}
        onChange={(event) => {
          const next = event.target.value
          setTyped(next)
          const live = parseLiveNumberParam(next, param.min, param.max)
          if (live !== null && live !== value) onChange(live)
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            commit()
            event.currentTarget.blur()
            return
          }
          if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            event.preventDefault()
            const next = stepNumberParam(
              typed,
              event.key === 'ArrowUp' ? 1 : -1,
              param.step,
              param.min,
              param.max,
              value,
            )
            setTyped(String(next))
            if (next !== value) onChange(next)
          }
        }}
      />
      {param.unit && <span className="k-vt-num__unit">{param.unit}</span>}
    </span>
  )
}

/** A color setting: what is typed stays until it is a color, which is then set. */
function ParamColor({
  label,
  value,
  onChange,
}: {
  label: string
  value: string
  onChange: (value: string) => void
}) {
  const [typed, setTyped] = useState(value.toUpperCase())
  const [shown, setShown] = useState(value)
  if (shown !== value) {
    setShown(value)
    setTyped(value.toUpperCase())
  }
  return (
    <ColorInput
      label={label}
      value={typed}
      onChange={(next) => {
        setTyped(next)
        if (/^#[0-9a-f]{6}$/i.test(next)) onChange(next.toLowerCase())
      }}
    />
  )
}
