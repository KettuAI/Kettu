// Settings > Conversation: how a model reads in one line. Its parts are dragged into order and
// clicked away, with the line they give under them.

import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { DragDropProvider, type DragEndEvent, type DragOverEvent } from '@dnd-kit/react'
import { isSortable, useSortable } from '@dnd-kit/react/sortable'
import { ArrowDown01Icon, DragDropVerticalIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  DEFAULT_MODEL_LINE,
  isDefaultModelLine,
  MODEL_LINE_SOURCES,
  type ModelLine,
  type ModelLinePart,
} from '@shared/model-line'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { pressSensors } from '@renderer/components/tab-sensors'
import { ModelParts } from '@renderer/features/agents/model-words'
import { useLevelName } from '@renderer/features/session/composer/level-name'
import { ControlError, Segmented, SetButton } from './controls'
import { BlockLine } from './rows'
import { useApply } from './use-apply'
import { useSettings } from './use-settings'

/** A model behind a gateway, which has all there is to arrange. */
const SAMPLE = {
  name: 'Sonnet 5.5',
  effort: 'high',
  origin: { source: 'OpenRouter', upstream: 'Anthropic' },
}

const moved = (order: readonly ModelLinePart[], from: number, to: number): ModelLinePart[] => {
  const next = [...order]
  next.splice(to, 0, ...next.splice(from, 1))
  return next
}

function Part({
  part,
  index,
  on,
  hint,
  onToggle,
  onMove,
}: {
  part: ModelLinePart
  index: number
  on: boolean
  /** The id of the words that tell the keys. */
  hint: string
  onToggle: () => void
  onMove: (by: -1 | 1) => void
}) {
  const { t } = useTranslation('settings')
  const { ref, isDragging } = useSortable({ id: part, index })
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    onMove(event.key === 'ArrowLeft' ? -1 : 1)
  }
  return (
    // A switch and not a pressed button, whose state the drag library sets to whether it is dragged.
    <button
      ref={ref}
      type="button"
      role="switch"
      aria-checked={on}
      aria-readonly={part === 'model' || undefined}
      aria-roledescription=""
      aria-describedby={hint}
      title={part === 'model' ? t('conversation.modelLine.always') : undefined}
      data-active={on ? '' : undefined}
      data-dragging={isDragging ? '' : undefined}
      className="k-multi-pill k-model-line__part"
      onClick={onToggle}
      onKeyDown={onKeyDown}
    >
      <Icon icon={DragDropVerticalIcon} size={15} />
      {on && <Icon icon={Tick02Icon} size={13} />}
      <span>{t(`conversation.modelLine.parts.${part}`)}</span>
    </button>
  )
}

export function ModelLineChoice({ text }: { text: ReactNode }) {
  const { t } = useTranslation('settings')
  const { modelLine: line, effortTranslated } = useSettings().appearance
  const levelName = useLevelName(effortTranslated)
  const [apply, error] = useApply()
  const hint = useId()
  const parts = useRef<HTMLDivElement>(null)
  // The order under the pointer, for the preview, until the change is saved.
  const [dragged, setDragged] = useState<ModelLinePart[] | null>(null)
  // A drag that changed nothing puts the parts back as they were.
  const [drawn, setDrawn] = useState(0)

  const save = (next: Partial<ModelLine>) =>
    apply({ appearance: { modelLine: { ...line, ...next } } })
  const toggle = (part: ModelLinePart) => {
    if (part === 'model') return
    const others = line.hidden.filter((one) => one !== part)
    void save({ hidden: line.hidden.includes(part) ? others : [...others, part] })
  }
  const move = (from: number, to: number) => {
    if (to >= 0 && to < line.order.length) void save({ order: moved(line.order, from, to) })
  }
  const dragOver = (event: DragOverEvent) => {
    const source = event.operation.source ?? null
    if (isSortable(source)) setDragged(moved(line.order, source.initialIndex, source.index))
  }
  const dragEnded = async (event: DragEndEvent) => {
    const source = event.operation.source ?? null
    const kept =
      !event.canceled &&
      isSortable(source) &&
      source.index !== source.initialIndex &&
      (await save({ order: moved(line.order, source.initialIndex, source.index) }))
    if (!kept) setDrawn((n) => n + 1)
    setDragged(null)
  }

  return (
    <>
      <BlockLine text={text}>
        <ControlError error={error} />
        <span id={hint} hidden>
          {t('conversation.modelLine.sortHint')}
        </span>
        <div
          ref={parts}
          className="k-multi-pills"
          role="group"
          aria-label={t('conversation.modelLine.name')}
        >
          <DragDropProvider
            key={drawn}
            sensors={pressSensors}
            onDragOver={dragOver}
            onDragEnd={(event) => void dragEnded(event)}
          >
            {line.order.map((part, index) => (
              <Part
                key={part}
                part={part}
                index={index}
                on={!line.hidden.includes(part)}
                hint={hint}
                onToggle={() => toggle(part)}
                onMove={(by) => move(index, index + by)}
              />
            ))}
          </DragDropProvider>
        </div>
      </BlockLine>
      <div className="k-inset k-model-line__preview">
        <span>{t('conversation.modelLine.preview')}</span>
        <span className="k-model-line__button">
          <AgentMark agent="claude-code" size={14} />
          <ModelParts
            line={dragged ? { ...line, order: dragged } : line}
            model={<span className="k-model-line__name">{SAMPLE.name}</span>}
            effort={<span className="k-model-line__effort">{levelName(SAMPLE.effort)}</span>}
            origin={SAMPLE.origin}
          />
          <Icon icon={ArrowDown01Icon} size={14} />
        </span>
        {!isDefaultModelLine(line) && (
          <SetButton
            variant="ghost"
            size="sm"
            onClick={() => {
              // The button goes away, so the focus stays with what it changed.
              parts.current?.querySelector('button')?.focus()
              void save(DEFAULT_MODEL_LINE)
            }}
          >
            {t('conversation.modelLine.restore')}
          </SetButton>
        )}
      </div>
    </>
  )
}

export function ModelLineSourceChoice({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const { modelLine: line } = useSettings().appearance
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented
        label={label}
        value={line.source}
        options={MODEL_LINE_SOURCES.map((source) => ({
          value: source,
          label: t(`conversation.modelLineSource.${source}`),
        }))}
        onChange={(source) => apply({ appearance: { modelLine: { ...line, source } } })}
      />
    </>
  )
}
