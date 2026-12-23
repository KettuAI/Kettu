import { useEffect, useRef, useState } from 'react'
import { SlidersHorizontalIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PageParam, ParamValue } from '@shared/artifact-params'
import { createArtifactTweakCoordinator, TWEAK_PARAMS_SAVE_MS } from '@shared/artifact-tweak-saver'
import type { CanvasPage } from '@shared/canvas-doc'
import { Button } from '@renderer/components/affect/button'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Switch } from '@renderer/components/ui/switch'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { dropUnsaved, keepUnsaved, unsavedAt, unsavedSlot } from '@renderer/stores/artifact-unsaved'
import { ColorInput } from './edit-panel'
import type { EditorFrame } from './editor'
import { CardHead, KeptNote, Notice, SaveChip, UndoButton } from './tool-parts'
import { useUnsaved } from './unsaved'
import { trackEdits, useViewerEdits } from './viewer-edits'
import { useEditRun } from './use-edit-run'

const tweakCoordinator = createArtifactTweakCoordinator()

type Values = Record<string, ParamValue>

const valuesOf = (params: readonly PageParam[]): Values =>
  Object.fromEntries(params.map((p) => [p.name, p.value]))

/**
 * The Tweak card for one frame: a row for each setting it declares, a control by the setting's
 * type, changed rows marked with a dot that puts them back, and Reset all. A change shows at once
 * and is written as the user's version a moment after they stop.
 */
export function TweakCard({
  artifactId,
  version,
  page,
  params,
  frameOf,
  readOnly,
}: {
  artifactId: string
  version: number
  /** The frame's link, read when a change is shown on it. */
  page: CanvasPage | null
  params: readonly PageParam[] | null
  frameOf: () => EditorFrame | null
  readOnly: boolean
}) {
  const { t } = useTranslation('artifacts')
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
          <CardHead icon={SlidersHorizontalIcon} title={t('tweak.title')} />
          <div className="k-vt-body">
            <Notice>{t('tweak.none')}</Notice>
          </div>
        </>
      )}
    </aside>
  )
}

function TweakBody({
  artifactId,
  version,
  page,
  params,
  frameOf,
  readOnly,
}: {
  artifactId: string
  version: number
  page: CanvasPage
  params: readonly PageParam[]
  frameOf: () => EditorFrame | null
  readOnly: boolean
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
      save: (input) => host('artifacts.setParams', input),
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

  return (
    <>
      <CardHead
        icon={SlidersHorizontalIcon}
        title={t('tweak.title')}
        sub={page.name}
        status={<SaveChip save={run.save} onRetry={write} />}
      >
        <UndoButton onUndo={undo} />
      </CardHead>
      <div className="k-vt-body">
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
      </div>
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
      return (
        <span className="k-vt-num">
          <input
            type="number"
            aria-label={param.label}
            min={param.min}
            max={param.max}
            step={param.step}
            value={Number(value)}
            onChange={(event) => {
              const n = Number(event.target.value)
              if (Number.isFinite(n)) onChange(Math.min(param.max, Math.max(param.min, n)))
            }}
          />
          {param.unit && <span className="k-vt-num__unit">{param.unit}</span>}
        </span>
      )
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
