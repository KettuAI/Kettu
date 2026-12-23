import { useState } from 'react'
import { Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@renderer/components/ui/dropdown-menu'
import { Glyph } from '@renderer/features/shell/glyph'
import { clockTime } from '@renderer/lib/format'
import { askCustomTime, pickFromMenu, type MenuAnchor, type TimeAsk } from './model'
import { reminderTime, reminderTimeShort, timePresets } from './times'

/**
 * The times to pick from, alike wherever something is put off. They open again at `anchor`, or
 * where the picked one was, when the time was changed elsewhere meanwhile.
 */
export function TimeItems({ ask, anchor }: { ask: TimeAsk; anchor?: MenuAnchor }) {
  const { t } = useTranslation('sidebar')
  // The times hold still while the menu is open.
  const [now] = useState(() => Date.now())
  const presets = timePresets(now)
  const { current } = ask
  const set = current && current.at > now ? current : undefined
  const picked = set && presets.find((preset) => preset.wall && preset.at === set.at)?.id
  const mark = <Glyph icon={Tick02Icon} size={14} className="text-icon" />
  const time = (text: string) => (
    <span className="ml-auto pl-6 text-tertiary tabular-nums">{text}</span>
  )
  const check = (on: boolean) =>
    set && <span className="grid w-3.5 shrink-0 place-items-center">{on && mark}</span>
  return (
    <>
      {ask.changed && current && (
        <>
          <div role="status" className="flex max-w-64 flex-col gap-0.5 px-2 py-1.5 text-caption">
            <span className="font-medium text-primary">{t('remind.changed.title')}</span>
            <span className="text-secondary">
              {t('remind.changed.now', { time: reminderTime(current.at, now) })}
            </span>
            {current.note && (
              <span className="line-clamp-2 wrap-anywhere text-secondary" dir="auto">
                {current.note}
              </span>
            )}
          </div>
          <DropdownMenuSeparator />
        </>
      )}
      <DropdownMenuGroup>
        {presets.map(({ id, at, wall }) => (
          <DropdownMenuItem
            key={id}
            aria-current={picked === id || undefined}
            onClick={({ currentTarget }) => {
              const rect = currentTarget.getBoundingClientRect()
              void pickFromMenu(
                ask,
                { at: wall ? at : Date.now() + (at - now), ...(wall && { wall }) },
                anchor ?? { getBoundingClientRect: () => rect },
              )
            }}
          >
            {check(picked === id)}
            {t(`remind.preset.${id}`)}
            {time(clockTime(at))}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          aria-current={(set && !picked) || undefined}
          onClick={() => askCustomTime(ask)}
        >
          {check(!picked)}
          {t('remind.preset.custom')}
          {set && !picked && time(reminderTimeShort(set.at, now))}
        </DropdownMenuItem>
      </DropdownMenuGroup>
      {ask.cancel && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={ask.cancel}>
            {check(false)}
            {t('remind.cancel')}
          </DropdownMenuItem>
        </>
      )}
    </>
  )
}
