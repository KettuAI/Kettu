import { useMemo, useState } from 'react'
import {
  CodeSquareIcon,
  Delete02Icon,
  LinkSquare02Icon,
  MaximizeScreenIcon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { PANE_PAGE_SIZE_MODES } from '@shared/browser'
import type { TabWindowTarget } from '@shared/tab-window'
import { emitAppEvent } from '@renderer/app/events'
import type { MenuItem } from '@renderer/components/affect/app-shell'
import { PartBoundary } from '@renderer/components/part-boundary'
import { addressText } from '@renderer/features/browser/address'
import { SiteMark } from '@renderer/features/browser/site-mark'
import { LinkSessionContext } from '@renderer/features/session/open-link'
import { BrowserPane } from '@renderer/features/shell/parts'
import { useBrowserStore } from '@renderer/stores/browser'
import { TitleSlotContext, useTitleRoom, type TitleRoom } from './title-room'
import { TabTitleRow } from './title-row'
import { useWindowName } from './window-items'

/** A page of the built-in browser in a window of its own, with its tools in the title row. */
export function BrowserTabWindow({ sessionId }: TabWindowTarget & { sessionId: string }) {
  const { t } = useTranslation(['browser', 'shell'])
  const state = useBrowserStore((s) => s.bySession[sessionId])
  const room = useTitleRoom()
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  const page = state?.tabs.find((tab) => tab.id === state.selected)
  const url = state?.url ?? page?.url ?? null
  const name = page?.title || (url ? (addressText(url) ?? url) : t('browser:tabs.blank'))
  useWindowName(name)
  const blank = !state?.url && !state?.page
  const folded = useFoldedTools(sessionId, blank ? 'wide' : room)
  const title = useMemo(() => slot && { slot, room }, [slot, room])
  return (
    <>
      <TabTitleRow
        tools={folded}
        ending={{
          label: t('shell:tabWindow.endPage'),
          icon: Delete02Icon,
          run: () => void window.kettu.browser.close(sessionId),
        }}
      >
        <div ref={setSlot} className="k-tw-slot" hidden={blank} />
        {blank && (
          <span className="k-tw-name">
            <SiteMark url={url} />
            <h1 className="truncate">{name}</h1>
          </span>
        )}
      </TabTitleRow>
      <div className="kp-pane k-tw-pane" data-kettu-pane="browser">
        {title && (
          <TitleSlotContext value={title}>
            <LinkSessionContext value={sessionId}>
              <PartBoundary fallback={<div className="min-h-0 flex-1" />}>
                <BrowserPane panel={sessionId} maximized={false} />
              </PartBoundary>
            </LinkSessionContext>
          </TitleSlotContext>
        )}
      </div>
    </>
  )
}

/** The page's tools the title row has no room for, as items of More. */
function useFoldedTools(sessionId: string, room: TitleRoom): MenuItem[] {
  const { t } = useTranslation('browser')
  const size = useBrowserStore((s) => s.bySession[sessionId]?.viewport?.name ?? 'fit')
  if (room === 'wide') return []
  const narrow: MenuItem[] =
    room === 'narrow'
      ? [
          {
            label: t('viewport.menu'),
            icon: MaximizeScreenIcon,
            submenu: PANE_PAGE_SIZE_MODES.map((mode) => ({
              label: t(`viewport.${mode}`),
              checked: size === mode,
              onSelect: () => void window.kettu.browser.setPageSize(sessionId, mode),
            })),
          },
          {
            label: t('find.toggle'),
            icon: Search01Icon,
            onSelect: () => emitAppEvent({ kind: 'find-in-browser', sessionId }),
          },
        ]
      : []
  return [
    ...narrow,
    {
      label: t('devtools.toggle'),
      icon: CodeSquareIcon,
      onSelect: () => emitAppEvent({ kind: 'toggle-browser-devtools', sessionId }),
    },
    {
      label: t('actions.openExternal'),
      icon: LinkSquare02Icon,
      onSelect: () => void window.kettu.browser.openExternal(sessionId),
    },
  ]
}
