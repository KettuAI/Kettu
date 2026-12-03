import { createContext } from 'react'

/** The tray's hold on the state row's details: open over the thread, or closed. */
export const TrayStateContext = createContext<{
  open: boolean
  onOpenChange: (open: boolean) => void
} | null>(null)
