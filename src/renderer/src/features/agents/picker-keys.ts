// The keys of the agent and model picker: between the agents of its rail, into the models of the
// one shown and back.

import { useEffect, useEffectEvent, useState, type KeyboardEvent, type RefObject } from 'react'

const slot = (root: HTMLElement | null, id: string): HTMLElement | null =>
  root?.querySelector<HTMLElement>(`[data-slot-id="${CSS.escape(id)}"]`) ?? null

/** Moves the focus between the rail and the models, and into the picker as a key opens it. */
export function usePickerFocus({
  rail,
  viewed,
  slots,
  open,
  focusOnOpen,
}: {
  rail: RefObject<HTMLElement | null>
  viewed: string
  /** The ids of the rail's slots in their order. */
  slots: readonly string[]
  open: boolean
  focusOnOpen: 'rail' | 'list' | undefined
}) {
  const [focusListToken, setFocusListToken] = useState(0)
  const focusRail = () => {
    const shown =
      slot(rail.current, viewed) ?? rail.current?.querySelector<HTMLElement>('[data-slot-id]')
    shown?.focus({ preventScroll: true })
  }
  /** Goes to the viewed agent's models; false when it lists none, as while signed out. */
  const focusList = (): boolean => {
    const picker = rail.current?.closest('.ui-mdpc__pop')
    if (!picker?.querySelector('.ui-mdpc__list [data-opt-index]')) return false
    setFocusListToken((n) => n + 1)
    return true
  }
  const takeFocus = useEffectEvent(() => {
    focusRail()
    if (focusOnOpen === 'list') focusList()
  })
  useEffect(() => {
    if (!open || !focusOnOpen) return
    const frame = requestAnimationFrame(() => takeFocus())
    return () => cancelAnimationFrame(frame)
  }, [open, focusOnOpen])
  // An agent that moves or leaves as the agents are read again drops the focus it had.
  const order = slots.join('\n')
  const keepFocus = useEffectEvent(() => {
    const active = document.activeElement
    if (active === null || active === document.body) focusRail()
  })
  useEffect(() => {
    if (open && focusOnOpen) keepFocus()
  }, [open, focusOnOpen, order])
  return { focusListToken, focusRail, focusList }
}

export interface RailKeys {
  /** The agents the arrows go through, by the ids of their slots. */
  slots: readonly string[]
  viewed: string
  onView: (id: string) => void
  /** Goes to the models; false when there are none, and the key keeps its own meaning. */
  onFocusList: () => boolean
  /** Enter on an agent, in place of going to its models. */
  onEnter?: () => void
  /** Leaves for the menu the picker came from. */
  onBack?: () => void
}

export function railKeyDown(event: KeyboardEvent<HTMLElement>, keys: RailKeys): void {
  const { slots, viewed, onView, onFocusList, onEnter, onBack } = keys
  if (event.key === 'Enter' && onEnter) {
    // The way back above the agents is a button of its own.
    if (!(event.target instanceof Element && event.target.closest('[data-slot-id]'))) return
    event.preventDefault()
    if (!event.repeat) onEnter()
    return
  }
  if (event.key === 'ArrowRight' || event.key === 'Enter') {
    if (onFocusList()) event.preventDefault()
    return
  }
  if (event.key === 'ArrowLeft' && onBack) {
    event.preventDefault()
    onBack()
    return
  }
  const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
  if (!step || slots.length === 0) return
  event.preventDefault()
  const at = Math.max(0, slots.indexOf(viewed))
  const next = slots[(at + step + slots.length) % slots.length]!
  onView(next)
  slot(event.currentTarget, next)?.focus({ preventScroll: true })
}
