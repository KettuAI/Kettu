import { useMemo, useState } from 'react'
import { Search01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  DEFAULT_STOP_SESSION_SHORTCUT,
  isCustomizableShortcutId,
  isCustomizedShortcut,
  sanitizeStopSessionShortcut,
} from '@shared/shortcuts'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Kbd } from '@renderer/components/ui/kbd'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { isMac, isWeb, platform } from '@renderer/lib/platform'
import { useSettingsStore } from '@renderer/stores/settings'
import { openSettings, showShortcuts, useViewStore } from '@renderer/stores/view'
import {
  keyCaps,
  shortcutList,
  shortcutMatches,
  type Shortcut,
  type ShortcutGroupName,
} from './shortcuts'
import { Glyph } from './glyph'

/** The shortcut table over the screen, from the account menu or Mod+/ anywhere. */
export function ShortcutsDialog() {
  const { t } = useTranslation(['shell', 'common'])
  const open = useViewStore((s) => s.shortcutsOpen)
  const sendKey = useSettingsStore((s) => s.settings.general.sendKey)
  const runningSend = useSettingsStore((s) => s.settings.general.runningSend)
  const overrides = useSettingsStore((s) => s.settings.shortcuts?.overrides)
  const toggleWindow = useSettingsStore((s) => s.settings.shortcuts?.toggleWindow ?? '')
  const captureArea = useSettingsStore((s) =>
    isMac ? (s.settings.shortcuts?.captureArea ?? '') : '',
  )
  const stopSession = useSettingsStore((s) =>
    sanitizeStopSessionShortcut(s.settings.shortcuts?.stopSession),
  )
  const [query, setQuery] = useState('')
  const rows = useMemo(() => {
    return shortcutList(
      sendKey,
      runningSend,
      !isWeb,
      overrides,
      toggleWindow,
      captureArea,
      stopSession,
    ).filter((row) => shortcutMatches(query, row.keys, t(`shortcuts.${row.action}`)))
  }, [captureArea, overrides, query, runningSend, sendKey, stopSession, t, toggleWindow])

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        showShortcuts(next)
        if (!next) setQuery('')
      }}
    >
      <DialogContent
        size="wide"
        showCloseButton
        className="flex max-h-[min(640px*var(--ui-scale),85svh,var(--dialog-room))] flex-col"
      >
        <DialogHeader>
          <DialogTitle>{t('shortcuts.title')}</DialogTitle>
        </DialogHeader>
        <label className="flex h-8 shrink-0 items-center gap-2 rounded-[9px] bg-(--shell-chip) px-2.5 text-(--shell-muted) focus-ring-within">
          <Glyph icon={Search01Icon} size={14} className="shrink-0" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('shortcuts.search')}
            aria-label={t('shortcuts.search')}
            className="min-w-0 flex-1 bg-transparent text-control text-foreground outline-none placeholder:text-tertiary"
          />
        </label>
        {/* The key caps' ring sits a pixel outside them, which the scroll box would clip. */}
        <div className="@container -mx-px min-h-0 flex-1 overflow-y-auto px-px">
          {rows.length === 0 ? (
            <p className="py-6 text-center text-control text-tertiary">{t('shortcuts.noMatch')}</p>
          ) : (
            <div className="grid grid-cols-1 gap-x-7 gap-y-5 @min-[520px]:grid-cols-2">
              <div className="flex flex-col gap-5">
                <ShortcutGroup group="general" rows={rows} />
                <ShortcutGroup group="terminal" rows={rows} />
              </div>
              <div className="flex flex-col gap-5">
                <ShortcutGroup group="sessions" rows={rows} />
                <ShortcutGroup group="composer" rows={rows} />
                <ShortcutGroup group="git" rows={rows} />
              </div>
            </div>
          )}
        </div>
        <DialogFooter className="shrink-0">
          <Button
            variant="outline"
            size="md"
            onClick={() => {
              showShortcuts(false)
              setQuery('')
              openSettings('shortcuts')
            }}
          >
            {t('shortcuts.customize')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ShortcutGroup({ group, rows }: { group: ShortcutGroupName; rows: Shortcut[] }) {
  const { t } = useTranslation(['shell', 'settings'])
  const overrides = useSettingsStore((s) => s.settings.shortcuts?.overrides)
  const stopSession = useSettingsStore((s) =>
    sanitizeStopSessionShortcut(s.settings.shortcuts?.stopSession),
  )
  const mine = rows.filter((row) => row.group === group)
  if (mine.length === 0) return null
  return (
    <section aria-label={t(`shell:shortcuts.groups.${group}`)} className="flex flex-col">
      <h3 className="mb-1 text-small font-semibold text-tertiary">
        {t(`shell:shortcuts.groups.${group}`)}
      </h3>
      <dl className="flex flex-col">
        {mine.map((row) => {
          const editable =
            isCustomizableShortcutId(row.action) ||
            row.action === 'toggleWindow' ||
            row.action === 'captureArea' ||
            row.action === 'cancelTurn'
          const customized =
            (isCustomizableShortcutId(row.action) &&
              isCustomizedShortcut(row.action, overrides, platform)) ||
            (row.action === 'cancelTurn' && stopSession !== DEFAULT_STOP_SESSION_SHORTCUT)
          const caps = keyCaps(row.keys)
          const fixedTooltip =
            row.action === 'newBrowserTab'
              ? t('settings:shortcuts.browserPaneOnlyHint')
              : t('settings:shortcuts.fixedHint')
          return (
            <div
              key={`${row.group}:${row.action}`}
              className="flex h-7.5 items-center gap-4 border-b border-border-soft"
            >
              <dt className="flex min-w-0 flex-1 items-center gap-1.5 truncate text-control text-foreground">
                {customized && (
                  <span className="size-1.5 shrink-0 rounded-full bg-(--control-on)" aria-hidden />
                )}
                <span className="truncate">{t(`shell:shortcuts.${row.action}`)}</span>
              </dt>
              <dd className="flex shrink-0 items-center gap-0.75">
                {editable ? (
                  caps.map((cap, i) => (
                    <Kbd
                      key={i}
                      className="h-5.5 min-w-5.5 rounded-tile px-1.5 text-small font-medium"
                    >
                      {cap}
                    </Kbd>
                  ))
                ) : (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span className="font-mono text-small text-tertiary">
                          {row.keys === 'Esc Esc' ? 'Esc Esc' : caps.join(isMac ? '' : '+')}
                        </span>
                      }
                    />
                    <TooltipContent>{fixedTooltip}</TooltipContent>
                  </Tooltip>
                )}
              </dd>
            </div>
          )
        })}
      </dl>
    </section>
  )
}
