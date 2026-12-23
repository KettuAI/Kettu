import type { FormEvent } from 'react'
import type { PluginFormContent, PluginFormField, PluginViewAction } from '@shared/plugin-views'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { Glyph } from '@renderer/features/shell/glyph'
import { FormFields } from './form-fields'
import { useFormState } from './form-state'
import { VIEW_ICONS } from './icons'
import { ActionButtons } from './parts'
import { busyKey, type ActionHandle } from './use-plugin-view'

/** Fields and the buttons that send their values, which Enter in a field does too. */
export function PluginForm({
  fields,
  submit,
  actions,
  block,
  handle,
  onSent,
}: {
  fields: PluginFormField[]
  submit: PluginViewAction
  actions?: PluginViewAction[]
  /** The block of a page the form is. */
  block?: string
  handle: ActionHandle
  /** What the submit button did went well and the view was read again. */
  onSent?: () => void
}) {
  const form = useFormState(fields)
  const { incomplete } = form
  const extra = { values: form.values, ...(block ? { block } : {}) }
  const send = (event: FormEvent) => {
    event.preventDefault()
    if (!incomplete && !submit.disabled && handle.busy === null) handle.run(submit, extra, onSent)
  }
  return (
    <form className="kpv-form" onSubmit={send} noValidate>
      <FormFields fields={fields} form={form} />
      <div className="kpv-foot">
        <Button
          type="submit"
          size="sm"
          variant={submit.destructive ? 'destructive-outline' : 'default'}
          title={submit.description}
          disabled={incomplete || submit.disabled || handle.busy !== null}
        >
          {handle.busy === busyKey(submit, extra) ? (
            <Spinner className="size-3.5" />
          ) : (
            submit.icon && (
              <Glyph icon={VIEW_ICONS[submit.icon]} size={14} data-icon="inline-start" />
            )
          )}
          {submit.label}
        </Button>
        <ActionButtons actions={actions} handle={handle} extra={extra} />
      </div>
    </form>
  )
}

/** A view that is a form. */
export function FormBody({ view, handle }: { view: PluginFormContent; handle: ActionHandle }) {
  return (
    <PluginForm fields={view.fields} submit={view.submit} actions={view.actions} handle={handle} />
  )
}
