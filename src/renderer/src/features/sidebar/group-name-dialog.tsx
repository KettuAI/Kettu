import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { MAX_PROJECT_GROUP_NAME, validateProjectGroupName } from '@shared/project-groups'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { errorMessage } from '@renderer/lib/host'

const isComposing = (event: KeyboardEvent<HTMLInputElement>): boolean =>
  event.nativeEvent.isComposing || event.keyCode === 229

/** The dialog that names a new sidebar group, of projects or of Bots. */
export function GroupNameDialog({
  open,
  target,
  title,
  hint,
  placeholder,
  onOpenChange,
  onCreate,
}: {
  open: boolean
  /** What the group is made for; the field starts empty for another. */
  target: string
  title: string
  hint: string | null
  placeholder: string
  onOpenChange: (open: boolean) => void
  /** Makes the group; what it throws is shown under the name. */
  onCreate: (name: string) => Promise<void>
}) {
  const { t } = useTranslation(['sidebar', 'common'])
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const sessionKey = open ? target : null
  const [prevSessionKey, setPrevSessionKey] = useState(sessionKey)
  if (sessionKey !== prevSessionKey) {
    setPrevSessionKey(sessionKey)
    if (sessionKey !== null) {
      setName('')
      setError(null)
      setSaving(false)
    }
  }
  const inputRef = useRef<HTMLInputElement>(null)
  /** Counts what the dialog was opened for, so a late answer to an earlier one changes nothing. */
  const visit = useRef(0)

  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => inputRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [open])

  useEffect(
    () => () => {
      visit.current += 1
    },
    [sessionKey],
  )

  const trimmed = name.trim()
  const tooLong = trimmed.length > MAX_PROJECT_GROUP_NAME
  const valid = trimmed.length > 0 && !tooLong
  const shownError = tooLong
    ? t('projectGroup.errorTooLong', { max: MAX_PROJECT_GROUP_NAME })
    : error

  const runSubmit = async () => {
    if (saving) return
    const checked = validateProjectGroupName(name)
    if (!checked.ok) {
      setError(
        checked.reason === 'too_long'
          ? t('projectGroup.errorTooLong', { max: MAX_PROJECT_GROUP_NAME })
          : t('projectGroup.errorEmpty'),
      )
      return
    }
    setSaving(true)
    setError(null)
    const mine = visit.current
    try {
      await onCreate(checked.name)
      if (visit.current !== mine) return
      setSaving(false)
      onOpenChange(false)
    } catch (err) {
      if (visit.current !== mine) return
      setError(errorMessage(err))
      setSaving(false)
    }
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    void runSubmit()
  }

  const close = (next: boolean) => {
    if (next || !saving) onOpenChange(next)
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent showCloseButton={false}>
        <form onSubmit={submit} className="contents">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {hint && <DialogDescription>{hint}</DialogDescription>}
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="project-group-name-input"
              className="text-hint font-medium text-(--shell-muted)"
            >
              {t('projectGroup.nameLabel')}
            </label>
            <Input
              id="project-group-name-input"
              ref={inputRef}
              value={name}
              aria-invalid={shownError !== null || undefined}
              placeholder={placeholder}
              onChange={(event) => {
                setName(event.target.value)
                if (error) setError(null)
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return
                event.preventDefault()
                if (isComposing(event) || !valid || saving) return
                void runSubmit()
              }}
            />
            {shownError && <p className="text-small text-danger">{shownError}</p>}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="md"
              disabled={saving}
              onClick={() => close(false)}
            >
              {t('common:actions.cancel')}
            </Button>
            <Button type="submit" size="md" disabled={saving || !valid}>
              {t('projectGroup.createConfirm')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
