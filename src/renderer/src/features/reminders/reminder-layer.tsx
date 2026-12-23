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
import { pickFromDialog, useTimeAsk, type TimeAsk } from './model'
import { TimeItems } from './time-items'
import { choiceOf, customStart, dayStart, partsOf, reminderDate, reminderTime } from './times'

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
        {/* Asked again in the open menu, its times are of the new moment. */}
        <TimeItems
          key={shown.ask.changed ? shown.ask.current?.at : undefined}
          ask={shown.ask}
          anchor={shown.anchor}
        />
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

interface Entered {
  date: string
  time: string
  note: string
}

/** What the form starts at: the time set now, or tomorrow when there is none to come. */
function enteredOf({ current }: TimeAsk): Entered {
  const now = Date.now()
  return {
    ...(current && current.at > now ? partsOf(current.at) : customStart(now)),
    note: current?.note ?? '',
  }
}

const sameEntered = (a: Entered, b: Entered): boolean =>
  a.date === b.date && a.time === b.time && a.note === b.note

function CustomTimeForm({ ask, onClose }: { ask: TimeAsk; onClose: () => void }) {
  const { t } = useTranslation(['sidebar', 'common'])
  const now = useNow()
  const [start, setStart] = useState(() => enteredOf(ask))
  const [entered, setEntered] = useState(start)
  /** What the user had entered when the reminder turned out to be changed elsewhere. */
  const [mine, setMine] = useState<Entered | null>(null)
  const [saving, setSaving] = useState(false)
  const [picking, setPicking] = useState(false)
  const [checkedAt, setCheckedAt] = useState(now)
  const { date, time, note } = entered
  const enter = (part: Partial<Entered>) => setEntered((last) => ({ ...last, ...part }))
  const choice = choiceOf(entered, ask.current)
  const past = choice !== null && choice.at <= Math.max(now, checkedAt)
  const day = dayStart(date) ?? now
  const mineAt = mine && choiceOf(mine)?.at
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setCheckedAt(Date.now())
    if (saving || choice === null || choice.at <= Date.now()) return
    setSaving(true)
    const next = await pickFromDialog(ask, { ...choice, ...(ask.note ? { note } : {}) })
    setSaving(false)
    if (!next) return
    const theirs = enteredOf(next)
    if (!sameEntered(entered, start)) setMine(entered)
    setStart(theirs)
    setEntered(theirs)
    setCheckedAt(Date.now())
  }
  const label = 'text-hint font-medium text-(--shell-muted)'
  return (
    <form onSubmit={(event) => void submit(event)} noValidate className="contents">
      <DialogHeader>
        <DialogTitle>{t('remind.menu')}</DialogTitle>
        <DialogDescription className="truncate" dir="auto">
          {ask.subject}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-3.5">
        {ask.changed && (
          <div
            role="alert"
            className="flex flex-col gap-1 rounded-[10px] bg-(--shell-chip) px-3 py-2.5 text-small text-secondary"
          >
            <p className="font-medium text-primary">{t('remind.changed.title')}</p>
            <p>
              {sameEntered(entered, start) || !ask.current
                ? t('remind.changed.below')
                : t('remind.changed.replaces', { time: reminderTime(ask.current.at, now) })}
            </p>
            {mine && (
              <div className="mt-1 flex items-start gap-3">
                <p className="min-w-0 flex-1 wrap-anywhere">
                  {t('remind.changed.mine', {
                    time: mineAt == null ? mine.time : reminderTime(mineAt, now),
                  })}
                  {mine.note && (
                    <span className="block text-primary" dir="auto">
                      {mine.note}
                    </span>
                  )}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setEntered(mine)
                    setMine(null)
                    setCheckedAt(Date.now())
                  }}
                >
                  {t('remind.changed.useMine')}
                </Button>
              </div>
            )}
          </div>
        )}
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
                    enter({ date: partsOf(next.getTime()).date })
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
                enter({ time: event.target.value })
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
              onChange={(event) => enter({ note: event.target.value })}
            />
            <p className="text-small text-(--shell-muted)">{t('remind.hint')}</p>
          </div>
        )}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" size="md" onClick={onClose}>
          {t('common:actions.cancel')}
        </Button>
        <Button type="submit" size="md" disabled={choice === null || past || saving}>
          {t('remind.confirm')}
        </Button>
      </DialogFooter>
    </form>
  )
}
