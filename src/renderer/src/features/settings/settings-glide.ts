import { useEffect, type RefObject } from 'react'
import { attachGlideFill, supportsFineHover, type GlideFillOptions } from '@renderer/lib/glide-fill'
import { glideRef } from '@renderer/lib/row-glide'

/** The rows of a Settings section list, which Bot settings' page list shares. */
export const SETTINGS_NAV_GLIDE: GlideFillOptions = {
  resolve: (target) => {
    // Fade the fill out over the host scope heading, picker trigger, and open dropdown menu.
    if (target.closest('.kettu-settings__scope')) return null
    const row = target.closest('.ui-as-side__item')
    if (row) return row
    // Hold steady across inter-row gaps and group dividers; fade out in trailing space or gutter.
    return target.closest('.kettu-settings__groups') ? undefined : null
  },
  // Only the active row paints its own fill; focused rows draw an outline with no background.
  ownsFill: (row) => row.matches('[aria-current="page"]'),
}

/** Ref of a card of rows: the fill covers the rows that open something, over their `.k-hit`. */
export const attachCardGlide = glideRef({
  resolve: (target) => {
    const add = target.closest('.kbg-add__row')
    if (add) return add.querySelector(':scope > .kbg-add__fill')
    const row = target.closest('.k-item')
    // The harnesses are a grid of cards, each with its own surface over the fill.
    if (!row || row.matches(':disabled') || row.closest("[data-section='harnesses']")) return null
    return row.querySelector(':scope > .k-hit')
  },
  ownsFill: (hit) => hit.matches(".is-sel > *, .kbg-add__row[aria-expanded='true'] > *"),
})

/** Ref of a list of relays to choose from. */
export const attachRelayNodesGlide = glideRef({
  resolve: (target) => target.closest('button.k-relay-node:not(:disabled)'),
})

/** Ref of the interfaces and addresses direct connections may listen on; a picked one has its fill. */
export const attachListenGlide = glideRef({
  resolve: (target) => target.closest('button.k-listen__row:not(:disabled)'),
  ownsFill: (row) => row.matches('[data-selected]'),
})

/** Ref of a workspace's list of computers, whose rows reach over the gaps between them. */
export const attachWorkspaceHostsGlide = glideRef({
  resolve: (target) => target.closest('.k-ws-check-row'),
})

/** Ref of a card of archived sessions, or of an archived project and its sessions. */
export const attachArchivedGlide = glideRef({
  resolve: (target) => target.closest('.k-ar-row, .k-ar-proj__head'),
  ownsFill: (row) => row.matches('.is-sel'),
})

/** Ref of the Bots a deletion names; the fill waits in the gaps between them. */
export const attachArchivedBotsGlide = glideRef({
  resolve: (target) => target.closest('.k-ar-dlg-bot') ?? undefined,
})

/** Ref of an agent's card of model providers. */
export const attachAgentProvidersGlide = glideRef({
  resolve: (target) => target.closest('.kmp-arow__main'),
})

/**
 * One hover fill for the Settings section list, gliding between its rows as the pointer moves
 * and the list scrolls; disabled on touch or phone layouts.
 */
export function useSettingsNavGlide(list: RefObject<HTMLElement | null>, enabled = true): void {
  useEffect(() => {
    const scroller = list.current
    if (!enabled || !scroller || !supportsFineHover()) {
      return
    }
    return attachGlideFill(scroller, SETTINGS_NAV_GLIDE)
  }, [list, enabled])
}
