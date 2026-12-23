// The menu of times that opens beside a row's clock, a notice or a button, and the dialog for a
// time of one's own; mounted once for the window.

import { useState, type FormEvent } from 'react'
import { ArrowDown01Icon, Calendar03Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { enUS, zhCN } from 'react-day-picker/locale'
import { REMINDER_LIMITS } from '@shared/session-reminders'
import { Button } from '@renderer/components/ui/button'
import { Calendar } from '@renderer/components/ui/calendar'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuSeparator,
} from '@renderer/components/ui/dropdown-menu'
import { Input } from '@renderer/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Glyph } from '@renderer/features/shell/glyph'
import { currentLocale } from '@renderer/lib/i18n'
import { useNow } from '@renderer/lib/use-now'
import { useTimeAsk, type TimeAsk } from './model'
import { TimeItems } from './time-items'
import { customStart, momentOf, partsOf, reminderDate } from './times'

export function ReminderLayer() {
  return (
    <>
      <TimeMenu />
      <CustomTime />
    </>
  )
}

function TimeMenu() {
  const menu = useTimeAsk((s) => s.menu)
  // The last menu stays drawn while it closes.
  const [shown, setShown] = useState(menu)
  if (menu && menu !== shown) setShown(menu)
  if (!shown) return null
  return (
    <DropdownMenu
      open={menu !== null}
      onOpenChange={(open) => !open && useTimeAsk.setState({ menu: null })}
      onOpenChangeComplete={(open) => !open && setShown(null)}
    >
      <DropdownMenuContent anchor={shown.anchor} align="start" className="min-w-52">
        {shown.ask.named && (
          <>
            <div className="max-w-64 truncate px-2 py-1.5 text-caption text-tertiary" dir="auto">
              {shown.ask.subject}
            </div>
            <DropdownMenuSeparator />
          </>
        )}
        <TimeItems ask={shown.ask} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function CustomTime() {
  const ask = useTimeAsk((s) => s.custom)
  const close = () => useTimeAsk.setState({ custom: null })
  const [shown, setShown] = useState(ask)
  if (ask && ask !== shown) setShown(ask)
  return (
    <Dialog open={ask !== null} onOpenChange={(open) => !open && close()}>
      <DialogContent showCloseButton={false} className="sm:max-w-100">
        {shown && <CustomTimeForm key={shown.subject} ask={shown} onClose={close} />}
      </DialogContent>
    </Dialog>
  )
}

function CustomTimeForm({ ask, onClose }: { ask: TimeAsk; onClose: () => void }) {
  const { t } = useTranslation(['sidebar', 'common'])
  const now = useNow()
  const [start] = useState(() => {
    const at = ask.current?.at ?? 0
    return at > Date.now() ? partsOf(at) : customStart(Date.now())
  })
  const [date, setDate] = useState(start.date)
  const [time, setTime] = useState(start.time)
  const [note, setNote] = useState(ask.current?.note ?? '')
  const [picking, setPicking] = useState(false)
  const [checkedAt, setCheckedAt] = useState(now)
  const at = momentOf(date, time)
  const past = at !== null && at <= Math.max(now, checkedAt)
  const day = momentOf(date, '00:00') ?? now
  const submit = (event: FormEvent) => {
    event.preventDefault()
    setCheckedAt(Date.now())
    if (at === null || at <= Date.now()) return
    ask.pick({ at, wall: `${date}T${time}`, ...(ask.note ? { note } : {}) })
    onClose()
  }
  const label = 'text-hint font-medium text-(--shell-muted)'
  return (
    <form onSubmit={submit} noValidate className="contents">
      <DialogHeader>
        <DialogTitle>{t('remind.menu')}</DialogTitle>
        <DialogDescription className="truncate" dir="auto">
          {ask.subject}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-3.5">
        <div className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)] items-start gap-2.5">
          <div className="flex min-w-0 flex-col gap-1.5">
            <span className={label}>{t('remind.date')}</span>
            <Popover open={picking} onOpenChange={setPicking}>
              <PopoverTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
                    className="h-(--button-height) w-full justify-start gap-2 px-2.5 font-normal"
                    aria-label={t('remind.date')}
                  />
                }
              >
                <Glyph icon={Calendar03Icon} size={14} className="shrink-0 text-icon" />
                <span className="truncate">{reminderDate(day, now)}</span>
                <Glyph icon={ArrowDown01Icon} size={13} className="ml-auto shrink-0 text-icon" />
              </PopoverTrigger>
              <PopoverContent align="start" className="w-auto p-0">
                <Calendar
                  mode="single"
                  required
                  selected={new Date(day)}
                  defaultMonth={new Date(day)}
                  disabled={{
                    before: new Date(now),
                    after: new Date(now + REMINDER_LIMITS.maxAheadMs),
                  }}
                  locale={currentLocale() === 'zh-CN' ? zhCN : enUS}
                  onSelect={(next: Date) => {
                    setDate(partsOf(next.getTime()).date)
                    setPicking(false)
                    setCheckedAt(Date.now())
                  }}
                />
              </PopoverContent>
            </Popover>
          </div>
          <div className="flex min-w-0 flex-col gap-1.5">
            <label htmlFor="reminder-time" className={label}>
              {t('remind.time')}
            </label>
            <Input
              id="reminder-time"
              type="time"
              // The arrow keys go by five minutes; any minute can be typed.
              step={300}
              className="tabular-nums"
              value={time}
              autoFocus
              aria-invalid={past || undefined}
              aria-describedby={past ? 'reminder-time-past' : undefined}
              onChange={(event) => {
                setTime(event.target.value)
                setCheckedAt(Date.now())
              }}
            />
            {past && (
              <p id="reminder-time-past" role="alert" className="text-small text-danger">
                {t('remind.past')}
              </p>
            )}
          </div>
        </div>
        {ask.note && (
          <div className="flex flex-col gap-1.5">
            <label htmlFor="reminder-note" className={label}>
              {t('remind.note')}
            </label>
            <Input
              id="reminder-note"
              value={note}
              maxLength={REMINDER_LIMITS.maxNoteChars}
              placeholder={t('remind.notePlaceholder')}
              dir="auto"
              onChange={(event) => setNote(event.target.value)}
            />
            <p className="text-small text-(--shell-muted)">{t('remind.hint')}</p>
          </div>
        )}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" size="md" onClick={onClose}>
          {t('common:actions.cancel')}
        </Button>
        <Button type="submit" size="md" disabled={at === null || past}>
          {t('remind.confirm')}
        </Button>
      </DialogFooter>
    </form>
  )
}
