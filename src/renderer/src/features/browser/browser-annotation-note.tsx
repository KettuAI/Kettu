import { useId, useLayoutEffect, useRef, type Ref } from 'react'
import { useTranslation } from 'react-i18next'
import { MAX_BROWSER_NOTE_CHARS } from '@shared/browser'
import { Input } from '@renderer/components/ui/input'
import {
  browserAnnotationLabel,
  setDraftBrowserNote,
  useDraftBrowserAnnotations,
} from '@renderer/features/session/composer/browser-annotations'
import { setDraftRegionNote } from '@renderer/features/session/composer/attachments'
import { selectDraft, useAttachmentsStore } from '@renderer/stores/attachments'
import type { BrowserNoteTarget } from '@renderer/stores/browser'

/** Trusted input alongside the native page view, never inside a site. */
export function BrowserAnnotationNote({
  target,
  onDone,
  formRef,
}: {
  target: BrowserNoteTarget
  onDone: () => void
  formRef: Ref<HTMLFormElement>
}) {
  const { t } = useTranslation('browser')
  const inputId = useId()
  const input = useRef<HTMLInputElement>(null)
  const { draft, id, kind } = target
  const elements = useDraftBrowserAnnotations(draft)
  const attachments = useAttachmentsStore(selectDraft(draft))
  const element = kind === 'element' ? elements.find((item) => item.id === id) : undefined
  const region = kind === 'region' ? attachments.find((item) => item.key === id) : undefined

  useLayoutEffect(() => {
    input.current?.focus()
  }, [target])

  const label = element ? browserAnnotationLabel(element) : region?.name
  if (label === undefined) return null
  return (
    <form
      ref={formRef}
      className="kp-annotate-bar"
      onSubmit={(event) => {
        event.preventDefault()
        onDone()
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) {
          event.stopPropagation()
          return
        }
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        onDone()
      }}
    >
      <div className="flex min-w-0 grow flex-col gap-1">
        <label htmlFor={inputId} className="truncate" title={label}>
          {label}
        </label>
        <Input
          ref={input}
          id={inputId}
          aria-label={t('annotate.noteFor', { label })}
          placeholder={t('annotate.notePlaceholder')}
          maxLength={MAX_BROWSER_NOTE_CHARS}
          value={element?.note ?? region?.browserNote ?? ''}
          onChange={(event) => {
            const note = event.currentTarget.value
            if (kind === 'element') setDraftBrowserNote(draft, id, note)
            else setDraftRegionNote(draft, id, note)
          }}
        />
      </div>
      <button type="submit" className="kp-link shrink-0">
        {t('annotate.next')}
      </button>
    </form>
  )
}
