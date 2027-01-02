import { MinusSignIcon, PlusSignIcon } from '@hugeicons/core-free-icons'
import type { CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { formatNumber, isCurrency, withUnit, type ReplyCard } from '@shared/reply-cards'
import { SegmentedControl } from '@renderer/components/segmented-control'
import { Switch } from '@renderer/components/ui/switch'
import type { CardValue } from '@renderer/stores/reply-cards'
import { useCard } from './card-context'
import { px } from './measure'
import { CardButton, CardFooter, Icon, WaitRows } from './parts'
import {
  formLines,
  outputsOf,
  rangeWidthValues,
  readFields,
  valueOf,
  written,
  type Field,
  type Output,
} from './read-fields'

/** Values the user may change, with what comes of them worked out as they do. */
export function Form({ card }: { card: ReplyCard }) {
  const { t } = useTranslation('session')
  const { sessionId, memory, remember, send, width, narrow, measure } = useCard()
  const fields = readFields(card)
  const outputs = card.done ? outputsOf(card, fields, memory) : []
  const changed = fields.some((field) => valueOf(field, memory) !== field.start)
  const unsentFor = (nextValues: Readonly<Record<string, CardValue>> | undefined) => {
    if (!card.done || sessionId === null) return undefined
    const nextMemory = { ...memory, values: nextValues }
    const changedFields = fields.filter(
      (field) =>
        valueOf(field, nextMemory) !== (memory.deliveredValues?.[field.key] ?? field.start),
    )
    if (changedFields.length === 0) return undefined
    return {
      sessionId,
      title: card.set.title?.trim() || t('cards.form.title'),
      values: formLines(changedFields, nextMemory, {
        on: t('cards.form.on'),
        off: t('cards.form.off'),
      })
        .map(({ name, value: formatted }) => `${name} ${formatted}`)
        .join(' · '),
    }
  }
  const set = (key: string, value: CardValue) => {
    const nextValues = { ...memory.values, [key]: value }
    remember({ values: nextValues, unsent: unsentFor(nextValues) })
  }
  const fieldsWidth = outputs.length > 0 && !narrow ? Math.max(180, width - 224) : width
  const nameCap = Math.max(60, Math.min(180, Math.floor(fieldsWidth * 0.42)))
  const names = Math.min(
    nameCap,
    Math.ceil(Math.max(40, ...fields.map(({ name }) => measure(name)))) + 2,
  )
  const values =
    Math.ceil(
      Math.max(
        0,
        ...fields.flatMap((field) => {
          if (field.control.type !== 'range') return []
          const current = valueOf(field, memory)
          return rangeWidthValues(
            field.control,
            typeof current === 'number' ? current : undefined,
          ).map((value) => measure(withUnit(written(value), field.unit), 13, 600))
        }),
      ),
    ) + 6
  const submit = () => {
    const lines = formLines(fields, memory, { on: t('cards.form.on'), off: t('cards.form.off') })
    const submittedValues = Object.fromEntries(
      fields.map((field) => [field.key, valueOf(field, memory)]),
    )
    send(
      `${card.set.submit?.trim() || t('cards.form.said')}\n${lines
        .map(({ name, value }) => `- ${name}: ${value}`)
        .join('\n')}`,
      lines.map(({ name, value }) => `${name} ${value}`).join(' · '),
      submittedValues,
    )
  }
  return (
    <>
      <div
        className="rc-form"
        data-solo={outputs.length === 0 || undefined}
        style={{ '--rc-name': px(names), '--rc-value': px(values) } as CSSProperties}
      >
        <div className="rc-fields">
          {fields.map((field) => (
            <FieldRow
              key={field.key}
              field={field}
              value={valueOf(field, memory)}
              disabled={!card.done}
              onChange={(value) => set(field.key, value)}
            />
          ))}
          {!card.done && <WaitRows count={Math.max(0, 3 - fields.length)} height={28} />}
        </div>
        {outputs.length > 0 && <Outputs outputs={outputs} changed={changed} />}
      </div>
      {sessionId !== null && (
        <CardFooter hint={card.set.note}>
          {changed && (
            <CardButton
              quiet
              onClick={() => remember({ values: undefined, unsent: unsentFor(undefined) })}
            >
              {t('cards.form.reset')}
            </CardButton>
          )}
          <CardButton disabled={!card.done} onClick={submit}>
            {card.set.submit?.trim() || t('cards.form.submit')}
          </CardButton>
        </CardFooter>
      )}
    </>
  )
}

function Amount({ text, unit }: { text: string; unit: string }) {
  if (isCurrency(unit)) {
    const signed = text.startsWith('-') || text.startsWith('−')
    return (
      <>
        {signed && text[0]}
        <small data-currency="">{unit}</small>
        {signed ? text.slice(1) : text}
      </>
    )
  }
  return (
    <>
      {text}
      {unit && <small>{unit === '%' ? unit : ` ${unit}`}</small>}
    </>
  )
}

function Outputs({ outputs, changed }: { outputs: readonly Output[]; changed: boolean }) {
  const { t } = useTranslation('session')
  const [first, ...rest] = outputs as [Output, ...Output[]]
  const by = withUnit(formatNumber(Math.abs(first.change)), first.unit)
  return (
    <div className="rc-outputs" aria-live="polite">
      <div>
        <span>{first.name}</span>
        <b>
          <Amount text={first.text} unit={first.unit} />
        </b>
        <em>
          {first.change !== 0
            ? t(first.change > 0 ? 'cards.form.more' : 'cards.form.less', { by })
            : changed
              ? t('cards.form.same')
              : '\u00a0'}
        </em>
      </div>
      {rest.length > 0 && (
        <dl>
          {rest.map((output) => (
            <div key={output.name}>
              <dt>{output.name}</dt>
              <dd>
                <Amount text={output.text} unit={output.unit} />
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  )
}

function FieldRow({
  field,
  value,
  disabled,
  onChange,
}: {
  field: Field
  value: CardValue
  disabled: boolean
  onChange: (value: CardValue) => void
}) {
  const { t } = useTranslation('session')
  const { name, unit, start, control } = field
  const number = typeof value === 'number' ? value : 0
  const bump = (by: number) => {
    const next = Math.max(typeof start === 'number' && start >= 0 ? 0 : -Infinity, number + by)
    onChange(Number.isInteger(next) ? next : Number(next.toPrecision(12)))
  }
  const place = (at: number) =>
    control.type === 'range'
      ? `${((at - control.min) / (control.max - control.min || 1)) * 100}%`
      : '0%'
  return (
    <div className="rc-field" data-control={control.type}>
      <span className="rc-field-name">{name}</span>
      {control.type === 'range' && (
        <>
          <span
            className="rc-range"
            style={
              { '--rc-at': place(number), '--rc-start': place(Number(start)) } as CSSProperties
            }
          >
            {number !== start && <i aria-hidden />}
            <input
              type="range"
              aria-label={name}
              aria-valuetext={withUnit(written(number), unit)}
              min={control.min}
              max={control.max}
              step={control.step}
              value={number}
              disabled={disabled}
              onChange={(event) => onChange(event.target.valueAsNumber)}
            />
          </span>
          <b className="rc-field-value">
            <Amount text={written(number)} unit={unit} />
          </b>
        </>
      )}
      {control.type === 'number' && (
        <span className="rc-number">
          <button
            type="button"
            aria-label={t('cards.form.decrease', { name })}
            disabled={disabled}
            onClick={() => bump(-control.step)}
          >
            <Icon icon={MinusSignIcon} size={13} />
          </button>
          <b>
            <Amount text={written(number)} unit={unit} />
          </b>
          <button
            type="button"
            aria-label={t('cards.form.increase', { name })}
            disabled={disabled}
            onClick={() => bump(control.step)}
          >
            <Icon icon={PlusSignIcon} size={13} />
          </button>
        </span>
      )}
      {control.type === 'switch' && (
        <Switch
          checked={value === true}
          disabled={disabled}
          aria-label={name}
          onCheckedChange={(on) => onChange(on)}
        />
      )}
      {control.type === 'pick' && (
        <SegmentedControl
          value={String(value)}
          segments={control.options.map((option) => ({ value: option, label: option }))}
          wrap
          aria-label={name}
          onChange={(option) => {
            if (!disabled) onChange(option)
          }}
        />
      )}
      {control.type === 'text' && (
        <input
          className="rc-input"
          aria-label={name}
          value={String(value)}
          placeholder={control.hint}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </div>
  )
}
