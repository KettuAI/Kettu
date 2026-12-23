import { createContext, useContext, useLayoutEffect } from 'react'

/** What a dialog hands its frame to place, wherever in the dialog it is written. */
export type DialogPieceName = 'title' | 'description' | 'tools' | 'footer'

export interface DialogFrame {
  /** Says a piece is there; what it returns takes that back. */
  announce: (name: DialogPieceName) => () => void
  /** Where the template put each piece. */
  places: Readonly<Partial<Record<DialogPieceName, HTMLElement | null>>>
  /** The pieces the template has been drawn with, so one without a place then has none. */
  drawn: ReadonlySet<DialogPieceName>
  setDanger: (danger: boolean) => void
  /** Asks for the close button; what it returns takes that back. */
  offerClose: () => () => void
}

/** The theme's frame around a dialog's content; null where Kettu draws the frame. */
export const DialogFrameContext = createContext<DialogFrame | null>(null)

export const useDialogFrame = (): DialogFrame | null => useContext(DialogFrameContext)

/** For a header that brings its own close button: the frame's stands in for it. */
export function useOffersClose(offers: boolean): void {
  const offerClose = useDialogFrame()?.offerClose
  useLayoutEffect(() => (offers ? offerClose?.() : undefined), [offers, offerClose])
}
