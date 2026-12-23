import { useState } from 'react'
import { Cancel01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@renderer/components/ui/dropdown-menu'
import { Glyph } from '@renderer/features/shell/glyph'
import { clockTime } from '@renderer/lib/format'
import { askCustomTime, type TimeAsk } from './model'
import { reminderTimeShort, timePresets } from './times'

/** The times to pick from, alike wherever something is put off. */
export function TimeItems({ ask }: { ask: TimeAsk }) {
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
      <DropdownMenuGroup>
        {presets.map(({ id, at, wall }) => (
          <DropdownMenuItem
            key={id}
            aria-current={picked === id || undefined}
            onClick={() =>
              ask.pick({ at: wall ? at : Date.now() + (at - now), ...(wall && { wall }) })
            }
          >
            {t(`remind.preset.${id}`)}
            {time(clockTime(at))}
            {check(picked === id)}
          </DropdownMenuItem>
        ))}
        <DropdownMenuItem
          aria-current={(set && !picked) || undefined}
          onClick={() => askCustomTime(ask)}
        >
          {t('remind.preset.custom')}
          {set && !picked && time(reminderTimeShort(set.at, now))}
          {check(!picked)}
        </DropdownMenuItem>
      </DropdownMenuGroup>
      {ask.cancel && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={ask.cancel}>
            <Glyph icon={Cancel01Icon} size={15} className="shrink-0 text-icon" />
            {t('remind.cancel')}
          </DropdownMenuItem>
        </>
      )}
    </>
  )
}
