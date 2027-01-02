// Cards for the built-in routine examples, shown on the empty Routines overview and in a
// collapsible disclosure at the top of New routine.

import { useState, type CSSProperties } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Calendar03Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@renderer/components/ui/collapsible'
import { Pill } from '@renderer/features/settings/controls'
import { readJson, writeJson } from '@renderer/lib/storage'
import { cn } from '@renderer/lib/utils'
import { ROUTINE_EXAMPLES, routineExample, type RoutineExampleId } from './examples'
import { scheduleWords } from './model'

export const EXAMPLES_OPEN_KEY = 'kettu.routines.examplesOpen'

const COLLAPSIBLE_PANEL =
  'h-(--collapsible-panel-height) overflow-hidden transition-[height] duration-(--duration-base) ease-out-expo data-ending-style:h-0 data-starting-style:h-0'

export function NewRoutineExamples({
  activeId,
  isDuplicate = false,
  onSelect,
}: {
  activeId: RoutineExampleId | null
  /** Start collapsed when duplicating an existing routine so copied fields stay front and center. */
  isDuplicate?: boolean
  onSelect: (id: RoutineExampleId) => void
}) {
  const { t } = useTranslation('routines')
  const [open, setOpen] = useState(() =>
    isDuplicate ? false : readJson<unknown>(EXAMPLES_OPEN_KEY, true) !== false,
  )
  const activeExample = activeId ? routineExample(activeId) : null

  const handleOpenChange = (next: boolean) => {
    setOpen(next)
    if (!isDuplicate) writeJson(EXAMPLES_OPEN_KEY, next)
  }

  return (
    <section className="k-routine__examples" aria-label={t('examples.heading')}>
      <Collapsible open={open} onOpenChange={handleOpenChange}>
        <CollapsibleTrigger className="k-rex-head">
          <span className="k-rex-head__top">
            <span className="k-rex-head__title">
              <Icon icon={ArrowDown01Icon} size={14} />
              <span className="k-rex-head__heading">{t('examples.heading')}</span>
              <span className="ui-as-section-head__count">{ROUTINE_EXAMPLES.length}</span>
              {!open && activeExample && (
                <span className="k-rex-head__picked">
                  <Icon icon={Tick02Icon} size={12} />
                  <span>{activeExample.name}</span>
                </span>
              )}
            </span>
            <span aria-hidden className="k-rex-head__action">
              {t(open ? 'examples.collapse' : 'examples.expand')}
            </span>
          </span>
          {open && <span className="k-rex-head__note">{t('examples.fillHint')}</span>}
        </CollapsibleTrigger>
        <CollapsibleContent className={cn(COLLAPSIBLE_PANEL, 'k-rex-panel')}>
          <div className="k-rex-panel__body">
            <RoutineExampleCards actionLabel="fill" activeId={activeId} onSelect={onSelect} />
          </div>
        </CollapsibleContent>
      </Collapsible>
    </section>
  )
}

export function RoutineExampleCards({
  activeId = null,
  actionLabel = 'open',
  rise = false,
  onSelect,
}: {
  /** Example whose fields currently match the New routine form. */
  activeId?: RoutineExampleId | null
  /** Accessible action wording: opening New routine from the list vs filling the open form. */
  actionLabel?: 'open' | 'fill'
  /** Staggered entrance animation used on the empty Routines list page. */
  rise?: boolean
  onSelect: (id: RoutineExampleId) => void
}) {
  return (
    <div className="k-rex">
      {ROUTINE_EXAMPLES.map((id, index) => (
        <ExampleCard
          key={id}
          id={id}
          index={index}
          selected={activeId === id}
          actionLabel={actionLabel}
          rise={rise}
          onSelect={onSelect}
        />
      ))}
    </div>
  )
}

function ExampleCard({
  id,
  index,
  selected,
  actionLabel,
  rise,
  onSelect,
}: {
  id: RoutineExampleId
  index: number
  selected: boolean
  actionLabel: 'open' | 'fill'
  rise: boolean
  onSelect: (id: RoutineExampleId) => void
}) {
  const { t } = useTranslation('routines')
  const example = routineExample(id)
  const level = t(`permission.level.${example.scope.level}.name`)
  return (
    <button
      type="button"
      data-selected={selected || undefined}
      aria-current={actionLabel === 'fill' && selected ? 'true' : undefined}
      aria-label={t(actionLabel === 'fill' ? 'examples.fill' : 'examples.open', {
        name: example.name,
      })}
      onClick={() => onSelect(id)}
      className={rise ? 'ui-sg-card k-rex__card ui-as-rise' : 'ui-sg-card k-rex__card'}
      style={rise ? ({ '--i': index } as CSSProperties) : undefined}
    >
      <b>{example.name}</b>
      <p>{example.prompt}</p>
      <span className="k-rex__badges">
        <Pill>
          <Icon icon={Calendar03Icon} size={12} />
          {scheduleWords(example.schedule)}
        </Pill>
        <Pill>{example.scope.web ? t('examples.web', { level }) : level}</Pill>
      </span>
      <span aria-hidden className="k-rex__use">
        {selected ? (
          <>
            <Icon icon={Tick02Icon} size={13} /> {t('examples.selected')}
          </>
        ) : (
          <>
            {t('examples.use')} <Icon icon={ArrowRight01Icon} size={13} />
          </>
        )}
      </span>
    </button>
  )
}
