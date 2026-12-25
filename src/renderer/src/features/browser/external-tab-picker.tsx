// The "Share tab" button of a session on desktop Chrome, and the searchable list of the tabs that
// are open there. Choosing a tab shares it with the session, or takes it back when it already is.

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { PlusSignIcon, Search01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ExternalChromeTabChoice } from '@shared/browser'
import { Button } from '@renderer/components/ui/button'
import {
  Combobox,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from '@renderer/components/ui/combobox'
import { InputGroupAddon } from '@renderer/components/ui/input-group'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { menuCollisionPadding } from '@renderer/lib/platform'
import { useBrowserList, useBrowserListReason } from './use-browser-list'

export function ExternalTabPicker({
  sessionId,
  onChoose,
}: {
  sessionId: string
  onChoose: (tab: ExternalChromeTabChoice) => Promise<void> | void
}) {
  const { t } = useTranslation('browser')
  const [open, setOpen] = useState(false)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="secondary"
            size="sm"
            className="app-region-no-drag gap-1 rounded-lg px-2.5"
          />
        }
      >
        <PaneIcon icon={PlusSignIcon} size={13} />
        <span>{t('external.importTabs')}</span>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        collisionPadding={menuCollisionPadding}
        aria-label={t('external.pickTabsTitle')}
        className="w-80 gap-0 p-1.25"
      >
        <OpenTabs
          key={sessionId}
          sessionId={sessionId}
          onClose={() => setOpen(false)}
          onChoose={onChoose}
        />
      </PopoverContent>
    </Popover>
  )
}

/** The list of an open picker, which reads the tabs each time it opens. */
function OpenTabs({
  sessionId,
  onChoose,
  onClose,
}: {
  sessionId: string
  onChoose: (tab: ExternalChromeTabChoice) => Promise<void> | void
  onClose: () => void
}) {
  const { t } = useTranslation('browser')
  const reasonOf = useBrowserListReason()
  const request = useCallback(() => window.kettu.browser.externalChromeTabs(sessionId), [sessionId])
  const { items, reading, failure, read } = useBrowserList(request)
  const [actionFailure, setActionFailure] = useState<{
    tab: ExternalChromeTabChoice
    error: unknown
  } | null>(null)
  const [choosing, setChoosing] = useState(false)
  const choosingRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  useEffect(read, [read])

  const choose = useCallback(
    async (tab: ExternalChromeTabChoice): Promise<void> => {
      if (choosingRef.current) return
      choosingRef.current = true
      setChoosing(true)
      setActionFailure(null)
      try {
        await onChoose(tab)
        if (mountedRef.current) onClose()
      } catch (error) {
        if (mountedRef.current) setActionFailure({ tab, error })
      } finally {
        choosingRef.current = false
        if (mountedRef.current) setChoosing(false)
      }
    },
    [onChoose, onClose],
  )

  const shownFailure =
    reading || choosing
      ? null
      : actionFailure
        ? {
            title: t(
              actionFailure.tab.alreadyShared
                ? 'external.revokeTabFailed'
                : 'external.shareTabFailed',
            ),
            reason: reasonOf(actionFailure.error),
          }
        : failure
          ? { title: t('external.pickTabsFailed'), reason: reasonOf(failure.error) }
          : null

  const retry = useCallback(() => {
    if (actionFailure) {
      void choose(actionFailure.tab)
      return
    }
    setActionFailure(null)
    read()
  }, [actionFailure, choose, read])

  return (
    <ExternalTabList
      tabs={items}
      reading={reading}
      failure={shownFailure}
      onRetry={retry}
      onChoose={(tab) => void choose(tab)}
      onClose={onClose}
    />
  )
}

/** The tabs under their search field; `tabs` is null until they have been read. */
export function ExternalTabList({
  tabs,
  reading = tabs === null,
  failure = null,
  onRetry,
  onChoose,
  onClose,
}: {
  tabs: readonly ExternalChromeTabChoice[] | null
  reading?: boolean
  /** The last read or tab action failed, with why when that is known; tabs read before stay. */
  failure?: { title?: string; reason: string | null } | null
  onRetry?: () => void
  onChoose: (tab: ExternalChromeTabChoice) => void
  onClose: () => void
}) {
  const { t } = useTranslation('browser')
  const headingId = useId()
  const input = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const byId = useMemo(() => new Map((tabs ?? []).map((tab) => [tab.targetId, tab])), [tabs])
  const ids = useMemo(() => [...byId.keys()], [byId])
  const matches = (id: string, typed: string): boolean => {
    const tab = byId.get(id)
    const needle = typed.trim().toLowerCase()
    return (
      tab !== undefined &&
      (tab.title.toLowerCase().includes(needle) || tab.url.toLowerCase().includes(needle))
    )
  }
  const nothingMatches = ids.length > 0 && !ids.some((id) => matches(id, query))

  return (
    <Combobox
      inline
      open
      autoHighlight
      items={ids}
      // Choosing acts at once, so the list holds no value; a shared tab's row says it is selected.
      value={null}
      inputValue={query}
      onInputValueChange={setQuery}
      onValueChange={(id: string | null) => {
        const tab = id === null ? undefined : byId.get(id)
        if (tab) onChoose(tab)
      }}
      onOpenChange={(next, details) => {
        if (!next && details.reason === 'escape-key') onClose()
      }}
      itemToStringLabel={(id: string) => byId.get(id)?.title ?? ''}
      filter={matches}
    >
      <ComboboxInput
        ref={input}
        showTrigger={false}
        autoFocus
        placeholder={t('external.searchTabs')}
        aria-label={t('external.searchTabs')}
        spellCheck={false}
        className="h-8 rounded-md border-0 bg-subtle shadow-none has-[[data-slot=input-group-control]:focus-visible]:shadow-none"
      >
        <InputGroupAddon>
          <Glyph icon={Search01Icon} className="size-3.5" />
        </InputGroupAddon>
      </ComboboxInput>
      <div
        id={headingId}
        className="flex min-h-6.5 items-center px-2 pt-1 text-small font-medium text-tertiary"
      >
        {t('external.pickTabsTitle')}
      </div>
      <ComboboxList
        aria-labelledby={headingId}
        aria-multiselectable
        aria-busy={reading}
        className="max-h-[min(--spacing(90),calc(var(--available-height)---spacing(20)))] p-0"
      >
        {(id: string) => {
          const tab = byId.get(id)
          if (!tab) return null
          const taken = tab.alreadyShared || tab.ownedByKettu
          return (
            <ComboboxItem
              key={id}
              value={id}
              disabled={tab.ownedByKettu}
              aria-selected={taken}
              className="pr-2"
            >
              <div className="min-w-0 flex-1">
                <div className="truncate text-hint font-medium">{tab.title}</div>
                <div className="truncate font-mono text-small text-tertiary">{tab.url}</div>
              </div>
              {taken && <PaneIcon icon={Tick02Icon} size={14} />}
            </ComboboxItem>
          )
        }}
      </ComboboxList>
      {reading && (tabs === null || tabs.length === 0) && (
        <div className="flex items-center gap-2 px-2 py-2 text-hint text-secondary">
          <TurnDots phase="working" />
          <span>{t('external.connecting')}</span>
        </div>
      )}
      {failure && (
        <div role="alert" className="py-1 pr-1 pl-2 text-hint">
          <div className="flex items-center justify-between gap-2">
            <p className="min-w-0">{failure.title ?? t('external.pickTabsFailed')}</p>
            <Button
              variant="ghost"
              size="sm"
              className="shrink-0"
              onClick={() => {
                onRetry?.()
                input.current?.focus()
              }}
            >
              {t('actions.tryAgain')}
            </Button>
          </div>
          {failure.reason && (
            <p className="pr-1 pb-1 text-small break-words text-secondary">{failure.reason}</p>
          )}
        </div>
      )}
      {tabs?.length === 0 && !reading && !failure && (
        <p className="px-2 py-2 text-hint text-secondary">{t('external.pickTabsEmpty')}</p>
      )}
      {nothingMatches && (
        <div className="flex items-center justify-between gap-2 py-1 pr-1 pl-2 text-hint text-secondary">
          <p role="status" className="min-w-0 break-words">
            {t('external.searchTabsEmpty', { query: query.trim() })}
          </p>
          <Button
            variant="ghost"
            size="sm"
            className="shrink-0"
            onClick={() => {
              setQuery('')
              input.current?.focus()
            }}
          >
            {t('external.searchTabsClear')}
          </Button>
        </div>
      )}
    </Combobox>
  )
}
