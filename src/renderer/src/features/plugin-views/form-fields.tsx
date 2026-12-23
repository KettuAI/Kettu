import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { PluginFormField } from '@shared/plugin-views'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Input } from '@renderer/components/ui/input'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { Switch } from '@renderer/components/ui/switch'
import { Textarea } from '@renderer/components/ui/textarea'
import { readNumber, type FormState } from './form-state'

function FieldControl({
  field,
  form,
  labelledBy,
  describedBy,
}: {
  field: Exclude<PluginFormField, { type: 'switch' | 'choice' }>
  form: FormState
  labelledBy: string
  describedBy: string | undefined
}) {
  const { t } = useTranslation('plugin-views')
  // A number that is still being typed is not said to be wrong until the field is left.
  const [left, setLeft] = useState(false)
  const value = form.values[field.key]
  const problem = left ? form.problem(field) : null
  const errorId = useId()
  const shared = {
    'aria-labelledby': labelledBy,
    'aria-describedby': problem ? errorId : describedBy,
    'aria-invalid': problem ? true : undefined,
    onFocus: () => setLeft(false),
    onBlur: () => setLeft(true),
  } as const
  if (field.type === 'choices') {
    const chosen = Array.isArray(value) ? value : []
    return (
      <div role="group" aria-labelledby={labelledBy} className="kpv-choices">
        {field.options.map((option) => (
          <label key={option.value} className="kpv-choices__item">
            <Checkbox
              checked={chosen.includes(option.value)}
              onCheckedChange={(on) =>
                // In the order of the options, whichever was ticked first.
                form.set(
                  field.key,
                  field.options
                    .map((item) => item.value)
                    .filter((item) => (item === option.value ? on : chosen.includes(item))),
                )
              }
            />
            <span>{option.label}</span>
          </label>
        ))}
      </div>
    )
  }
  if (field.type === 'number') {
    const typed = form.typed[field.key]
    const text = typed && typed.value === undefined ? typed.text : String(value ?? '')
    return (
      <>
        <span className="kpv-number">
          <Input
            {...shared}
            inputMode="decimal"
            // The text as typed, such as "1." on the way to "1.5", while its number is the value's.
            value={typed && typed.value === value ? typed.text : text}
            autoComplete="off"
            aria-required={field.required || undefined}
            onChange={(event) =>
              form.setTyped(field.key, {
                text: event.target.value,
                value: readNumber(event.target.value),
              })
            }
            onKeyDown={(event) => {
              const step = event.key === 'ArrowUp' ? 1 : event.key === 'ArrowDown' ? -1 : 0
              if (step === 0) return
              event.preventDefault()
              const by = field.step ?? 1
              const from = typeof value === 'number' ? value : (field.min ?? 0)
              const next = Math.min(
                field.max ?? Infinity,
                Math.max(field.min ?? -Infinity, Number((from + step * by).toPrecision(12))),
              )
              form.setTyped(field.key, { text: String(next), value: next })
            }}
          />
          {field.unit && <span className="kpv-number__unit">{field.unit}</span>}
        </span>
        {problem && (
          <small id={errorId} className="kpv-field__error" role="alert">
            {t(`form.${problem}`, {
              number: problem === 'least' ? field.min : problem === 'most' ? field.max : undefined,
            })}
          </small>
        )}
      </>
    )
  }
  const text = {
    ...shared,
    value: String(value ?? ''),
    placeholder: field.placeholder,
    'aria-required': field.required || undefined,
    autoComplete: 'off',
    spellCheck: false,
    onChange: (event: { target: { value: string } }) => form.set(field.key, event.target.value),
  }
  if (field.type === 'text' && field.lines && field.lines > 1) {
    return (
      <Textarea
        {...text}
        maxLength={field.maxLength}
        rows={field.lines}
        className="max-h-80 resize-y"
        style={{ minHeight: `calc(${Math.min(field.lines, 12)} * 1.5em + 18px)` }}
      />
    )
  }
  return (
    <>
      <Input
        {...text}
        {...(field.type === 'url' ? { inputMode: 'url' } : { maxLength: field.maxLength })}
        {...(field.type === 'secret' ? { type: 'password', autoComplete: 'new-password' } : {})}
      />
      {problem && (
        <small id={errorId} className="kpv-field__error" role="alert">
          {t(`form.${problem}`)}
        </small>
      )}
    </>
  )
}

function FieldRow({ field, form }: { field: PluginFormField; form: FormState }) {
  const id = useId()
  const value = form.values[field.key]
  const labelId = `${id}-label`
  const noteId = field.description ? `${id}-note` : undefined
  const label = (
    <span className="kpv-field__label">
      <b id={labelId}>{field.label}</b>
      {field.description && <small id={noteId}>{field.description}</small>}
    </span>
  )
  if (field.type === 'switch') {
    return (
      <div className="kpv-field" data-switch="">
        {label}
        <span className="kpv-field__control">
          <Switch
            checked={value === true}
            onCheckedChange={(on) => form.set(field.key, on)}
            aria-labelledby={labelId}
            aria-describedby={noteId}
          />
        </span>
      </div>
    )
  }
  if (field.type === 'choice') {
    return (
      <div className="kpv-field">
        {label}
        <span className="kpv-field__control" data-choice="">
          <Select
            value={String(value ?? '')}
            items={field.options}
            onValueChange={(next) => {
              if (next !== null) form.set(field.key, next)
            }}
          >
            <SelectTrigger className="w-full" aria-labelledby={labelId} aria-describedby={noteId}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              <SelectGroup>
                {field.options.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </span>
      </div>
    )
  }
  if (field.type === 'number') {
    return (
      <div className="kpv-field">
        {label}
        <span className="kpv-field__control" data-number="">
          <FieldControl field={field} form={form} labelledBy={labelId} describedBy={noteId} />
        </span>
      </div>
    )
  }
  return (
    <div className="kpv-field" data-block="">
      {label}
      <FieldControl field={field} form={form} labelledBy={labelId} describedBy={noteId} />
    </div>
  )
}

/** The fields of a form on a card, as the settings draw them. */
export function FormFields({
  fields,
  form,
}: {
  fields: readonly PluginFormField[]
  form: FormState
}) {
  return (
    <div className="kpv-card">
      {fields.map((field) => (
        <FieldRow key={field.key} field={field} form={form} />
      ))}
    </div>
  )
}
